import type { Db } from "@/lib/execution-host/db";

import { describe, expect, it, vi } from "vitest";

import { readAddressedWorkspaceStatus } from "@/lib/execution-host/workspace-preparation";
import { resolveReturnSeedCustody } from "@/lib/tasks/return-for-corrections";

vi.mock("@/lib/execution-host/workspace-preparation", async (original) => ({
  ...await original<typeof import("@/lib/execution-host/workspace-preparation")>(),
  readAddressedWorkspaceStatus: vi.fn(),
}));

vi.mock("@/lib/execution-host/hosts", async (original) => ({
  ...await original<typeof import("@/lib/execution-host/hosts")>(),
  getHostById: async () => ({ id: "host-1" }),
}));
vi.mock("@/lib/execution-host/default-transport", async (original) => ({
  ...await original<typeof import("@/lib/execution-host/default-transport")>(),
  transportForExecutionHost: () => ({
    resolveWorkspaceRevision: async (repositoryId: string, ref: string, pinnedCommit: string) => {
      if (ref !== "refs/heads/main") throw new Error("Unavailable branch");
      return { repositoryId, ref, commit: pinnedCommit, pinnedCommit };
    },
  }),
}));

const baseProject = {
  id: "proj-1",
  sourceKind: "local",
  repoPath: "/tmp/nonexistent-repo-f20",
  mainBranch: "main",
} as never;

describe("resolveReturnSeedCustody (F20)", () => {
  it("blocks corrections from an old archive when a rebase lacks a valid delivered commit", async () => {
    const inspect = (promotedHeadSha: string | null) =>
      resolveReturnSeedCustody({
        db: {} as Db,
        project: baseProject,
        run: {
          id: "run-rebase",
          status: "Done",
          agentWorkspace: "worktree",
          mergeCommitSha: null,
          promotedHeadSha,
        } as never,
        workspace: {
          id: "ws-rebase",
          ownershipKind: "host_owned",
          promotionMode: "rebase_merge",
          promotionState: "done",
          prState: null,
          prMergeCommitSha: null,
          removedAt: new Date(),
          archivedBranch: "refs/heads/maister/archive/pre-rebase",
          archivedCommit: "a".repeat(40),
        } as never,
        obligation: "code_delivery",
        hasValidResult: true,
      });

    for (const missing of [null, "b".repeat(41)]) {
      expect(await inspect(missing)).toMatchObject({
        seedKind: "delivered_base",
        seedReady: false,
        verifiedSeedSha: null,
        blockers: ["delivered_commit_unattributable"],
      });
    }
  });

  it("never substitutes workspace.baseCommit when a merged PR lacks an attributable merge SHA", async () => {
    const res = await resolveReturnSeedCustody({
      db: {} as Db,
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

  it("R10: refuses delivered_commit_unattributable even if a pre-merge archivedBranch or live worktree still exists", async () => {
    const res = await resolveReturnSeedCustody({
      db: {} as Db,
      run: {
        id: "run-1b",
        status: "Done",
        agentWorkspace: "worktree",
        mergeCommitSha: null,
        promotedHeadSha: "2".repeat(40),
      } as never,
      workspace: {
        id: "ws-1b",
        promotionState: "done",
        prState: "merged",
        prMergeCommitSha: null,
        baseCommit: "1".repeat(40),
        parentRepoPath: "/tmp/nonexistent-repo-f20",
        archivedBranch: "maister/archive/pre-merge",
        archivedCommit: "2".repeat(40),
        worktreePath: "/tmp/nonexistent-repo-f20",
        branch: "run-branch",
        removedAt: null,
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
      db: {} as Db,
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

  it("keeps a live workspace with an unreadable checkout blocked even on an existing branch", async () => {
    const result = await resolveReturnSeedCustody({
      db: {} as Db,
      project: baseProject,
      run: { status: "Review", agentWorkspace: "worktree" } as never,
      workspace: { worktreePath: "/tmp/nonexistent-repo-f20", removedAt: null } as never,
      obligation: "code_delivery",
      hasValidResult: true,
    });

    expect(result).toMatchObject({ seedReady: false, hasDirtyWorktree: null, blockers: ["seed_unpreserved"] });
  });

  it("accepts only a clean checkout on the original host generation", async () => {
    const inspect = () => resolveReturnSeedCustody({
      db: {} as Db,
      project: baseProject,
      run: { status: "Review", agentWorkspace: "worktree" } as never,
      workspace: { ownershipKind: "host_owned", projectId: "proj-1", executionHostId: "host-1", executionWorkspaceId: "checkout", workspaceGeneration: 2, branch: "run" } as never,
      obligation: "code_delivery",
      hasValidResult: true,
    });
    const sha = "a".repeat(40);

    for (const generation of [1, 2]) {
      vi.mocked(readAddressedWorkspaceStatus).mockResolvedValueOnce({
        headState: "branch",
        workingTree: "clean",
        workspace: { handle: "checkout", generation, mode: "ownWorktree", observedCommit: sha },
      } as never);
      expect(await inspect()).toMatchObject({
        seedReady: generation === 2,
        verifiedSeedSha: generation === 2 ? sha : null,
        preservedSnapshotRef: generation === 2 ? "refs/heads/main" : null,
      });
    }
  });
});
