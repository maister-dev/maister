import "server-only";

import type { ContextManifest, ConversationScope } from "./inputs";
import type { EvidencePacket } from "./packet";
import type { ConversationProfileActor } from "./profile";
import type { Comparison } from "./reflection-support";
import type { EvidenceSource } from "./source";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";
import pino from "pino";

import { retryDigest } from "@/lib/agents/retry-digest";
import { workRunRoleSql } from "@/lib/agents/work-history-sources";
import { isMaisterError } from "@/lib/errors";

import { concealUnavailable } from "./access";
import { selectedWorkPacket } from "./selected-work";
import { conversationRefusal } from "./http-errors";
import { contextPacket, modelEvidence } from "./packet";
import { hasIndependentFindings } from "./reflection-support";

const log = pino({
  name: "private-agent-comparison",
  level: process.env.LOG_LEVEL ?? "info",
});

function limit(): never {
  throw conversationRefusal("selection_limit_exceeded");
}

// PostgreSQL stores microseconds. Never round a boundary into another Run's window.
function utcMicroseconds(value: string): bigint {
  const ms = Date.parse(value);
  const fraction = /\.(\d+)/u.exec(value)?.[1] ?? "";

  if (!Number.isFinite(ms) || fraction.length > 6) return limit();

  return BigInt(ms) * 1000n + BigInt(fraction.padEnd(6, "0").slice(3));
}

export function freezeComparison(scope: Comparison) {
  const from = utcMicroseconds(scope.from);
  const to = utcMicroseconds(scope.to);
  const { pairs } = scope;

  if (
    to <= from ||
    to - from > 90n * 86400000000n ||
    pairs.length === 0 ||
    pairs.length > 20 ||
    new Set(pairs.map(({ taskId }) => taskId)).size > 10 ||
    new Set(pairs.map(({ runId }) => runId)).size !== pairs.length
  )
    return limit();

  return { from: String(from), to: String(to), pairs };
}

export function reflectionSelectionDigest(
  actor: ConversationProfileActor,
  scope: ConversationScope,
): string | null {
  if (scope.kind !== "comparison") return null;
  const { userId, projectId, agentId, agentLinkId } = actor;

  return retryDigest({
    userId,
    projectId,
    agentId,
    agentLinkId,
    ...freezeComparison(scope),
  });
}

/** Assign local task and Run aliases. Equal feedback can recur across tasks but never counts twice on one task. */
export function reflectionEvidence(
  scope: ConversationScope,
  sources: readonly EvidenceSource[],
) {
  if (scope.kind !== "comparison") return sources.map(modelEvidence);
  const tasks = [...new Set(scope.pairs.map((pair) => pair.taskId))];
  const groups = new Map<string, string>();

  return sources.map((source) => {
    const row = modelEvidence(source);
    const index = scope.pairs.findIndex(
      (pair) => pair.runId === source.runId && pair.taskId === source.taskId,
    );

    if (index === -1) return row;
    const selectedTask = "T" + (tasks.indexOf(scope.pairs[index].taskId) + 1);
    const selectedRun = "R" + (index + 1);

    if (
      !source.excerpt ||
      source.truncated ||
      !["review", "correction", "decision", "human_answer"].includes(
        source.kind,
      )
    )
      return { ...row, selectedTask, selectedRun };
    const key = retryDigest({ kind: source.kind, excerpt: source.excerpt });
    const finding = groups.get(key) ?? "F" + (groups.size + 1);

    groups.set(key, finding);

    return { ...row, selectedTask, selectedRun, finding };
  });
}

function distinctFeedback(
  sources: readonly EvidenceSource[],
): EvidenceSource[] {
  const seen = new Set<string>();

  return sources.filter((source) => {
    if (source.kind !== "review" || !source.excerpt || source.truncated)
      return true;
    const key = retryDigest({
      author: source.author,
      provenance: source.provenance,
      excerpt: source.excerpt,
    });

    if (seen.has(key)) return false;
    seen.add(key);

    return true;
  });
}

