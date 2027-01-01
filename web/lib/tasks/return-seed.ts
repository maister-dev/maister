import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { Run } from "@/lib/db/schema";

import pino from "pino";

import { GIT_OBJECT_ID } from "../../../runtime/wait-head";
import { isRetainedArchiveRef } from "../../../runtime/workspace-prepare";
import type { projects, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { requireLocalProjectPath } from "@/lib/project-source";
import type { DeliveryObligation } from "@/lib/runs/delivery-policy";
import {
  assertBaseCommitReachable,
  resolveBaseCommit,
  statusPorcelain,
} from "@/lib/worktree";
import { currentBranchName } from "@/lib/worktree/branches";
import { verifyHostOwnedAttemptSeed } from "./host-owned-attempt-seed";

const log = pino({
  name: "task-return-for-corrections",
  level: process.env.LOG_LEVEL ?? "info",
});

export type AgentTaskReturnSeedKind =
  | "retained_result"
  | "delivered_base"
  | "verified_head"
  | "preserved_snapshot";

export async function resolveReturnSeedCustody(args: {
  db: Db;
  run: Run;
  workspace: typeof workspaces.$inferSelect | null;
  project: typeof projects.$inferSelect;
  obligation: DeliveryObligation;
  hasValidResult: boolean;
}): Promise<{
  seedKind: AgentTaskReturnSeedKind;
  seedReady: boolean;
  verifiedSeedSha: string | null;
  preservedSnapshotRef: string | null;
  blockers: string[];
  hasDirtyWorktree: boolean | null;
}> {
  const { run, workspace, project, obligation, hasValidResult } = args;

  // Non-code report obligations reconstruct strictly from retained result only.
  if (obligation === "non_code_report" || run.agentWorkspace !== "worktree") {
    return {
      seedKind: "retained_result",
      seedReady: hasValidResult,
      verifiedSeedSha: null,
      preservedSnapshotRef: null,
      blockers: hasValidResult ? [] : ["retained_result_missing"],
      hasDirtyWorktree: false,
    };
  }

  // F20: Delivered code requires an attributable merge/delivered commit SHA.
  // Never substitute `workspace.baseCommit`, which predates the Run's changes.
  if (
    run.status === "Done" &&
    workspace?.promotionState === "done" &&
    (workspace.promotionMode === "rebase_merge" ||
      workspace.prState === "merged" ||
      run.mergeCommitSha ||
      workspace.prMergeCommitSha)
  ) {
    // Rebase can rewrite the checkout's commits on a temporary integration
    // branch. For a PR, promotedHeadSha instead identifies the source head.
    const rebased =
      workspace.promotionMode === "rebase_merge" &&
      workspace.prState !== "merged";
    const deliveredSha = (rebased
      ? run.promotedHeadSha
      : run.mergeCommitSha ?? workspace.prMergeCommitSha)?.toLowerCase();

    if (deliveredSha && GIT_OBJECT_ID.test(deliveredSha)) {
      return {
        seedKind: "delivered_base",
        seedReady: true,
        verifiedSeedSha: deliveredSha,
        preservedSnapshotRef: null,
        blockers: [],
        hasDirtyWorktree: false,
      };
    }
    log.warn(
      {
        runId: run.id,
        workspaceId: workspace.id,
        promotionMode: workspace.promotionMode,
        reason: "delivered_commit_unattributable",
      },
      "[FIX] return seed custody refused because the delivered commit is unavailable",
    );

    return {
      seedKind: "delivered_base",
      seedReady: false,
      verifiedSeedSha: null,
      preservedSnapshotRef: null,
      blockers: ["delivered_commit_unattributable"],
      hasDirtyWorktree: false,
    };
  }

  if (workspace?.ownershipKind === "host_owned") {
    try {
      const seed = await verifyHostOwnedAttemptSeed(args.db, workspace, project.id, project.mainBranch);

      return {
        seedKind: seed.preservedSnapshotRef && isRetainedArchiveRef(seed.preservedSnapshotRef)
          ? "preserved_snapshot" : "verified_head",
        seedReady: true,
        verifiedSeedSha: seed.headSha,
        preservedSnapshotRef: seed.preservedSnapshotRef,
        blockers: [],
        hasDirtyWorktree: false,
      };
    } catch (error) {
      const dirty = isMaisterError(error) && error.details?.reason === "unpreserved_workspace_changes";

      log.warn({
        runId: run.id,
        workspaceId: workspace.id,
        code: isMaisterError(error) ? error.code : "workspace_status_unavailable",
      }, "host-owned return seed could not be verified");

      return {
        seedKind: workspace.removedAt ? "preserved_snapshot" : "verified_head",
        seedReady: false,
        verifiedSeedSha: null,
        preservedSnapshotRef: null,
        blockers: ["seed_unpreserved"],
        hasDirtyWorktree: dirty ? true : null,
      };
    }
  }

  const repoPath = workspace?.parentRepoPath ??
    (project.sourceKind === "local" && project.repoPath
      ? requireLocalProjectPath(project.repoPath, "tasks/return-for-corrections")
      : null);

  return resolveLocalReturnSeed(run.id, workspace, repoPath);
}

/**
 * Verify that a local worktree has zero unpreserved changes, is checked out on
 * its recorded Run branch, and that the branch tip matches HEAD.
 */
export async function verifyLocalCommittedWorktreeSeed(args: {
  worktreePath: string;
  parentRepoPath: string;
  branch: string;
  requireReachable?: boolean;
}): Promise<{ headSha: string; preservedSnapshotRef: string }> {
  const dirty = (
    await statusPorcelain({ worktreePath: args.worktreePath })
  ).trim();

  if (dirty.length > 0) {
    throw new MaisterError(
      "PRECONDITION",
      "Unpreserved local changes exist in the parked worktree; preserve changes, resume the session, or end the attempt explicitly",
      { details: { reason: "unpreserved_workspace_changes" } },
    );
  }

  const headSha = await resolveBaseCommit({
    projectRepoPath: args.worktreePath,
    baseRef: "HEAD",
  });
  const checkedOutBranch = await currentBranchName(args.worktreePath);

  if (checkedOutBranch !== args.branch) {
    throw new MaisterError(
      "PRECONDITION",
      "The parked worktree is not checked out on its recorded branch",
      { details: { reason: "worktree_seed_unavailable" } },
    );
  }

  const preservedSnapshotRef = `refs/heads/${args.branch}`;
  const branchTip = await resolveBaseCommit({
    projectRepoPath: args.parentRepoPath,
    baseRef: preservedSnapshotRef,
  });

  if (branchTip.toLowerCase() !== headSha.toLowerCase()) {
    throw new MaisterError(
      "PRECONDITION",
      "The parked worktree branch tip diverged from HEAD",
      { details: { reason: "worktree_seed_unavailable" } },
    );
  }

  if (args.requireReachable) {
    await assertBaseCommitReachable({
      projectRepoPath: args.parentRepoPath,
      baseRef: args.branch,
      baseCommit: headSha,
    });
  }

  return {
    headSha: headSha.toLowerCase(),
    preservedSnapshotRef,
  };
}

async function resolveLocalReturnSeed(
  runId: string,
  workspace: typeof workspaces.$inferSelect | null,
  repoPath: string | null,
): ReturnType<typeof resolveReturnSeedCustody> {
  // Check owned preserved snapshot/archive ref first (works even after original worktree GC).
  if (
    workspace?.ownershipKind === "legacy_path" &&
    workspace.removedAt &&
    workspace.archivedBranch &&
    workspace.archivedCommit &&
    repoPath
  ) {
    try {
      const resolvedRescue = (
        await resolveBaseCommit({
          projectRepoPath: repoPath,
          baseRef: workspace.archivedBranch,
        })
      ).toLowerCase();

      if (workspace.archivedCommit.toLowerCase() !== resolvedRescue) {
        return {
          seedKind: "preserved_snapshot",
          seedReady: false,
          verifiedSeedSha: null,
          preservedSnapshotRef: workspace.archivedBranch,
          blockers: ["seed_unpreserved"],
          hasDirtyWorktree: false,
        };
      }

      return {
        seedKind: "preserved_snapshot",
        seedReady: true,
        verifiedSeedSha: resolvedRescue,
        preservedSnapshotRef: workspace.archivedBranch,
        blockers: [],
        hasDirtyWorktree: false,
      };
    } catch {
      return {
        seedKind: "preserved_snapshot",
        seedReady: false,
        verifiedSeedSha: null,
        preservedSnapshotRef: workspace.archivedBranch,
        blockers: ["seed_unpreserved"],
        hasDirtyWorktree: false,
      };
    }
  }

  if (workspace && !workspace.removedAt) {
    const unavailable = {
      seedKind: "verified_head" as const,
      seedReady: false,
      verifiedSeedSha: null,
      preservedSnapshotRef: null,
      blockers: ["seed_unpreserved"],
      hasDirtyWorktree: null,
    };

    try {
      if (!workspace.worktreePath || !workspace.branch) return unavailable;
      const { headSha, preservedSnapshotRef } =
        await verifyLocalCommittedWorktreeSeed({
          worktreePath: workspace.worktreePath,
          parentRepoPath: repoPath ?? workspace.worktreePath,
          branch: workspace.branch,
        });

      if (
        workspace.archivedBranch &&
        repoPath &&
        workspace.archivedCommit?.toLowerCase() === headSha
      ) {
        const archived = await resolveBaseCommit({
          projectRepoPath: repoPath,
          baseRef: workspace.archivedBranch,
        });

        if (archived.toLowerCase() !== headSha) return unavailable;
        return {
          seedKind: "preserved_snapshot",
          seedReady: true,
          verifiedSeedSha: archived.toLowerCase(),
          preservedSnapshotRef: workspace.archivedBranch,
          blockers: [],
          hasDirtyWorktree: false,
        };
      }

      return {
        seedKind: "verified_head",
        seedReady: true,
        verifiedSeedSha: headSha,
        preservedSnapshotRef,
        blockers: [],
        hasDirtyWorktree: false,
      };
    } catch (error) {
      if (isMaisterError(error) && error.details?.reason === "unpreserved_workspace_changes")
        return { ...unavailable, hasDirtyWorktree: true };
      log.warn({
        runId,
        workspaceId: workspace.id,
        reason: "seed_unpreserved",
        code: isMaisterError(error) ? error.code : "workspace_status_unavailable",
      }, "unable to verify return workspace cleanliness");
      return unavailable;
    }
  }

  return {
    seedKind: "preserved_snapshot",
    seedReady: false,
    verifiedSeedSha: null,
    preservedSnapshotRef: null,
    blockers: ["seed_unpreserved"],
    hasDirtyWorktree: false,
  };
}
