import "server-only";

import type { ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { PeekRunAccess } from "@/lib/runs/peek-read-model";

import { requireProjectActionForUser } from "@/lib/authz";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

/** Apply after authorizePeekRun has checked and locked disclosure in this transaction. */
export async function authorizeIsolationRetry(
  tx: ExecutionDbTransaction,
  { run, user }: PeekRunAccess,
): Promise<void> {
  if (run.companyId !== null) {
    await authorizeCompanyUserAction(tx, user.id, run.companyId, "assignments:recover");
  } else if (run.projectId !== null && run.runKind === "scratch") {
    await authorizeProjectScratchRun(tx, run.id, user.id, "recoverRun");
  } else if (run.projectId !== null) {
    await requireProjectActionForUser(user.id, run.projectId, "recoverRun", tx);
  }
  // Private local package Runs are restricted to their owner by authorizePeekRun.
}
