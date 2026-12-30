import "server-only";

import type { EvidenceAnchor, EvidenceItem } from "./source";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { and, eq, inArray, sql } from "drizzle-orm";

import { conversationRefusal } from "./http-errors";

import { artifactInstances } from "@/lib/db/schema";
import { OBSERVED_VERIFICATION_ARTIFACT_KINDS } from "@/lib/run-results/agent-task-evidence";
import { parseAgentTaskResult } from "@/lib/run-results/agent-task-schema";
import { loadRetainedResultForUser } from "@/lib/run-results/retained-result";
import { computeRetainedResultDigest } from "@/lib/run-results/retained-result-digest";

/** No fallback to a later revision when an exact accepted result is missing. */
export async function resultEvidence(
  tx: ExecutionDbTransaction,
  anchor: EvidenceAnchor,
  closure: {
    recordedAt: string;
    resultRevision: number | null;
    resultSha256: string | null;
  },
): Promise<EvidenceItem[]> {
  const { runId, userId } = anchor;
  const revision =
    closure.resultRevision ??
    (
      await tx.execute<{ revision: number }>(sql`
    SELECT revision FROM run_results WHERE run_id=${runId} AND created_at<=${closure.recordedAt}::timestamptz
    ORDER BY revision DESC LIMIT 1`)
    ).rows[0]?.revision;
  if (!revision) return [];
  const result = await loadRetainedResultForUser(tx, userId, {
    runId,
    revision,
  });
  if (
    !result ||
    (closure.resultSha256 &&
      computeRetainedResultDigest(result) !== closure.resultSha256)
  )
    throw conversationRefusal("conversation_resource_not_found");

  const parsed =
    result.validity === "valid" ? parseAgentTaskResult(result.value) : null;
  const shared = {
    sourceId: runId,
    revision: String(revision),
    recordedAt: result.publishedAt,
  };
  const observed =
    parsed?.verification.observedChecks?.map((check) => check.verificationId) ??
    [];
  const verified = observed.length
    ? await tx
        .select({ id: artifactInstances.id, kind: artifactInstances.kind })
        .from(artifactInstances)
        .where(
          and(
            eq(artifactInstances.runId, runId),
            eq(artifactInstances.validity, "current"),
            inArray(artifactInstances.id, observed),
            inArray(artifactInstances.kind, [
              ...OBSERVED_VERIFICATION_ARTIFACT_KINDS,
            ]),
          ),
        )
        .orderBy(artifactInstances.id)
    : [];
  const items: EvidenceItem[] = [
    {
      ...shared,
      kind: "result",
      label: "retained_result",
      href: `/knowledge/results/${encodeURIComponent(runId)}/${revision}`,
      provenance: closure.resultSha256
        ? "accepted_revision"
        : "retained_by_closure",
      excerpt: JSON.stringify({
        validity: result.validity,
        outcome: parsed?.outcome,
        summary: parsed?.summary,
        work: parsed?.work.summary,
        limitations: parsed?.limitations,
        supersededByRevision: result.supersededByRevision,
      }),
      limitation: parsed ? null : "result_unavailable",
    },
  ];
  if (parsed)
    items.push({
      ...shared,
      kind: "check",
      label: "verification",
      provenance: "reported_checks_and_retained_records",
      excerpt: JSON.stringify({
        reported: parsed.verification.reportedChecks.map(
          ({ name, status }) => ({ name, status }),
        ),
        recorded: verified,
      }),
      limitation: verified.length ? null : "no_retained_verification",
    });
  return items;
}
