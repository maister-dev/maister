import type { ParkedWritableWorktreeSnapshot } from "@/lib/agents/writable-resume-snapshot";

import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { assertWritableCheckpoint, verifyHostWorktreeState } from "@/lib/agents/writable-resume-verify";

const head = "a".repeat(40);
const tree = "b".repeat(40);
const indexDigest = "c".repeat(64);
const headRef = "refs/heads/maister/run-1";
const restart = { checkpointHead: head, head, headRef, tree, indexDigest };
const snapshot: ParkedWritableWorktreeSnapshot = {
  version: 1,
  capturedAt: "2026-12-30T10:00:00.000Z",
  ownershipKind: "host_owned",
  workspaceId: "ws-host-1",
  worktreePath: null,
  parentRepoPath: null,
  executionWorkspaceId: "handle-1",
  workspaceGeneration: 1,
  branch: "maister/run-1",
  headRef,
  headSha: head,
  statusDigest: createHash("sha256").update(JSON.stringify({ head, tree, indexDigest })).digest("hex"),
  acpSessionId: "acp-sess-1",
  executionHostId: "host-1",
};

describe("writable checkpoint evidence (F13)", () => {
  it.each(["local", "host_owned"] as const)("requires both HEAD and status for %s checkouts", (ownershipKind) => {
    for (const missing of [{ headSha: null }, { statusDigest: null }]) {
      expect(() => assertWritableCheckpoint({ ...snapshot, ownershipKind, ...missing })).toThrow(
        expect.objectContaining({ code: "PRECONDITION", details: { reason: "resumed_worktree_missing" } }),
      );
    }
  });

  it("checks the observed commit, branch and dirty bytes against the host checkpoint", () => {
    const status = { observedCommit: head, headState: "branch" } as const;
    const refusal = (reason: string) =>
      expect.objectContaining({ code: "PRECONDITION", details: expect.objectContaining({ reason }) });
    const changed = refusal("resumed_worktree_commit_changed");
    const missing = refusal("resumed_worktree_missing");
    const other = "d".repeat(40);

    expect(() => verifyHostWorktreeState(snapshot, undefined, status)).toThrow(missing);
    expect(() => verifyHostWorktreeState(snapshot, restart, { ...status, observedCommit: other })).toThrow(missing);
    expect(() => verifyHostWorktreeState(snapshot, { ...restart, head: other }, { ...status, observedCommit: other }))
      .toThrow(changed);
    expect(() => verifyHostWorktreeState(snapshot, { ...restart, headRef: "refs/heads/other" }, status)).toThrow(changed);
    expect(() => verifyHostWorktreeState(snapshot, { ...restart, headRef: "HEAD" }, { ...status, headState: "detached" }))
      .toThrow(changed);
    expect(() => verifyHostWorktreeState(snapshot, { ...restart, tree: "e".repeat(40) }, status))
      .toThrow(refusal("resumed_worktree_dirty_bytes_changed"));
    expect(verifyHostWorktreeState(snapshot, restart, status)).toEqual(head);
  });
});
