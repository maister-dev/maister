import "server-only";

import type { tasks } from "@/lib/db/schema";

import { MaisterError } from "@/lib/errors";

export function launchRefusal(
  reason: string,
  code: "CONFLICT" | "PRECONDITION" | "CONFIG" = "CONFLICT",
): MaisterError {
  return new MaisterError(code, "Task launch requires a new decision", {
    details: { reason },
  });
}

/** Saved task choices, independently of mutable project defaults used at acceptance. */
export function taskLaunchSelectedConfiguration(
  task: typeof tasks.$inferSelect,
): object {
  if (task.assignedAgentLinkId !== null || task.targetRevision > 0) {
    return {
      version: 2,
      flowId: task.flowId,
      assignedAgentLinkId: task.assignedAgentLinkId,
      targetRevision: task.targetRevision,
      runnerId: task.runnerId,
      baseBranch: task.baseBranch,
      targetBranch: task.targetBranch,
      promotionMode: task.promotionMode,
      executionPolicy: task.executionPolicy,
    };
  }

  return {
    version: 1,
    flowId: task.flowId,
    runnerId: task.runnerId,
    baseBranch: task.baseBranch,
    targetBranch: task.targetBranch,
    promotionMode: task.promotionMode,
    executionPolicy: task.executionPolicy,
  };
}
