import "server-only";

import type { EvidenceFindingsV1 } from "@/lib/run-results/findings-types";
import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";
import type { Db } from "@/lib/execution-host/db";
import type { OperationalOutcome } from "@/lib/run-results/operational-types";
import type { ResultStatus } from "@/lib/run-results/types";

import { eq, sql } from "drizzle-orm";
import pino from "pino";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { requireProjectActionForUser } from "@/lib/authz";
import {
  assertRunKnowledgeDisclosure,
  runDisclosureGovernedSql,
} from "@/lib/brain/knowledge-run-disclosure";
import { runResults, runs } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { usesStructuredKnowledgeContext } from "@/lib/run-results/contract";
import { projectNativeFindings } from "@/lib/run-results/findings-projection";
import { loadOperationalOutcome } from "@/lib/run-results/operational-projection";
import { resolvePublicResult } from "@/lib/run-results/ledger";
import { deriveResultStatus } from "@/lib/run-results/status";

const log = pino({
  name: "run-result-dto",
  level: process.env.LOG_LEVEL ?? "info",
});

// ADR-165 (T8.1): the run-detail projection of the public result. An EXPLICIT
// DTO with named columns — never a spread of the row — so a future column
// cannot leak into a client-visible payload by accident.

export type RunPublicResultDto = {
  findings?: EvidenceFindingsV1;
  operationalOutcome: OperationalOutcome | null;
  /** `<flowRefId>@<rev12>:<schemaStem>`; null when the run has no contract. */
  schemaRef: string | null;
  resultStatus: ResultStatus;
  revision: number | null;
  /** How many superseded revisions precede the current one. */
  supersededCount: number;
  collectedAt: string | null;
  /** The validated payload — present only when `resultStatus` is `valid`. */
  value: unknown | null;
  /** Size of that payload as published. Shown so a reader knows what they are
   * expanding before they expand it — values run to the 256 KB seam cap. */
  valueBytes: number | null;
  failure: { reason: string } | null;
  /**
   * True for a `Done` run that reached it WITHOUT a promotion — a result-only
   * completion. Derived from the run + workspace state, not a stored column.
   */
  completedWithoutPromotion: boolean;
};

/**
 * The run's public-result facts, or `null` when there is nothing to show.
 *
 * `null` is the signal for "render no panel at all": a run with neither a
 * contract nor any result row has nothing to say, and an empty card would be
 * noise on every ordinary run.
 */
export async function loadRunPublicResult(
  db: Db,
  runId: string,
  recipient?: KnowledgeRecipient,
  options?: { canReadRepoFiles: boolean },
): Promise<RunPublicResultDto | null> {
  const [run] = await db
    .select({
      projectId: runs.projectId,
      status: runs.status,
      runKind: runs.runKind,
      resultContract: runs.resultContract,
      knowledgeAccess: runs.knowledgeAccess,
      sourceGoverned: runDisclosureGovernedSql({
        id: sql`runs.id`,
        resultContract: runs.resultContract,
        knowledgeAccess: runs.knowledgeAccess,
      }),
      promotedHeadSha: runs.promotedHeadSha,
      mergeCommitSha: runs.mergeCommitSha,
    })
    .from(runs)
    .where(sharedRunById(runId));

  if (!run) return null;
  const governed =
    run.sourceGoverned ||
    run.runKind === "scratch" ||
    usesStructuredKnowledgeContext(run);

  if (governed) await assertRunKnowledgeDisclosure(db, recipient, runId);

  const agentTask = run.resultContract?.kind === "agent_task";
  // Session-scoped DTO. A caller may restrict disclosure, but a previously
  // observed grant cannot replace the current user's repository access.
  let includeValue = !agentTask;

  if (
    agentTask &&
    options?.canReadRepoFiles !== false &&
    recipient?.kind === "user" &&
    run.projectId !== null
  ) {
    try {
      await requireProjectActionForUser(
        recipient.userId,
        run.projectId,
        "readRepoFiles",
        db,
      );
      includeValue = true;
    } catch (error) {
      if (!isMaisterError(error) || error.code !== "UNAUTHORIZED") throw error;
    }
  }

  const { newest, valid } = await resolvePublicResult(db, runId);

  if (!run.resultContract && !newest) return null;

  const rows = await db
    .select({ validity: runResults.validity })
    .from(runResults)
    .where(eq(runResults.runId, runId));

  const resultStatus = deriveResultStatus({
    runStatus: run.status,
    contract: run.resultContract,
    newestRow: newest,
    validRow: valid,
  });
  // The payload is gated on the DERIVED status, not merely on a `valid` row
  // existing. A failure-terminal run reports `unavailable` while an earlier
  // valid row can still sit in the ledger (rework published nothing usable);
  // returning that payload anyway would render a superseded answer under a
  // status saying there is none — and would contradict `run_collect`, which
  // nulls `result` for exactly this case. One plane, one rule.
  const served = resultStatus === "valid" && includeValue ? valid : null;

  if (resultStatus === "valid" && !includeValue) {
    log.warn(
      { runId, reason: "viewer_lacks_repo_read" },
      "[FIX:P29] withholding agent_task result payload for viewer lacking readRepoFiles",
    );
  }

  const findings = projectNativeFindings(
    run.resultContract,
    served?.value ?? null,
  );
  const result: RunPublicResultDto = {
    ...(findings ? { findings } : {}),
    operationalOutcome: includeValue ? await loadOperationalOutcome(db, runId, recipient) : null,
    schemaRef: run.resultContract?.schemaRef ?? newest?.schemaRef ?? null,
    resultStatus,
    revision: valid?.revision ?? newest?.revision ?? null,
    supersededCount: rows.filter((r) => r.validity === "superseded").length,
    collectedAt:
      (resultStatus === "valid"
        ? valid
        : null
      )?.firstCollectedAt?.toISOString() ?? null,
    value: served?.value ?? null,
    valueBytes: served?.valueBytes ?? null,
    failure:
      includeValue && newest?.validity === "invalid" && newest.invalidReason
        ? { reason: newest.invalidReason }
        : null,
    // A promoted Done carries a head sha; a result-only Done carries neither.
    completedWithoutPromotion:
      run.status === "Done" && !run.promotedHeadSha && !run.mergeCommitSha,
  };

  if (governed) await assertRunKnowledgeDisclosure(db, recipient, runId);

  return result;
}
