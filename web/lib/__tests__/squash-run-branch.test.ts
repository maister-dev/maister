import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  inspectDeliveryBase,
  remoteOnlyCommitCount,
  squashRunBranch,
} from "@/lib/worktree";

const exec = promisify(execFile);

let repo: string;

async function git(args: string[]): Promise<string> {
  const { stdout } = await exec(
    "git",
    ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...args],
    { maxBuffer: 1 << 20 },
  );

  return stdout.trim();
}

async function commit(
  file: string,
  content: string,
  msg: string,
): Promise<void> {
  await writeFile(join(repo, file), content);
  await git(["add", "-A"]);
  await git(["commit", "--no-verify", "-m", msg]);
}

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), "squash-"));
  await git(["init", "-q", "-b", "main"]);
  await commit("README.md", "base\n", "base");
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

describe("squashRunBranch (C2 — squash-on-promote, tree-preserving)", () => {
  it("keeps the rebased target as parent and squashes only the run's commits", async () => {
    await commit("upstream.txt", "upstream\n", "target moved");
    const target = await git(["rev-parse", "HEAD"]);

    await git(["checkout", "-qb", "run"]);
    await commit("a.txt", "one\n", "first run commit");
    await commit("b.txt", "two\n", "second run commit");

    const delivery = await inspectDeliveryBase({
      worktreePath: repo,
      head: await git(["rev-parse", "HEAD"]),
      target,
    });

    expect(delivery).toEqual({ base: target, alreadyInTarget: false });
    await squashRunBranch({
      worktreePath: repo,
      baseCommit: delivery.base,
      message: "maister squashed",
    });

    expect(await git(["rev-parse", "HEAD^1"])).toBe(target);
    expect(await git(["diff", "--name-only", `${target}...HEAD`])).toBe(
      "a.txt\nb.txt",
    );
  });

  it("recognizes a stale squash whose entire patch is present in a newer target", async () => {
    const launchBase = await git(["rev-parse", "HEAD"]);

    await commit("upstream.txt", "upstream\n", "target moved");
    await commit("feature.txt", "feature\n", "task landed outside the PR");
    const targetBefore = await git(["rev-parse", "HEAD"]);

    await commit("another.txt", "new\n", "target moved again");
    const target = await git(["rev-parse", "HEAD"]);

    await git(["checkout", "-qb", "stale-pr", targetBefore]);
    await squashRunBranch({
      worktreePath: repo,
      baseCommit: launchBase,
      message: "stale squash",
    });
    const head = await git(["rev-parse", "HEAD"]);

    expect(await git(["diff", "--name-only", `${target}...HEAD`])).toBe(
      "feature.txt\nupstream.txt",
    );
    expect(
      await inspectDeliveryBase({ worktreePath: repo, head, target }),
    ).toEqual({ base: launchBase, alreadyInTarget: true });
    expect(await git(["rev-parse", "HEAD"])).toBe(head);
  });

  it("collapses N commits into one while preserving the tree byte-for-byte", async () => {
    const base = await git(["rev-parse", "HEAD"]);

    await commit("a.txt", "one\n", "node a attempt 1");
    await commit("a.txt", "two\n", "node a attempt 2");
    await commit("b.txt", "three\n", "node b");

    const treeBefore = await git(["rev-parse", "HEAD^{tree}"]);

    const result = await squashRunBranch({
      worktreePath: repo,
      baseCommit: base,
      message: "maister squashed",
    });

    expect(result.squashed).toBe(true);
    expect(result.collapsed).toBe(3);

    // Exactly one commit now sits between base and HEAD...
    expect(await git(["rev-list", "--count", `${base}..HEAD`])).toBe("1");
    // ...the final tree is byte-identical (the merged content is unchanged)...
    expect(await git(["rev-parse", "HEAD^{tree}"])).toBe(treeBefore);
    // ...and the file contents are intact.
    expect(await git(["show", "HEAD:a.txt"])).toBe("two");
    expect(await git(["show", "HEAD:b.txt"])).toBe("three");
  });

  // ADR-181 (C): a squash PR promotion whose push did not land is reclaimed
  // against a remote that still holds the pre-squash history. Those are the
  // run's own commits — the branch's reflog keeps the head the squash replaced
  // — so the publication check does not count them; a commit only the remote
  // has still counts.
  it("leaves the commits it replaced the branch's own to the publication check", async () => {
    const base = await git(["rev-parse", "HEAD"]);

    await commit("a.txt", "one\n", "c1");
    await commit("a.txt", "two\n", "c2");
    const published = await git(["rev-parse", "HEAD"]);

    expect(
      (
        await squashRunBranch({
          worktreePath: repo,
          baseCommit: base,
          message: "maister squashed",
        })
      ).squashed,
    ).toBe(true);
    expect(
      await remoteOnlyCommitCount({
        projectRepoPath: repo,
        localBranch: "main",
        remoteSha: published,
      }),
    ).toBe(0);

    await git(["checkout", "-q", "-b", "reviewer", published]);
    await commit("b.txt", "fixup\n", "reviewer fixup");
    const foreign = await git(["rev-parse", "HEAD"]);

    await git(["checkout", "-q", "main"]);
    expect(
      await remoteOnlyCommitCount({
        projectRepoPath: repo,
        localBranch: "main",
        remoteSha: foreign,
      }),
    ).toBe(1);
  });

  it("is a no-op when the branch has <=1 commit beyond base", async () => {
    const base = await git(["rev-parse", "HEAD"]);

    await commit("a.txt", "only\n", "single");

    const result = await squashRunBranch({
      worktreePath: repo,
      baseCommit: base,
      message: "maister squashed",
    });

    expect(result.squashed).toBe(false);
    expect(result.reason).toBe("no-commits");
    // History untouched.
    expect(await git(["rev-list", "--count", `${base}..HEAD`])).toBe("1");
  });

  it("never throws on a git failure — returns git-error so the caller keeps_all", async () => {
    const result = await squashRunBranch({
      worktreePath: repo,
      // A well-formed but non-existent SHA → rev-list fails inside the guard.
      baseCommit: "0".repeat(40),
      message: "maister squashed",
    });

    expect(result.squashed).toBe(false);
    expect(result.reason).toBe("git-error");
  });

  // Spawns over a dozen git processes. On a loaded CI runner this case alone
  // has taken over 10 s, twice the 5 s unit default.
  it("preserves uncommitted (unstaged) worktree changes through the squash", async () => {
    const base = await git(["rev-parse", "HEAD"]);

    await commit("a.txt", "one\n", "c1");
    await commit("a.txt", "two\n", "c2");
    // Dirty the worktree (unstaged) — must survive the soft-reset squash.
    await writeFile(join(repo, "a.txt"), "dirty\n");

    const result = await squashRunBranch({
      worktreePath: repo,
      baseCommit: base,
      message: "maister squashed",
    });

    expect(result.squashed).toBe(true);
    // The committed tree is the last committed state ("two"), dirt stays unstaged.
    expect(await git(["show", "HEAD:a.txt"])).toBe("two");
    const porcelain = await git(["status", "--porcelain"]);

    expect(porcelain).toContain("a.txt");
  }, 30_000);
});
