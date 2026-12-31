import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ProjectAgentSamePullRequest } from "./work-outcome-contract";

import { sql } from "drizzle-orm";
import pino from "pino";

import { authorizedWorkRunIds } from "./work-history-sources";
import { workReturnPredicate } from "./work-outcome-sources";

import { isMaisterError } from "@/lib/errors";
import {
  assertValidBranchContinuationWitness,
  branchDeliveryContinuationReceiptSchema,
  rebindBranchContinuationWitnessLocal,
} from "@/lib/workbench-git/branch-continuation";

const log = pino({
  name: "agent-work-publication",
  level: process.env.LOG_LEVEL ?? "info",
});

type Publication = {
  runId: string;
  predecessorRunId: string;
  predecessorAttemptNumber: number;
  branch: string;
  promotionAttemptId: string;
  prNumber: number;
  prUrl: string;
  priorProved: boolean;
  commandBound: boolean;
  launch: unknown;
  witness: unknown;
  receipt: unknown;
};

/** Admission rebinds just the local ref. Validate both digests and the matching P9 receipt. */
function projectPublication(
  row: Publication,
): ProjectAgentSamePullRequest | null {
  const result = branchDeliveryContinuationReceiptSchema.safeParse(row.receipt);
  if (
    !result.success ||
    result.data.state !== "verified" ||
    !row.priorProved ||
    !row.commandBound
  )
    return null;
  const receipt = result.data;
  try {
    const witness = assertValidBranchContinuationWitness(row.witness);
    const bound = rebindBranchContinuationWitnessLocal(
      assertValidBranchContinuationWitness(row.launch),
      {
        logicalRunId: row.runId,
        localDetached: witness.local.detached,
        localBranch: witness.local.detached ? null : row.branch,
      },
    );
    const { predecessor, published } = witness;
    const pr = predecessor.pr;
    if (
      bound.witnessDigest !== witness.witnessDigest ||
      !pr ||
      predecessor.runId !== row.predecessorRunId ||
      receipt.predecessorRunId !== row.predecessorRunId ||
      receipt.promotionAttemptId !== row.promotionAttemptId ||
      receipt.canonicalRepository !== predecessor.repositoryIdentity ||
      receipt.remote !== published.remote ||
      receipt.remoteBranch !== published.branch ||
      receipt.expectedPriorHead !== published.expectedPriorHead ||
      receipt.observedHead !== receipt.expectedNewHead ||
      receipt.confirmedPrNumber !== pr.number ||
      receipt.confirmedPrUrl !== pr.url ||
      row.prUrl !== pr.url ||
      row.prNumber !== pr.number
    )
      return null;

    return {
      predecessorRunId: row.predecessorRunId,
      predecessorAttemptNumber: row.predecessorAttemptNumber,
      predecessorGeneration: predecessor.publicationGeneration,
      prNumber: row.prNumber,
      priorHead: receipt.expectedPriorHead,
      head: receipt.observedHead,
    };
  } catch (error) {
    if (
      isMaisterError(error) &&
      (error.code === "PRECONDITION" || error.code === "CONFLICT")
    )
      return null;
    throw error;
  }
}

