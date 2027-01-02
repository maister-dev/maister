import "server-only";

import type { ExecutionHosts } from "@/lib/execution-host/client";
import type {
  PromoteDb,
  PromoteRunContext,
  PromoteRunInput,
  PromoteRunResult,
} from "./promote/types";

import { loadRun, releaseTerminalRunMounts } from "./promote/queries";
import { promoteScratchRun } from "./promote/scratch";
import { asExecutionDb, enginePromotion, isAutoActor } from "./promote/types";
import { promoteWorkspaceRun } from "./promote/workspace-flow";

import { MaisterError } from "@/lib/errors";
import { autonomousCompletionFromSnapshot } from "@/lib/runs/execution-policy";

export type {
  PromoteRunContext,
  PromoteRunInput,
  PromoteRunResult,
} from "./promote/types";
export {
  assertCurrentDeliveryPolicy,
  resolvePromotionTarget,
  scratchPromotionTarget,
} from "./promote/queries";
export { finalizeParkedPullRequest } from "./promote/pull-request";

export async function promoteRun(
  runId: string,
  input: PromoteRunInput,
  ctx: PromoteRunContext,
  db?: PromoteDb,
): Promise<PromoteRunResult> {
  const executionDb = asExecutionDb(db);
  const run = await loadRun(executionDb, runId);

  if (input.freshBranchName !== undefined && (run.runKind === "scratch" || !run.executionWitness?.predecessorHandoff))
    throw new MaisterError("PRECONDITION", "A fresh publication name requires a correction Run");

  if (
    autonomousCompletionFromSnapshot(run.executionPolicy) ===
      "evidence_gated" &&
    isAutoActor(input, ctx) &&
    !ctx[enginePromotion]
  )
    throw new MaisterError(
      "PRECONDITION",
      "Autonomous runs require the engine evidence path",
      { details: { reason: "autonomy_evidence_refused" } },
    );

  const result =
    run.runKind === "scratch"
      ? await promoteScratchRun(runId, input, ctx, executionDb)
      : await promoteWorkspaceRun(runId, input, ctx, executionDb);

  await releaseTerminalRunMounts(runId, executionDb);

  return result;
}

export async function promoteRunWithAutonomousEvidence(
  runId: string,
  db: PromoteDb,
  hosts?: Pick<ExecutionHosts, "forAssignment">,
): Promise<PromoteRunResult> {
  return promoteRun(
    runId,
    { autoOnReady: true },
    {
      sessionUser: { id: "system" },
      authorize: async () => undefined,
      actor: { kind: "system" },
      [enginePromotion]: { hosts },
    },
    db,
  );
}

export async function promoteChildRunForToken(
  childRunId: string,
  opts: {
    projectId: string;
    actor: { kind: "agent"; agentId: string } | { kind: "system" };
    db?: PromoteDb;
  },
): Promise<PromoteRunResult> {
  return promoteRun(
    childRunId,
    { mode: "local_merge", autoOnReady: true },
    {
      sessionUser: { id: `orchestrator:${opts.projectId}` },
      authorize: async () => {},
      actor: opts.actor,
    },
    opts.db,
  );
}
