import "server-only";

import type { SQL } from "drizzle-orm";
import type { Db } from "@/lib/execution-host/db";
import type { VaultRevisionRestriction } from "@/lib/company/types";
import type { EvidenceWitness } from "./inputs";
import type { EvidenceAnchor, EvidenceItem } from "./source";

import { sql } from "drizzle-orm";
import pino from "pino";

import { lessonStatements } from "./lesson-contract";
import { matchesEvidenceBinding } from "./packet";

import { utcTimestamp } from "@/lib/agents/activity-queries";
import {
  canReadProjectExecutionRevision,
  canReadRetainedVaultSource,
} from "@/lib/agent-memory-vault/project-access";
import { escapeMemoryProtocolMarkers } from "@/lib/agent-memory-vault/protocol";
import {
  readVaultPayload,
  readVaultRevision,
} from "@/lib/agent-memory-vault/store";
import { vaultRevisionRestrictionSchema } from "@/lib/company/types";
import { parseAgentTaskResult } from "@/lib/run-results/agent-task-schema";
import { loadRetainedResultForUser } from "@/lib/run-results/retained-result";
import { computeRetainedResultDigest } from "@/lib/run-results/retained-result-digest";

const log = pino({
  name: "agent-lesson-evidence",
  level: process.env.LOG_LEVEL ?? "info",
});

/** The human's stronger grants cannot substitute for the selected agent's authority. */
export async function historicalRevision(
  db: Db,
  anchor: EvidenceAnchor,
  restriction: VaultRevisionRestriction,
) {
  const parsed = vaultRevisionRestrictionSchema.safeParse(restriction);

  if (!parsed.success) return null;
  const source = parsed.data;
  const revision = await readVaultRevision(
    db,
    source.vaultId,
    source.noteId,
    source.revisionId,
  );

  if (
    !(await canReadProjectExecutionRevision(
      db,
      anchor.projectId,
      revision,
      null,
    )) ||
    !(await canReadRetainedVaultSource(db, anchor.userId, source))
  )
    return null;

  return { source, revision };
}

type Consultation = {
  source: VaultRevisionRestriction;
  scope: "note" | "excerpt" | "snippet";
  recorded_at: string;
};

export type AcceptedLessonResult = Readonly<{
  resultRevision: number | null;
  resultSha256: string | null;
}>;

/** Only a valid primary agent report explicitly accepted at this closure may attribute use. */
export async function acceptedApplication(
  db: Db,
  anchor: EvidenceAnchor,
  closure?: AcceptedLessonResult,
) {
  if (!closure?.resultRevision || !closure.resultSha256) return null;
  const { resultRevision: revision, resultSha256 } = closure;
  const result = await loadRetainedResultForUser(db, anchor.userId, {
    runId: anchor.runId,
    revision,
  });

  if (
    !result ||
    result.producerKind !== "agent_session" ||
    result.validity !== "valid" ||
    result.supersededByRevision !== null ||
    computeRetainedResultDigest(result) !== resultSha256
  )
    return null;
  const report = parseAgentTaskResult(result.value);

  if (report?.outcome !== "complete") return null;

  return {
    statements: lessonStatements(report.work.summary),
    revision,
    resultSha256,
  };
}

export function lessonCheck(
  source: Pick<VaultRevisionRestriction, "revisionId" | "contentSha256">,
  report: Awaited<ReturnType<typeof acceptedApplication>>,
): string | null {
  const { revisionId, contentSha256 } = source;

  if (!report || report.statements.get(revisionId) !== contentSha256)
    return null;

  return JSON.stringify({
    status: "passed",
    revisionId,
    contentSha256,
    resultSha256: report.resultSha256,
  });
}

/** Correlate a complete read with the prior approval and a trusted, independent report on this exact output. */
async function verifiedApplication(
  db: Db,
  runId: string,
  source: VaultRevisionRestriction,
  report: Awaited<ReturnType<typeof acceptedApplication>>,
): Promise<string | null> {
  const expected = lessonCheck(source, report);
  if (!expected || !report) return null;
  const { revisionId } = source;
  const {
    rows: [check],
  } = await db.execute<{ id: string }>(sql`
    SELECT a.id FROM artifact_instances a JOIN runs r ON r.id=a.run_id
    JOIN run_results j ON j.run_id=r.id AND j.revision=${report.revision} AND j.validity='valid'
    JOIN agent_memory_revisions m ON m.id=${revisionId} AND m.vault_id=${source.vaultId}
    JOIN agent_memory_proposals p ON p.vault_id=m.vault_id AND p.applied_operation_id=m.operation_id
      AND p.state='accepted' AND p.decided_at<=r.launched_at
    WHERE a.run_id=${runId} AND a.validity='current' AND a.superseded_by_id IS NULL
      AND a.retention='run' AND a.kind='test_report' AND a.producer IN ('human','gate')
      AND a.created_at>=j.created_at AND a.locator->>'kind'='inline'
      AND length(a.id) BETWEEN 1 AND 256
      AND CASE WHEN octet_length(a.locator->>'text')<=1024 AND pg_input_is_valid(a.locator->>'text','jsonb')
        THEN (a.locator->>'text')::jsonb END=${expected}::jsonb
    ORDER BY a.created_at,a.id LIMIT 1 FOR SHARE OF a,p`);

  if (!check) {
    log.warn(
      { evidence: "consulted", reason: "independent_verification_missing" },
      "Insufficient evidence for an attributed lesson",
    );

    return null;
  }
  log.info(
    { evidence: "applied", sourceClass: "vault_revision" },
    "Verified reviewed revision against the accepted result",
  );

  return check.id;
}

