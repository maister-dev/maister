import { describe, expect, it, vi } from "vitest";

const { runGitMock, executeRepoGitBytesMock, realpathMock } = vi.hoisted(
  () => ({
    runGitMock: vi.fn(),
    executeRepoGitBytesMock: vi.fn(),
    realpathMock: vi.fn(),
  }),
);

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();

  return {
    ...actual,
    realpath: realpathMock,
  };
});

vi.mock("@/lib/worktree/git-exec", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/worktree/git-exec")>();

  return {
    ...actual,
    runGit: runGitMock,
  };
});

vi.mock("@/lib/project-config-persistence/git-process", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/project-config-persistence/git-process")
    >();

  return {
    ...actual,
    executeRepositoryGitBytes: executeRepoGitBytesMock,
  };
});

import { verifyDeliveredCommitReversal } from "@/lib/worktree/delivery-history";
import { readLocalCommittedWorkspace } from "@/lib/worktree/preview";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);

describe("worktree non-object rejection guards in delivery-history and preview", () => {
  it("verifyDeliveredCommitReversal returns false instead of throwing TypeError when runGit rejects with null", async () => {
    runGitMock.mockRejectedValueOnce(null);

    await expect(
      verifyDeliveredCommitReversal({
        projectRepoPath: "/tmp/repo",
        deliveredCommit: SHA_A,
        revertCommit: SHA_B,
        targetHead: SHA_C,
      }),
    ).resolves.toBe(false);
  });

  it("readLocalCommittedWorkspace fails with stale_source MaisterError instead of TypeError when realpath rejects with null", async () => {
    realpathMock.mockRejectedValueOnce(null);

    await expect(
      readLocalCommittedWorkspace(
        {
          workspaceId: "ws-1",
          worktreePath: "/tmp/wt",
          parentRepoPath: "/tmp/repo",
          base: SHA_A,
          branch: "maister/test",
          signal: new AbortController().signal,
        },
        async () => "ok",
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "stale_source" },
    });
  });
});
