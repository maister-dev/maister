import "server-only";

import type {
  WorkbenchLifecycleDeps,
  WorkbenchLifecycleOptions,
} from "./types";

import { access } from "node:fs/promises";

import {
  claimLifecycleOperation,
  finalizeLifecycleOperation,
  markRunStoppedAndCloseAssignments,
  recordArchive,
  recordDrop,
  renewLifecycleOperationLease,
} from "./claims";
import { assertWorkspaceRemovalAllowed, loadLifecycleContext } from "./context";
import { db } from "./db";
import { cascadeOrchestratorIfNeeded } from "./orchestrator-cascade";

import { createExecutionHosts } from "@/lib/execution-host";
import { preserveWorktree } from "@/lib/gc/preserve";
import { worktreesRoot } from "@/lib/instance-config";
import { promoteNextPending } from "@/lib/scheduler";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";
import { recordPublished } from "@/lib/workbench-git/publication";
import {
  branchUpstream,
  createBranchAtHead,
  headCommit,
  listRemotes,
  localBranchHead,
  pushBranch,
  remoteBranchHead,
  removeOwnedWorktree,
  snapshotDirtyWorktree,
  statusPorcelain,
} from "@/lib/worktree";

function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

// Kept private (never exported) per D10 / runtime-data-boundary-inventory.
async function worktreeExists(worktreePath: string): Promise<boolean> {
  try {
    await access(worktreePath);

    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;

    throw error;
  }
}

// Exported with `requireWorkspace` and `markLifecycleClaimFailed` for the run
// git panel's ops (`lib/workbench-git/service.ts`): ONE claim machinery.
export function depsFromOptions(
  options: WorkbenchLifecycleOptions | undefined,
): WorkbenchLifecycleDeps {
  return options?.deps ?? defaultWorkbenchLifecycleDeps();
}

/** Lifecycle deps bound to an already-authenticated principal (token clients, assignment cancel). */
export function workbenchLifecycleDepsForUser(
  userId: string,
): WorkbenchLifecycleDeps {
  return {
    ...defaultWorkbenchLifecycleDeps(),
    stopScratchWorkbench: async (runId) => {
      const { stopScratchWorkbench } =
        await import("@/lib/scratch-runs/service");

      return stopScratchWorkbench(runId, { userId });
    },
    requireActiveSession: async () => {
      const { requireActiveUserById } = await import("@/lib/authz");

      return { id: (await requireActiveUserById(userId)).id };
    },
    authorize: async (projectId, action) => {
      const { requireProjectActionForUser } = await import("@/lib/authz");

      await requireProjectActionForUser(userId, projectId, action);
    },
    authorizeRun: async (runId, _projectId, action) => {
      await authorizeProjectScratchRun(db(), runId, userId, action, {
        allowMissingScratchRowForNonScratch: true,
      });
    },
  };
}

export function defaultWorkbenchLifecycleDeps(): WorkbenchLifecycleDeps {
  return {
    requireActiveSession: async () => {
      const { requireActiveSession } = await import("@/lib/authz");
      const user = await requireActiveSession();

      return { id: user.id };
    },
    loadContext: loadLifecycleContext,
    authorize: async (projectId, action) => {
      const { requireProjectAction } = await import("@/lib/authz");

      await requireProjectAction(projectId, action);
    },
    authorizeRun: async (runId, _projectId, action, viewerUserId) => {
      await authorizeProjectScratchRun(
        db(),
        runId,
        viewerUserId ?? null,
        action,
        { allowMissingScratchRowForNonScratch: true, authMode: "session" },
      );
    },
    executionHosts: createExecutionHosts({
      db: db(),
    }),
    markStoppedAndCloseAssignments: markRunStoppedAndCloseAssignments,
    promoteNextPending: async () => {
      await promoteNextPending();
    },
    finalizeAgentRun: async ({
      runId,
      reason,
      projectOperatorUserId,
      executionHosts,
    }) => {
      const { finalizeAgentRun } = await import("@/lib/agents/finalization");

      return finalizeAgentRun(runId, "Abandoned", {
        db: db(),
        executionHosts,
        reason,
        projectOperatorUserId,
        closeAssignments: { kind: "system", reason: "run stopped by operator" },
      });
    },
    cleanupAgentMaterializations: async ({ runId, worktreePath }) => {
      const { cleanupRunMaterializations } =
        await import("@/lib/capabilities/cleanup");

      await cleanupRunMaterializations({
        runId,
        worktreePath,
        db: db(),
      });
    },
    stopScratchWorkbench: async (runId, requestedBy) => {
      const { stopScratchWorkbench } =
        await import("@/lib/scratch-runs/service");

      return stopScratchWorkbench(runId, { requestedBy });
    },
    assertWorkspaceRemovalAllowed,
    preserveWorktree,
    worktreeExists,
    recordArchive,
    recordDrop,
    removeOwnedWorktree,
    worktreesRoot,
    statusPorcelain,
    snapshotDirtyWorktree,
    pushBranch,
    branchUpstream,
    recordPublished,
    claimLifecycleOperation,
    renewLifecycleOperationLease,
    finalizeLifecycleOperation,
    listRemotes,
    headCommit,
    localBranchHead,
    remoteBranchHead,
    createBranchAtHead,
    cascadeOrchestratorIfNeeded,
  };
}
