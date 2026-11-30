import { beforeEach, describe, expect, it, vi } from "vitest";

import { isMaisterError } from "@/lib/errors";
import { ingestForReworkReturn } from "@/lib/runs/rework-claim-ingest";

const listRemotesMock = vi.fn<() => Promise<string[]>>();
const fetchRemoteMock = vi.fn<() => Promise<void>>();
const remoteTrackingRefExistsMock = vi.fn<() => Promise<boolean>>();
const fastForwardWorktreeToRefMock = vi.fn();

vi.mock("@/lib/worktree", () => ({
  listRemotes: (...args: unknown[]) => listRemotesMock(...(args as [])),
  fetchRemote: (...args: unknown[]) => fetchRemoteMock(...(args as [])),
  remoteTrackingRefExists: (...args: unknown[]) =>
    remoteTrackingRefExistsMock(...(args as [])),
  fastForwardWorktreeToRef: (...args: unknown[]) =>
    fastForwardWorktreeToRefMock(...(args as [])),
}));

beforeEach(() => {
  listRemotesMock.mockReset();
  fetchRemoteMock.mockReset();
  remoteTrackingRefExistsMock.mockReset();
  fastForwardWorktreeToRefMock.mockReset();
});

describe("T-FC11 ADR-228 — ingestForReworkReturn (published + handoff sources)", () => {
  it("T-FC11: defaults to published source and fast-forwards from workspaces.published_*", async () => {
    listRemotesMock.mockResolvedValue(["origin"]);
    fetchRemoteMock.mockResolvedValue(undefined);
    remoteTrackingRefExistsMock.mockResolvedValue(true);
    fastForwardWorktreeToRefMock.mockResolvedValue({
      kind: "fast_forwarded",
      before: "1111",
      after: "2222",
    });

    const result = await ingestForReworkReturn({
      runId: "run-1",
      worktreePath: "/tmp/wt",
      parentRepoPath: "/tmp/repo",
      branch: "maister/run-1",
      published: { remote: "origin", branch: "feature/ABC-1" },
    });

    expect(fetchRemoteMock).toHaveBeenCalledWith({
      projectRepoPath: "/tmp/repo",
      name: "origin",
    });
    expect(remoteTrackingRefExistsMock).toHaveBeenCalledWith(
      "/tmp/wt",
      "origin/feature/ABC-1",
    );
    expect(fastForwardWorktreeToRefMock).toHaveBeenCalledWith(
      "/tmp/wt",
      "origin/feature/ABC-1",
    );
    expect(result).toEqual({
      fastForwarded: true,
      before: "1111",
      after: "2222",
      remote: "origin",
      source: "published",
      ingestedBranch: "feature/ABC-1",
    });
  });

  it("T-FC11: ingests server-recorded handoff branch when source.kind is 'handoff'", async () => {
    listRemotesMock.mockResolvedValue(["origin", "backup"]);
    fetchRemoteMock.mockResolvedValue(undefined);
    remoteTrackingRefExistsMock.mockResolvedValue(true);
    fastForwardWorktreeToRefMock.mockResolvedValue({
      kind: "fast_forwarded",
      before: "aaaa",
      after: "bbbb",
    });

    const result = await ingestForReworkReturn({
      runId: "run-2",
      worktreePath: "/tmp/wt",
      parentRepoPath: "/tmp/repo",
      branch: "maister/run-2",
      source: { kind: "handoff" },
      handoff: { remote: "backup", branch: "maister/handoff/run-2" },
    });

    expect(fetchRemoteMock).toHaveBeenCalledWith({
      projectRepoPath: "/tmp/repo",
      name: "backup",
    });
    expect(remoteTrackingRefExistsMock).toHaveBeenCalledWith(
      "/tmp/wt",
      "backup/maister/handoff/run-2",
    );
    expect(result).toEqual({
      fastForwarded: true,
      before: "aaaa",
      after: "bbbb",
      remote: "backup",
      source: "handoff",
      ingestedBranch: "maister/handoff/run-2",
    });
  });

  it("T-FC11: refuses source.kind='handoff' when no handoff branch is recorded (handoff_branch_not_recorded) or remote mismatches (handoff_remote_mismatch)", async () => {
    listRemotesMock.mockResolvedValue(["origin", "backup"]);

    let missingErr: unknown = null;

    try {
      await ingestForReworkReturn({
        runId: "run-3",
        worktreePath: "/tmp/wt",
        parentRepoPath: "/tmp/repo",
        branch: "maister/run-3",
        source: { kind: "handoff" },
        handoff: null,
      });
    } catch (err) {
      missingErr = err;
    }

    expect(isMaisterError(missingErr)).toBe(true);
    expect(isMaisterError(missingErr) ? missingErr.code : null).toBe(
      "PRECONDITION",
    );
    expect(isMaisterError(missingErr) ? missingErr.details?.reason : null).toBe(
      "handoff_branch_not_recorded",
    );
    expect(fetchRemoteMock).not.toHaveBeenCalled();

    let mismatchErr: unknown = null;

    try {
      await ingestForReworkReturn({
        runId: "run-3",
        worktreePath: "/tmp/wt",
        parentRepoPath: "/tmp/repo",
        branch: "maister/run-3",
        source: { kind: "handoff", remote: "backup" },
        handoff: { remote: "origin", branch: "maister/handoff/run-3" },
      });
    } catch (err) {
      mismatchErr = err;
    }

    expect(isMaisterError(mismatchErr)).toBe(true);
    expect(isMaisterError(mismatchErr) ? mismatchErr.code : null).toBe(
      "PRECONDITION",
    );
    expect(
      isMaisterError(mismatchErr) ? mismatchErr.details?.reason : null,
    ).toBe("handoff_remote_mismatch");
    expect(fetchRemoteMock).not.toHaveBeenCalled();
  });

  it("T-FC11: refuses unknown remote against allow-list, preserves non-FF PRECONDITION payload, and treats missing remote/upstream as local-only no-op", async () => {
    listRemotesMock.mockResolvedValue(["origin"]);

    await expect(
      ingestForReworkReturn({
        runId: "run-4",
        worktreePath: "/tmp/wt",
        parentRepoPath: "/tmp/repo",
        branch: "maister/run-4",
        source: { kind: "published", remote: "evil-remote" },
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    // Non-FF divergence preserves command, SHAs, counts, and copyable instructions
    fetchRemoteMock.mockResolvedValue(undefined);
    remoteTrackingRefExistsMock.mockResolvedValue(true);
    fastForwardWorktreeToRefMock.mockResolvedValue({
      kind: "diverged",
      command: "git merge --ff-only origin/maister/handoff/run-4",
      localSha: "1111",
      remoteSha: "2222",
      aheadBy: 1,
      behindBy: 2,
    });

    let divErr: unknown = null;

    try {
      await ingestForReworkReturn({
        runId: "run-4",
        worktreePath: "/tmp/wt",
        parentRepoPath: "/tmp/repo",
        branch: "maister/run-4",
        source: { kind: "handoff" },
        handoff: { remote: "origin", branch: "maister/handoff/run-4" },
      });
    } catch (err) {
      divErr = err;
    }

    expect(isMaisterError(divErr)).toBe(true);
    expect(isMaisterError(divErr) ? divErr.code : null).toBe("PRECONDITION");
    expect(isMaisterError(divErr) ? divErr.details : null).toMatchObject({
      command: "git merge --ff-only origin/maister/handoff/run-4",
      localSha: "1111",
      remoteSha: "2222",
      aheadBy: 1,
      behindBy: 2,
      instructions: expect.arrayContaining([
        expect.stringContaining("origin/maister/handoff/run-4"),
      ]),
    });

    // Missing remote -> local-only no-op
    listRemotesMock.mockResolvedValue([]);
    const noRemote = await ingestForReworkReturn({
      runId: "run-5",
      worktreePath: "/tmp/wt",
      parentRepoPath: "/tmp/repo",
      branch: "maister/run-5",
    });

    expect(noRemote).toEqual({
      fastForwarded: false,
      before: null,
      after: null,
      remote: null,
      source: "local",
      ingestedBranch: null,
    });

    // Absent upstream -> local-only no-op
    listRemotesMock.mockResolvedValue(["origin"]);
    remoteTrackingRefExistsMock.mockResolvedValue(false);
    const noUpstream = await ingestForReworkReturn({
      runId: "run-6",
      worktreePath: "/tmp/wt",
      parentRepoPath: "/tmp/repo",
      branch: "maister/run-6",
    });

    expect(noUpstream).toEqual({
      fastForwarded: false,
      before: null,
      after: null,
      remote: "origin",
      source: "local",
      ingestedBranch: null,
    });
  });
});