/** A missing witness is an incomplete selection, even when the Run still exists. */
function selectionClosure(
  retained: ContextManifest | undefined,
  pair: Comparison["pairs"][number],
): ContextManifest | undefined {
  if (!retained) return undefined;
  const sources = retained.sources.filter(
    (source) => source.taskId === pair.taskId && source.runId === pair.runId,
  );

  if (
    !sources.some(
      (source) =>
        source.kind === "execution_witness" && source.sourceId === pair.runId,
    )
  ) {
    log.error({ reason: "missing_witness" }, "Incomplete comparison selection");
    throw conversationRefusal("conversation_resource_not_found");
  }

  return { ...retained, sources };
}

function sourceUnavailable(error: unknown): never {
  if (
    isMaisterError(error) &&
    ["PRECONDITION", "UNAUTHORIZED"].includes(error.code)
  )
    log.warn(
      { reason: "source_changed" },
      "Withheld comparison after source change",
    );

  return concealUnavailable(error);
}

export async function reflectionContext(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
  scope: Comparison,
  retained?: ContextManifest,
): Promise<EvidencePacket[]> {
  const { from, to, pairs } = freezeComparison(scope);
  const ids = pairs.map((pair) => pair.runId);
  const { rows } = await tx.execute<{
    id: string;
    inside: boolean;
    completed: boolean;
  }>(sql`
    SELECT r.id, extract(epoch FROM r.launched_at) * 1000000 >= ${from}::numeric
      AND extract(epoch FROM r.launched_at) * 1000000 < ${to}::numeric AS inside,
      ${workRunRoleSql()}='primary' AND EXISTS (
        SELECT 1 FROM task_activity a WHERE a.project_id=r.project_id AND a.task_id=r.task_id
          AND a.event_kind='task_completed' AND a.payload->>'runId'=r.id
      ) AS completed
    FROM runs r WHERE r.project_id=${actor.projectId} AND r.source_agent_id=${actor.agentId}
      AND r.agent_conversation_id IS NULL AND r.id IN ${ids}
    ORDER BY r.id FOR SHARE OF r NOWAIT`);
  const index = new Map(rows.map((row) => [row.id, row]));
  const parts: EvidencePacket[] = [];

  for (const pair of pairs) {
    const run = index.get(pair.runId);

    if (!run) throw conversationRefusal("conversation_resource_not_found");
    const selected = selectionClosure(retained, pair);
    // A later completion must never upgrade a settled participant to a historical closer on replay.
    const completed = selected
      ? selected.sources.some(
          (source) =>
            source.kind === "delivery" && source.sourceId !== pair.runId,
        )
      : run.completed;
    const part = await selectedWorkPacket(
      tx,
      actor,
      { kind: completed ? "completed_attempt" : "settled_run", ...pair },
      selected,
    ).catch(sourceUnavailable);

    parts.push(part);
  }
  // First authorize the entire selection, including participants, to conceal out-of-window inaccessible Runs.
  if (rows.some((row) => !row.inside)) return limit();
  log.debug(
    {
      tasks: new Set(pairs.map((pair) => pair.taskId)).size,
      attempts: pairs.length,
    },
    "Authorized selected work",
  );
  const sufficient = hasIndependentFindings(
    scope,
    parts.flatMap((part) => part.sources),
  );

  if (!sufficient)
    log.warn(
      { reason: "no_demonstrated_recurrence" },
      "Comparison has insufficient independent evidence",
    );
  const packets = parts.map((part, index) => {
    const sources = distinctFeedback(part.sources).map((source, i) => ({
      ...source,
      handle: "E" + (i + 1),
      limitation:
        !sufficient && index === 0 && i === 0 && !source.limitation
          ? "no_demonstrated_recurrence"
          : source.limitation,
    }));

    return contextPacket(sources, part.manifest.restrictions);
  });

  log.info(
    { support: sufficient ? "independent" : "insufficient" },
    "Assembled bounded work comparison",
  );

  return packets;
}
