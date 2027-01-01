import type { ParkedWritableWorktreeSnapshot } from "@/lib/agents/writable-resume-snapshot";

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { assertLocalResumeWorkspaceRecord } from "@/lib/agents/writable-resume-policy";
import {
  computeLocalWorktreeStateDigest,
  parseParkedWritableWorktreeSnapshot,
  WRITABLE_RESUME_DEFAULT_MAX_FILE_BYTES,
} from "@/lib/agents/writable-resume-snapshot";
import { assertWritableCheckpoint, verifyHostWorktreeState } from "@/lib/agents/writable-resume-verify";

const exec = promisify(execFile);

const head = "a".repeat(40);
const tree = "b".repeat(40);
const indexDigest = "c".repeat(64);
const headRef = "refs/heads/maister/run-1";
const writableDigest = "d".repeat(64);
const restart = { checkpointHead: head, head, headRef, tree, indexDigest, writableDigest };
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
  statusDigest: createHash("sha256").update(JSON.stringify({ head, tree, indexDigest, writableDigest })).digest("hex"),
  acpSessionId: "acp-sess-1",
  executionHostId: "host-1",
};

describe("writable checkpoint evidence (F13)", () => {
  it.each(["local", "host_owned"] as const)("requires HEAD, status and versioned %s checkout identity", (ownershipKind) => {
    // A v1 local checkpoint can carry the supervisor's adopted handle too.
    const proof = ownershipKind === "local"
      ? { ...snapshot, ownershipKind, worktreePath: "/repo/checkout", parentRepoPath: "/repo",
          workspaceGeneration: null, headRef: undefined }
      : snapshot;
    const parse = (value: unknown) => parseParkedWritableWorktreeSnapshot({ parkedWorkspaceSnapshot: value });
    const incomplete = ownershipKind === "local"
      ? [{ worktreePath: null }, { parentRepoPath: null }, { branch: null }]
      : [{ executionWorkspaceId: null }, { workspaceGeneration: null }, { workspaceGeneration: 0 }, { headRef: undefined }];

    expect(() => assertWritableCheckpoint(parse(proof))).not.toThrow();
    for (const malformed of [
      { headSha: null }, { statusDigest: null }, { version: 2 }, { workspaceId: null },
      { ownershipKind: ownershipKind === "local" ? "host_owned" : "local" },
      { limitAxis: "future_bound" }, { limitAxis: null }, ...incomplete,
    ]) {
      expect(() => assertWritableCheckpoint(parse({ ...proof, ...malformed }))).toThrow(
        expect.objectContaining({ code: "PRECONDITION", details: { reason: "resumed_worktree_missing" } }),
      );
    }
    expect(() => assertWritableCheckpoint(parse({ ...proof, statusDigest: null, limitAxis: "representation" }))).toThrow(
      expect.objectContaining({ details: { reason: "writable_resume_snapshot_limit" } }),
    );
    if (ownershipKind === "local") {
      const row = {
        id: snapshot.workspaceId!, ownershipKind: "legacy_path" as const, runId: "run-1", projectId: "project-1",
        companyId: null, worktreePath: proof.worktreePath, parentRepoPath: proof.parentRepoPath, branch: proof.branch,
        executionHostId: null, executionWorkspaceId: null, workspaceGeneration: null, baseCommit: null,
        preparationAssignmentId: null, removedAt: null,
      };
      expect(() => assertLocalResumeWorkspaceRecord(row, proof)).not.toThrow();
      expect(() => assertLocalResumeWorkspaceRecord({ ...row, parentRepoPath: "/other" }, proof)).toThrow(
        expect.objectContaining({ details: { reason: "resumed_worktree_missing" } }),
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
    expect(() => verifyHostWorktreeState(snapshot, { ...restart, writableDigest: undefined, nestedDigest: null }, status))
      .toThrow(missing);
    expect(() => verifyHostWorktreeState(snapshot, { ...restart, writableDigest: "f".repeat(64) }, status))
      .toThrow(refusal("resumed_worktree_dirty_bytes_changed"));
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

async function initTempGitRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "maister-wr-snap-"));

  await exec("git", ["-C", dir, "init", "-q", "-b", "main"]);
  await writeFile(path.join(dir, "README.md"), "base\n", "utf8");
  await exec("git", ["-C", dir, "add", "README.md"]);
  await exec("git", [
    "-C",
    dir,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-qm",
    "init",
  ]);

  return dir;
}

describe("computeLocalWorktreeStateDigest hardening", () => {
  it("tracks exact dirty submodule bytes even when local Git configuration ignores them", async () => {
    const repo = await initTempGitRepo();
    const child = await initTempGitRepo();
    try {
      const git = (...args: string[]) => exec("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args]);
      await git("-c", "protocol.file.allow=always", "submodule", "add", child, "child");
      await git("commit", "-qm", "add child");
      await git("config", "submodule.child.ignore", "dirty");
      const before = await computeLocalWorktreeStateDigest(repo);
      await writeFile(path.join(repo, "child", "README.md"), "different contents");
      const dirty = await computeLocalWorktreeStateDigest(repo);

      expect(dirty.statusDigest).not.toBe(before.statusDigest);
      expect(await computeLocalWorktreeStateDigest(repo)).toEqual(dirty);
      await writeFile(path.join(repo, "child", "README.md"), "different contents again");
      expect((await computeLocalWorktreeStateDigest(repo)).statusDigest).not.toBe(dirty.statusDigest);
    } finally {
      await rm(repo, {recursive:true,force:true});
      await rm(child, {recursive:true,force:true});
    }
  });

  it("refuses an undecodable index path instead of inspecting a different filename", async () => {
    const repo = await initTempGitRepo();

    try {
      // git update-index writes the supplied bytes even on a filesystem that rejects this name.
      const { stdout } = await exec("git", ["-C", repo, "rev-parse", "HEAD:README.md"]);
      const indexInfo = Buffer.concat([
        Buffer.from(`100644 ${stdout.trim()}\tbad-`),
        Buffer.from([0xff, 0]),
      ]);
      const update = exec("git", ["-C", repo, "update-index", "-z", "--index-info"]);

      update.child.stdin!.end(indexInfo);
      await update;
      await expect(computeLocalWorktreeStateDigest(repo)).rejects.toMatchObject({
        code: "PRECONDITION", details: { reason: "unsupported_checkout" },
      });
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("detects mutations and commits inside an untracked nested Git repository", async () => {
    const repoDir = await initTempGitRepo();

    try {
      const nestedDir = path.join(repoDir, "nested-repo");

      await mkdir(nestedDir, { recursive: true });
      await exec("git", ["-C", nestedDir, "init", "-q", "-b", "main"]);
      await writeFile(path.join(nestedDir, "notes.txt"), "v1\n", "utf8");

      const first = await computeLocalWorktreeStateDigest(repoDir);
      const repeated = await computeLocalWorktreeStateDigest(repoDir);

      expect(repeated).toEqual(first);

      // Mutating a file inside the nested Git repository must alter statusDigest.
      await writeFile(path.join(nestedDir, "notes.txt"), "v2-mutated\n", "utf8");
      const afterFileMutation = await computeLocalWorktreeStateDigest(repoDir);

      expect(afterFileMutation.headSha).toBe(first.headSha);
      expect(afterFileMutation.statusDigest).not.toBe(first.statusDigest);

      // Committing inside the nested repository must also alter statusDigest.
      await exec("git", ["-C", nestedDir, "add", "notes.txt"]);
      await exec("git", [
        "-C",
        nestedDir,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-qm",
        "nested commit",
      ]);
      const afterNestedCommit = await computeLocalWorktreeStateDigest(repoDir);

      expect(afterNestedCommit.statusDigest).not.toBe(
        afterFileMutation.statusDigest,
      );
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it("refuses dirty files exceeding the per-file and total byte bounds without OOM buffering", async () => {
    const repoDir = await initTempGitRepo();

    try {
      const hugePath = path.join(repoDir, "oversize.bin");

      await writeFile(hugePath, "", "utf8");
      await truncate(hugePath, WRITABLE_RESUME_DEFAULT_MAX_FILE_BYTES + 1);

      await expect(
        computeLocalWorktreeStateDigest(repoDir),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: {
          reason: "writable_resume_snapshot_limit",
          limitAxis: "file_bytes",
        },
      });

      // Also verify custom total-byte and entry limits fail closed cleanly.
      await rm(hugePath);
      await writeFile(path.join(repoDir, "a.txt"), "a".repeat(256), "utf8");
      await writeFile(path.join(repoDir, "b.txt"), "b".repeat(256), "utf8");

      await expect(
        computeLocalWorktreeStateDigest(repoDir, { maxTotalBytes: 300 }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: {
          reason: "writable_resume_snapshot_limit",
          limitAxis: "total_bytes",
        },
      });

      await expect(
        computeLocalWorktreeStateDigest(repoDir, { maxEntries: 1 }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: {
          reason: "writable_resume_snapshot_limit",
          limitAxis: "entries",
        },
      });
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});
