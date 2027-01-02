import "server-only";

import type { EvidenceWitness } from "./inputs";
import type { EvidenceAnchor, EvidenceItem } from "./source";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";
import pino from "pino";

import { artifactEvidence } from "./artifact-evidence";
import { returnEvidence } from "./return-evidence";

import { readWorkPublications } from "@/lib/agents/work-publication";
import { utcTimestamp } from "@/lib/agents/activity-queries";
import { normalizeToolStatus } from "@/lib/run-transcript/transcript";

const log = pino({
  name: "agent-retrospective",
  level: process.env.LOG_LEVEL ?? "info",
});

type Message = {
  id: string;
  sequence: number;
  createdAt: string;
  role: "assistant" | "tool";
  excerpt: string | null;
  toolKind: string | null;
  status: string | null;
};
const tools = new Set([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);

/**
 * Read the retained projection only. The interactive transcript page may
 * catch up its projector, load memory and include thoughts and raw tool I/O.
 */
async function transcriptEvidence(
  tx: ExecutionDbTransaction,
  runId: string,
  selected?: readonly EvidenceWitness[],
): Promise<EvidenceItem[]> {
  const ids = selected
    ?.filter((s) => s.kind === "transcript" || s.kind === "tool_activity")
    .map((s) => s.sourceId);
  if (ids?.length === 0) return [];
  const { rows } = await tx.execute<Message>(sql`
    SELECT m.id,m.sequence,${utcTimestamp(sql`m.created_at`)} AS "createdAt",m.role,
      CASE WHEN m.role='assistant' THEN left(m.content,2001) END AS excerpt,
      CASE WHEN tool.value->>'kind'='tool' THEN left(tool.value->>'toolKind',32) END AS "toolKind",
      CASE WHEN tool.value->>'kind'='tool' THEN left(tool.value->>'status',32) END AS status
    FROM run_messages m
    CROSS JOIN LATERAL (SELECT CASE WHEN m.role='tool' AND pg_input_is_valid(m.content,'jsonb')
      THEN m.content::jsonb END AS value) tool
    WHERE m.run_id=${runId} AND m.role IN ('assistant','tool') AND m.prompt_dispatch_key IS NULL
      AND length(m.id) BETWEEN 1 AND 256
      ${ids ? sql`AND m.id IN ${ids}` : sql.empty()}
    ORDER BY m.sequence DESC,m.id DESC LIMIT 4`);

  return rows.reverse().map((row): EvidenceItem => {
    const common = {
      sourceId: row.id,
      recordedAt: row.createdAt,
      range: String(row.sequence),
      revision: String(row.sequence),
      href: `/runs/${encodeURIComponent(runId)}#message=${encodeURIComponent(row.id)}`,
    };
    if (row.role === "assistant")
      return {
        ...common,
        kind: "transcript",
        label: "transcript",
        provenance: "public_assistant_message",
        excerpt: row.excerpt,
      };
    const status = normalizeToolStatus(row.status);
    return {
      ...common,
      kind: "tool_activity",
      label: "tool_activity",
      provenance: "projected_tool_status",
      excerpt: JSON.stringify({
        tool: row.toolKind && tools.has(row.toolKind) ? row.toolKind : "other",
        status: status ?? "unknown",
      }),
      limitation:
        status === "completed" || status === "failed"
          ? null
          : "outcome_unconfirmed",
    };
  });
}

/** Only call after native Run authorization. Replay selects the original source IDs. */
export async function retrospectiveEvidence(
  tx: ExecutionDbTransaction,
  anchor: EvidenceAnchor,
  selected?: readonly EvidenceWitness[],
): Promise<EvidenceItem[]> {
  const witnesses = selected?.filter(
    (item) => item.runId === anchor.runId && item.taskId === anchor.taskId,
  );
  const items = await returnEvidence(tx, anchor);
  const publication = (
    await readWorkPublications(tx, anchor, [anchor.runId])
  ).get(anchor.runId);
  if (publication) {
    const { predecessorRunId, ...proof } = publication;
    items.push({
      kind: "delivery",
      sourceId: anchor.runId,
      revision: proof.head,
      recordedAt: null,
      label: "publication",
      provenance: "verified_branch_update",
      excerpt: JSON.stringify(proof),
      href: `/runs/${encodeURIComponent(predecessorRunId)}`,
    });
  }
  items.push(
    ...(await transcriptEvidence(tx, anchor.runId, witnesses)),
    ...(await artifactEvidence(tx, anchor, witnesses)),
  );
  const visible = items.filter(
    (item) =>
      !witnesses ||
      witnesses.some(
        (w) => w.sourceId === item.sourceId && w.kind === item.kind,
      ),
  );
  const classes = [...new Set(visible.map((i) => i.kind))];
  const gaps = [
    ...new Set(visible.filter((i) => i.limitation).map((i) => i.kind)),
  ];
  log.debug({ classes }, "Read retained historical sources");
  if (gaps.length)
    log.warn({ classes: gaps }, "Historical evidence is incomplete");
  return visible;
}
