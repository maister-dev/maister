import "server-only";

import { desc, isNull, sql, type SQL } from "drizzle-orm";

import { runs, workspaces } from "@/lib/db/schema";
import { isNonCodeReportRunEvidence } from "@/lib/tasks/completion-evidence";
import { acceptedCorrectionSql, primaryAttemptOrder } from "@/lib/tasks/primary-execution";

export const workRunEvidenceColumns = {
  agentWorkspace: runs.agentWorkspace,
  resultContractKind: sql<string | null>`${runs.resultContract}->>'kind'`.as("work_result_kind"),
  deliveryPolicySnapshot: runs.deliveryPolicySnapshot,
  supersededByCorrection: acceptedCorrectionSql().as("superseded_by_correction"),
};

type WorkRunEvidence = Pick<typeof runs.$inferSelect, "runKind" | "agentWorkspace" | "deliveryPolicySnapshot"> & {
  resultContractKind: string | null;
};

export function isNonCodeWorkRun(run: WorkRunEvidence | null | undefined): boolean {
  return run?.runKind === "agent" && isNonCodeReportRunEvidence({
    agentWorkspace: run.agentWorkspace,
    resultContract: { kind: run.resultContractKind ?? undefined },
    deliveryPolicySnapshot: run.deliveryPolicySnapshot,
  });
}

/**
 * Matches a task's primary execution runs in read models joined with
 * `LEFT JOIN workspaces`:
 * - Stamped primary runs (`execution_role = 'primary' AND primary_attempt_number IS NOT NULL`)
 *   are included with or without a workspace row.
 * - Legacy unstamped Flow runs preserve the pre-ADR-255 rule requiring a linked
 *   workspace row so unlinked legacy Flow stubs do not replace linked runs.
 * - Auxiliary helper runs are always excluded.
 */
export function primaryWorkRunFilter(): SQL {
  return sql`(
    (${runs.executionRole} = 'primary' AND ${runs.primaryAttemptNumber} IS NOT NULL)
    OR (${runs.executionRole} IS NULL AND ${runs.runKind} = 'flow' AND ${workspaces.id} IS NOT NULL)
  )`;
}

/**
 * Matches a task's primary execution runs without joining `workspaces` (used
 * for run counts and lightweight child status projections).
 */
export function primaryRunCountFilter(): SQL {
  return sql`(
    (${runs.executionRole} = 'primary' AND ${runs.primaryAttemptNumber} IS NOT NULL)
    OR (${runs.executionRole} IS NULL AND ${runs.runKind} = 'flow')
  )`;
}

// Stamped primary attempts always rank ahead of legacy unstamped Flow runs.
// Orphan reconciliation can leave multiple workspaces for the same Run.
export const latestWorkRunOrder = [
  runs.taskId,
  ...primaryAttemptOrder,
  desc(isNull(workspaces.removedAt)),
  workspaces.id,
];
