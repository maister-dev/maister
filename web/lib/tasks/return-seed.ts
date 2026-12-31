import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { Run } from "@/lib/db/schema";

import pino from "pino";

import { isRetainedArchiveRef } from "../../../runtime/workspace-prepare";
import type { projects, workspaces } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { requireLocalProjectPath } from "@/lib/project-source";
import type { DeliveryObligation } from "@/lib/runs/delivery-policy";
import { resolveBaseCommit, statusPorcelain } from "@/lib/worktree";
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
  const observedMergedWithoutSha =
    run.status === "Done" &&
    workspace?.promotionState === "done" &&
    workspace.prState === "merged" &&
    !run.mergeCommitSha &&
    !workspace.prMergeCommitSha;

  if (
    run.status === "Done" &&
    workspace?.promotionState === "done" &&
    (run.mergeCommitSha || workspace.prMergeCommitSha)
  ) {
    const deliveredSha = run.mergeCommitSha ?? workspace.prMergeCommitSha ?? null;

    if (deliveredSha && /^[0-9a-f]{40,64}$/i.test(deliveredSha)) {
      return {
        seedKind: "delivered_base",
        seedReady: true,
        verifiedSeedSha: deliveredSha.toLowerCase(),
        preservedSnapshotRef: null,
        blockers: [],
        hasDirtyWorktree: false,
      };
    }
  }

  if (observedMergedWithoutSha) {
    // R10 / F20: Never fall back to pre-merge local worktree or archivedBranch
    // when a merged PR lacks an attributable merge commit SHA.
    log.warn(
      {
        runId: run.id,
        workspaceId: workspace?.id ?? null,
        reason: "delivered_commit_unattributable",
      },
      "return seed custody refused: merged PR lacks attributable merge commit SHA",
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
      }, "[FIX:B07] host-owned return seed could not be verified");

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
      if ((await statusPorcelain({ worktreePath: workspace.worktreePath })).trim())
        return { ...unavailable, hasDirtyWorktree: true };
      const preservedSnapshotRef = `refs/heads/${workspace.branch}`;
      const headSha = await resolveBaseCommit({
        projectRepoPath: workspace.worktreePath,
        baseRef: "HEAD",
      });
      const checkedOutBranch = await currentBranchName(workspace.worktreePath);

      if (checkedOutBranch !== workspace.branch) return unavailable;
      const branchTip = await resolveBaseCommit({
        projectRepoPath: repoPath ?? workspace.worktreePath,
        baseRef: preservedSnapshotRef,
      });

      if (branchTip.toLowerCase() !== headSha.toLowerCase()) return unavailable;

      if (workspace.archivedBranch && repoPath && workspace.archivedCommit?.toLowerCase() === headSha.toLowerCase()) {
        const archived = await resolveBaseCommit({
          projectRepoPath: repoPath,
          baseRef: workspace.archivedBranch,
        });

        if (archived.toLowerCase() !== headSha.toLowerCase()) return unavailable;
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
        verifiedSeedSha: headSha.toLowerCase(),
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