/** Keep one strongest receipt for each exact revision. A snippet never unlocks its surrounding text. */
export async function consultationEvidence(
  db: Db,
  anchor: EvidenceAnchor,
  vaultId: string,
  exact: SQL,
  manifests: EvidenceItem[],
  limit: number,
  selected?: readonly EvidenceWitness[],
  closure?: AcceptedLessonResult,
): Promise<EvidenceItem[]> {
  const { rows } = await db.execute<Consultation>(sql`
    SELECT jsonb_build_object('kind','agent_vault_revision_v1','vaultId',r.vault_id,'noteId',r.note_id,
      'revisionId',r.id,'contentSha256',r.content_sha256) AS source,
      c.returned_scope AS scope,
      ${utcTimestamp(sql`c.delivered_at`)} AS recorded_at
    FROM (
      SELECT DISTINCT ON (revision_id) * FROM agent_memory_consultations
      WHERE run_id=${anchor.runId} AND vault_id=${vaultId}
      ORDER BY revision_id,(returned_scope='note') DESC,(returned_scope='excerpt') DESC,
        delivered_at,operation_key,item_ordinal
    ) c
    JOIN runs a ON a.id=c.run_id AND a.project_id=${anchor.projectId} AND a.task_id=${anchor.taskId}
      AND COALESCE(a.execution_witness->>'attachmentId',a.agent_link_id)=${anchor.agentLinkId}
      AND a.source_agent_id=${anchor.agentId}
      AND a.execution_role='primary' AND a.agent_conversation_id IS NULL
    JOIN agent_memory_revisions r ON r.vault_id=c.vault_id AND r.id=c.revision_id
      AND r.note_id=c.note_id AND r.content_sha256=c.content_sha256
    JOIN agent_memory_notes n ON n.id=r.note_id AND n.vault_id=r.vault_id AND n.deleted_at IS NULL
    WHERE true ${exact}
    ORDER BY (c.returned_scope='note') DESC,c.delivered_at,c.operation_key,c.item_ordinal
    LIMIT ${limit}
    FOR SHARE OF n`);
  const sources: EvidenceItem[] = [];
  const report = rows.some(({ scope }) => scope === "note")
    ? await acceptedApplication(db, anchor, closure)
    : null;

  for (const row of rows) {
    const retained = await historicalRevision(db, anchor, row.source);

    if (!retained) continue;
    const { source, revision } = retained;
    const injected = manifests.some(
      (item) =>
        item.revision === revision.id &&
        item.memoryEvidence?.includes("injected"),
    );
    const full = row.scope === "note";
    const excerpt = escapeMemoryProtocolMarkers(
      full || injected ? await readVaultPayload(db, revision) : revision.path,
    );

    const consulted: EvidenceItem = {
      kind: "memory",
      sourceId: source.noteId,
      revision: source.revisionId,
      recordedAt: row.recorded_at,
      label: "memory_consulted",
      provenance: "vault_consultation",
      range: row.scope,
      excerpt,
      memoryEvidence: [
        "available",
        ...(injected ? ["injected" as const] : []),
        "consulted",
      ],
      limitation: full
        ? null
        : row.scope === "excerpt"
          ? "excerpt_only"
          : "snippet_only",
      restrictions: [source],
    };
    if (row.scope === "snippet") {
      // Preserve the exact historical binding for previously committed manifests.
      const legacy = selected?.some(
        (witness) =>
          witness.revision === revision.id &&
          matchesEvidenceBinding(witness, consulted),
      );

      sources.push(
        legacy
          ? consulted
          : {
              ...consulted,
              label: "memory_search_hit",
              memoryEvidence: injected
                ? ["available", "injected"]
                : ["available"],
            },
      );
      continue;
    }
    // A late check may strengthen a new discussion, never a retained one.
    // Revalidate every stronger binding against independent evidence.
    const originallyConsulted = selected?.some(
      (witness) =>
        witness.revision === source.revisionId &&
        matchesEvidenceBinding(witness, consulted),
    );
    const check =
      full && !originallyConsulted
        ? await verifiedApplication(db, anchor.runId, source, report)
        : null;

    sources.push(
      check
        ? {
            ...consulted,
            label: "memory_applied",
            provenance: "verified_vault_application",
            range: `note · ${check}`,
            memoryEvidence: [...(consulted.memoryEvidence ?? []), "applied"],
          }
        : consulted,
    );
  }
  const consulted = new Set(sources.map((item) => item.revision));

  return [
    ...sources,
    ...manifests.filter((item) => !consulted.has(item.revision)),
  ].slice(0, limit);
}
