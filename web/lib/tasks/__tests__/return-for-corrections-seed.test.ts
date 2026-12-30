import { describe, expect, it } from "vitest";

import { resolveReturnSeedCustody } from "@/lib/tasks/return-for-corrections";

const baseProject = {
  id: "proj-1",
  sourceKind: "local",
  repoPath: "/tmp/nonexistent-repo-f20",
  mainBranch: "main",
} as never;

describe("resolveReturnSeedCustody (F20)", () => {
  it("never substitutes workspace.baseCommit when a merged PR lacks an attributable merge SHA", async () => {
    const res = await resolveReturnSeedCustody({
      run: {
        id: "run-1",
        status: "Done",
        agentWorkspace: "worktree",
        mergeCommitSha: null,
      } as never,
      workspace: {
        id: "ws-1",
        promotionState: "done",
        prState: "merged",
        prMergeCommitSha: null,
        baseCommit: "1".repeat(40),
        parentRepoPath: "/tmp/nonexistent-repo-f20",
        archivedBranch: null,
        archivedCommit: null,
        worktreePath: null,
        removedAt: new Date("2026-12-30T10:00:00.000Z"),
      } as never,
      project: baseProject,
      obligation: "code_delivery",
      hasValidResult: true,
    });

    expect(res).toEqual({
      seedKind: "delivered_base",
      seedReady: false,
      verifiedSeedSha: null,
      preservedSnapshotRef: null,
      blockers: ["delivered_commit_unattributable"],
      hasDirtyWorktree: false,
    });
  });

  it("uses the attributable prMergeCommitSha when recorded on a merged PR", async () => {
    const mergeSha = "a".repeat(40);
    const res = await resolveReturnSeedCustody({
      run: {
        id: "run-2",
        status: "Done",
        agentWorkspace: "worktree",
        mergeCommitSha: null,
      } as never,
      workspace: {
        id: "ws-2",
        promotionState: "done",
        prState: "merged",
        prMergeCommitSha: mergeSha,
        baseCommit: "1".repeat(40),
        parentRepoPath: "/tmp/nonexistent-repo-f20",
        archivedBranch: null,
        archivedCommit: null,
        worktreePath: null,
        removedAt: new Date("2026-12-30T10:00:00.000Z"),
      } as never,
      project: baseProject,
      obligation: "code_delivery",
      hasValidResult: true,
    });

    expect(res).toEqual({
      seedKind: "delivered_base",
      seedReady: true,
      verifiedSeedSha: mergeSha,
      preservedSnapshotRef: null,
      blockers: [],
      hasDirtyWorktree: false,
    });
  });
});
