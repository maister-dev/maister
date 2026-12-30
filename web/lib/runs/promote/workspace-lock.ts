import "server-only";

import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { and, eq } from "drizzle-orm";

import { runs, workspaces } from "@/lib/db/schema";

// Canonical lock helper (workspaces -> runs): matches claimWorkspacePromotion,
// finalizeWorkspaceDelivery, finalizePullRequest, workbench-lifecycle/claims,
// and sync-target so cancellation / task-resolution never AB-BA deadlock (R02).
export async function lockOwningWorkspaceForUpdate(
  tx: ExecutionDbTransaction,
  runId: string,
): Promise<{ promotionState: string | null; prNumber: number | null } | null> {
  const [observed] = await tx
    .select({
      workspaceMode: runs.workspaceMode,
      agentWorkspace: runs.agentWorkspace,
      rootRunId: runs.rootRunId,
    })
    .from(runs)
    .where(eq(runs.id, runId));

  if (
    observed?.workspaceMode === "shared" &&
    observed.agentWorkspace === "worktree" &&
    observed.rootRunId
  ) {
    const [shared] = await tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .innerJoin(runs, eq(runs.id, workspaces.runId))
      .where(
        and(
          eq(runs.rootRunId, observed.rootRunId),
          eq(runs.workspaceMode, "shared"),
          eq(runs.agentWorkspace, "worktree"),
        ),
      );

    if (!shared) return null;

    const [locked] = await tx
      .select({
        promotionState: workspaces.promotionState,
        prNumber: workspaces.prNumber,
      })
      .from(workspaces)
      .where(eq(workspaces.id, shared.id))
      .for("update");

    return locked ?? null;
  }

  const [locked] = await tx
    .select({
      promotionState: workspaces.promotionState,
      prNumber: workspaces.prNumber,
    })
    .from(workspaces)
    .where(eq(workspaces.runId, runId))
    .for("update");

  return locked ?? null;
}