/** Inspect only retained evidence for authorized Runs. Never call Git or poll a provider. */
export async function readWorkPublications(
  db: Db,
  input: { projectId: string; taskId: string; userId: string },
  ids: readonly string[],
): Promise<ReadonlyMap<string, ProjectAgentSamePullRequest>> {
  const publications = new Map<string, ProjectAgentSamePullRequest>();
  if (!ids.length) return publications;
  const { rows } = await db.execute<Publication>(sql`
    SELECT s.id AS "runId", r.id AS "predecessorRunId", r.primary_attempt_number AS "predecessorAttemptNumber",
      w.branch, w.promotion_attempt_id AS "promotionAttemptId", w.pr_number AS "prNumber", w.pr_url AS "prUrl",
      i.settings_snapshot#>'{returnContext,branchContinuation}' AS launch, proof.witness, proof.receipt,
      CASE WHEN w.ownership_kind='host_owned' THEN EXISTS (
        SELECT 1 FROM execution_commands c WHERE c.id=proof.receipt->>'commandId' AND c.run_id=s.id
          AND c.kind='workspace.publish' AND c.state='succeeded' AND c.target_session_id=w.execution_workspace_id
          AND c.execution_host_id=w.execution_host_id AND c.payload->>'claimId'=w.promotion_attempt_id
          AND c.payload->>'generation'=w.workspace_generation::text
      ) ELSE proof.receipt->>'commandId' IS NULL END AS "commandBound",
      CASE proof.prior->>'publicationReceiptKind'
        WHEN 'run_publication_generation' THEN EXISTS (
          SELECT 1 FROM run_publications p WHERE p.workspace_id=prior.id AND p.project_id=r.project_id AND p.run_id=r.id
            AND p.generation::text=proof.prior->>'publicationGeneration' AND p.phase='observed'
            AND p.pr_number=w.pr_number AND p.pr_url=w.pr_url AND p.observed_head=proof.receipt->>'expectedPriorHead'
            AND p.remote_name=proof.receipt->>'remote' AND p.head_ref=proof.witness#>>'{published,ref}'
            AND p.base_ref=proof.witness#>>'{target,ref}')
        WHEN 'workspace_published' THEN
             proof.prior->>'publicationGeneration' IS NULL AND prior.pr_url=w.pr_url AND prior.pr_number=w.pr_number
             AND prior.published_branch=proof.receipt->>'remoteBranch' AND prior.published_remote=proof.receipt->>'remote'
             AND to_char(prior.published_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')=proof.prior->>'publishedAt'
             AND CASE WHEN prior.branch_delivery->>'continuationReceipt' IS NOT NULL THEN
               prior.branch_delivery#>>'{continuationReceipt,state}'='verified'
               AND prior.branch_delivery#>>'{continuationReceipt,observedHead}'=proof.receipt->>'expectedPriorHead'
               ELSE prior.archived_commit IS NULL OR prior.archived_commit=proof.receipt->>'expectedPriorHead' END
      END AS "priorProved"
    FROM runs s JOIN task_launch_intents i ON i.id=s.task_launch_intent_id AND i.run_id=s.id
    JOIN runs r ON r.id=s.execution_witness->>'predecessorRunId' AND r.task_id=s.task_id AND r.project_id=s.project_id
    JOIN workspaces w ON w.run_id=s.id AND w.project_id=s.project_id AND w.promotion_state='done'
    CROSS JOIN LATERAL (SELECT w.branch_delivery->'continuationWitness' AS witness,
      w.branch_delivery->'continuationReceipt' AS receipt, w.branch_delivery#>'{continuationWitness,predecessor}' AS prior) proof
    JOIN workspaces prior ON prior.id=proof.prior->>'workspaceId' AND prior.run_id=r.id AND prior.project_id=r.project_id
    WHERE s.id IN ${[...ids]} AND s.project_id=${input.projectId} AND s.task_id=${input.taskId}
      AND r.execution_role='primary' AND r.primary_attempt_number<s.primary_attempt_number
      AND s.agent_conversation_id IS NULL AND r.agent_conversation_id IS NULL
      AND proof.prior->>'pr' IS NOT NULL AND ${workReturnPredicate()}`);
  const allowed = await authorizedWorkRunIds(
    db,
    input.userId,
    rows.map((row) => row.predecessorRunId),
  );
  for (const row of rows) {
    if (!allowed.has(row.predecessorRunId)) continue;
    const proof = projectPublication(row);
    if (proof) publications.set(row.runId, proof);
    else
      log.warn(
        { reason: "publication_lineage_unverified" },
        "Withheld conflicting publication receipt",
      );
  }
  return publications;
}
