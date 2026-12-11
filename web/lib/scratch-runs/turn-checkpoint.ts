import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ScratchMessageRole } from "@/lib/db/schema";
import type { VersionedStructuredAskQuestion } from "@/lib/structured-ask";
import type { TranscriptStructuredAsk } from "@/lib/runs/structured-ask-transcript";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  runMessages,
  scratchTurnCheckpoints,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { captureScratchCheckpoint } from "@/lib/flows/graph/workspace-checkpoint";
import { readTranscriptStructuredAsks } from "@/lib/runs/structured-ask-transcript";
import { readWorktreeProvenanceForPromotion } from "@/lib/worktree-provenance";

const log = pino({
  name: "scratch-turn-checkpoint",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ScratchCheckpointHistoryMessage = {
  id: string;
  role: ScratchMessageRole;
  content: string;
  sequence: number;
  createdAt: Date;
};

type CheckpointKey = Readonly<{ runId: string; sourceMessageId: string }>;

function checkpointKey(key: CheckpointKey) {
  return and(
    eq(scratchTurnCheckpoints.runId, key.runId),
    eq(scratchTurnCheckpoints.sourceMessageId, key.sourceMessageId),
  );
}

function archivedAskContent(
  ask: TranscriptStructuredAsk,
  role: "system" | "user",
): string {
  const questions = ask.schema.sections.flatMap<VersionedStructuredAskQuestion>(
    (section) => section.questions,
  );

  if (role === "system") {
    return [ask.prompt, ...questions.map((q) => q.label)].join("\n");
  }
  const answers = ask.answer?.response.answers ?? {};
  const lines = questions.flatMap((q) => {
    if (!Object.hasOwn(answers, q.id)) return [];
    const value = answers[q.id];

    return [
      q.label +
        " — " +
        (typeof value === "string" ? value : JSON.stringify(value)),
    ];
  });

  if (ask.answer?.note) lines.push(ask.answer.note);

  return lines.join("\n");
}

/** Freeze the same unprivileged question and answer fields a transcript reader can see. */
async function readNewAskText(
  tx: Db,
  runId: string,
): Promise<Record<string, string>> {
  const rows = await tx.execute<{
    id: string;
    role: "system" | "user";
    marker: string;
  }>(sql`
    SELECT m.id, m.role, marker.id AS marker
      FROM run_messages m
      JOIN run_messages marker ON marker.run_id = m.run_id AND marker.role = 'system'
        AND marker.projection_tool_key = CASE WHEN m.role = 'user'
          THEN 'structured-ask:' || substr(m.via_operation_id, length('scratch-ask:') + 1)
          ELSE m.projection_tool_key END
     WHERE m.run_id = ${runId} AND m.delivery IS DISTINCT FROM 'queued'
       AND ((m.role = 'user' AND m.via_operation_id LIKE 'scratch-ask:%')
         OR (m.role = 'system' AND m.projection_tool_key LIKE 'structured-ask:%'))
       AND NOT EXISTS (SELECT 1 FROM scratch_checkpoint_message_versions v
                        WHERE v.run_id = m.run_id AND v.message_id = m.id)
  `);
  const asks = await readTranscriptStructuredAsks(tx, runId, [
    ...new Set(rows.rows.map((row) => row.marker)),
  ]);

  return Object.fromEntries(
    rows.rows.flatMap((row) => {
      const ask = asks.get(row.marker);

      return ask ? [[row.id, archivedAskContent(ask, row.role)]] : [];
    }),
  );
}

/** Runs inside the transaction admitting the new prompt, with the Scratch Run locked. */
export async function recordScratchTurnCheckpoint(
  tx: Db,
  { runId, sourceMessageId }: CheckpointKey,
): Promise<void> {
  const [source] = await tx
    .select({
      sourceOperation: runMessages.viaOperationId,
      branch: workspaces.branch,
      projectId: workspaces.projectId,
      repoPath: workspaces.parentRepoPath,
      worktreePath: workspaces.worktreePath,
      existing: scratchTurnCheckpoints.sourceMessageId,
    })
    .from(runMessages)
    .innerJoin(workspaces, eq(workspaces.runId, runMessages.runId))
    .leftJoin(scratchTurnCheckpoints, checkpointKey({ runId, sourceMessageId }))
    .where(
      and(
        eq(runMessages.id, sourceMessageId),
        eq(runMessages.runId, runId),
        eq(runMessages.role, "user"),
        eq(workspaces.ownershipKind, "legacy_path"),
        isNull(workspaces.removedAt),
      ),
    )
    .limit(1);

  if (
    !source?.worktreePath ||
    !source.repoPath ||
    source.existing ||
    source.sourceOperation?.startsWith("scratch-ask:")
  )
    return;
  const owner = await readWorktreeProvenanceForPromotion(source.worktreePath);

  if (!owner) return;
  if (
    owner.runId !== runId ||
    owner.projectId !== source.projectId ||
    owner.branch !== source.branch ||
    owner.workspaceKind !== "scratch" ||
    owner.parentRepoPath !== source.repoPath
  ) {
    log.warn(
      { runId, sourceMessageId },
      "scratch branch checkpoint skipped for a changed workspace owner",
    );

    return;
  }
  const checkpointCommit = await captureScratchCheckpoint({
    worktreePath: source.worktreePath,
    projectRepoPath: source.repoPath,
    branch: source.branch,
    runId,
    messageId: sourceMessageId,
  });

  if (!checkpointCommit) return;

  const [previous] = await tx
    .select({
      ordinal: scratchTurnCheckpoints.ordinal,
      sourceMessageId: scratchTurnCheckpoints.sourceMessageId,
    })
    .from(scratchTurnCheckpoints)
    .where(eq(scratchTurnCheckpoints.runId, runId))
    .orderBy(desc(scratchTurnCheckpoints.ordinal))
    .limit(1);
  const ordinal = (previous?.ordinal ?? 0) + 1;

  await tx
    .insert(scratchTurnCheckpoints)
    .values({ runId, sourceMessageId, ordinal, checkpointCommit });

  const askText = await readNewAskText(tx, runId);

  // Queued user rows may already be on screen while earlier tool calls are still running.
  // A prior prompt belongs at the start of its dispatched turn even when it was accepted earlier.
  await tx.execute(sql`
    INSERT INTO scratch_checkpoint_message_versions
      (run_id, ordinal, message_id, role, content, sequence, first_ordinal, first_in_turn, message_created_at)
    SELECT ${runId}, ${ordinal}, m.id, m.role, visible.content, m.sequence,
           coalesce(prior.first_ordinal, ${ordinal}),
           coalesce(prior.first_in_turn, m.id IS NOT DISTINCT FROM ${previous?.sourceMessageId ?? null}), m.created_at
      FROM run_messages m
      LEFT JOIN LATERAL (
        SELECT v.content, v.first_ordinal, v.first_in_turn
          FROM scratch_checkpoint_message_versions v
         WHERE v.run_id = m.run_id AND v.message_id = m.id
         ORDER BY v.ordinal DESC LIMIT 1
      ) prior ON true
      CROSS JOIN LATERAL (
        SELECT CASE WHEN m.via_operation_id LIKE 'scratch-ask:%' OR m.projection_tool_key LIKE 'structured-ask:%'
               THEN coalesce(${JSON.stringify(askText)}::jsonb ->> m.id, prior.content, '')
               ELSE m.content END AS content
      ) visible
     WHERE m.run_id = ${runId} AND m.id <> ${sourceMessageId}
       AND m.delivery IS DISTINCT FROM 'queued'
       AND prior.content IS DISTINCT FROM visible.content
  `);
}

/** Only call after authorizing the retained source and its complete disclosure lineage. */
export async function readScratchCheckpointHistory(
  db: Db,
  key: CheckpointKey,
): Promise<ScratchCheckpointHistoryMessage[]> {
  const [checkpoint] = await db
    .select({ ordinal: scratchTurnCheckpoints.ordinal })
    .from(scratchTurnCheckpoints)
    .where(checkpointKey(key));

  if (!checkpoint)
    throw new MaisterError(
      "PRECONDITION",
      "No retained checkpoint for this Scratch request",
      { details: { reason: "scratch_checkpoint_unavailable" } },
    );

  const result = await db.execute<ScratchCheckpointHistoryMessage>(sql`
    SELECT message_id AS id, role, content, sequence, message_created_at AS "createdAt"
      FROM (
        SELECT DISTINCT ON (message_id)
               message_id, role, content, sequence, first_ordinal, first_in_turn, message_created_at
          FROM scratch_checkpoint_message_versions
         WHERE run_id = ${key.runId} AND ordinal <= ${checkpoint.ordinal}
         ORDER BY message_id, ordinal DESC
      ) retained
     ORDER BY first_ordinal, first_in_turn DESC, sequence
  `);

  return result.rows.map((row) => ({
    ...row,
    createdAt: new Date(row.createdAt),
  }));
}
