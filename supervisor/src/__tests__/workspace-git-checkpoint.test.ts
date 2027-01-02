import type { WorkspaceRow } from "../host-state";

import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

import { inspectOwnedGitState } from "../workspace-git-checkpoint";

const exec = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec(
    "git",
    [
      "-C",
      cwd,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      ...args,
    ],
    { env: { ...process.env, LC_ALL: "C" } },
  );

  return stdout.trim();
}

async function initRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  await git(dir, "init", "-q", "-b", "main");
  await writeFile(path.join(dir, "README.md"), "base\n", "utf8");
  await git(dir, "add", "README.md");
  await git(dir, "commit", "-qm", "init");

  return git(dir, "rev-parse", "HEAD");
}

function ownedFor(realPath: string, repoPath: string) {
  const workspace: WorkspaceRow = {
    id: `ws_${"a".repeat(32)}`,
    runId: "run-1",
    kind: "git_worktree",
    projectSlug: "demo",
    path: realPath,
    realPath,
    repoPath,
    runDir: path.dirname(realPath),
    adoptedAt: new Date().toISOString(),
    releasedAt: null,
    contextMounts: null,
  };

  return {
    workspace,
    git: ["--no-replace-objects", "-C", realPath] as const,
  };
}

describe("inspectOwnedGitState", () => {
  it("binds raw tracked and untracked bytes despite Git's line-ending normalization", async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "maister-wgc-raw-")));
    const repo = path.join(root, "main");
    const checkout = path.join(root, "checkout");
    try {
      await initRepo(repo);
      await writeFile(path.join(repo, ".gitattributes"), "* text eol=lf\n");
      await git(repo, "add", ".gitattributes");
      await git(repo, "commit", "-qm", "normalize text");
      const head = await git(repo, "rev-parse", "HEAD");
      await git(repo, "worktree", "add", "-q", checkout, "-b", "wt-branch");
      const inspect = () => inspectOwnedGitState(ownedFor(checkout, repo), head, head);

      for (const name of ["README.md", "untracked.txt"]) {
        const file = path.join(checkout, name);
        await writeFile(file, "edited\r\n");
        const before = await inspect();
        await writeFile(file, "edited\n");
        const after = await inspect();
        expect(after).toMatchObject({ head, tree: before.tree, indexDigest: before.indexDigest });
        expect(after.writableDigest).not.toEqual(before.writableDigest);
        await writeFile(file, "edited\r\n");
        expect(await inspect()).toEqual(before);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("digests legitimate submodules inside linked worktrees and degrades symlinked/escaped/unborn nested .git cleanly", async () => {
    const base = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "maister-wgc-nested-")),
    );

    try {
      const mainRepo = path.join(base, "main");
      const subOrigin = path.join(base, "sub-origin");
      const outsideRepo = path.join(base, "outside");
      const wtPath = path.join(base, "wt");

      await initRepo(mainRepo);
      await initRepo(subOrigin);
      await initRepo(outsideRepo);

      await git(
        mainRepo,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        subOrigin,
        "child",
      );
      await git(mainRepo, "commit", "-qm", "add child submodule");
      await git(mainRepo, "worktree", "add", "-q", wtPath, "-b", "wt-branch");
      await git(
        wtPath,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "update",
        "--init",
      );

      const head = await git(wtPath, "rev-parse", "HEAD");
      const owned = ownedFor(wtPath, mainRepo);

      // 1. Confined submodule inside a linked worktree produces a deterministic writableDigest.
      const cleanState = await inspectOwnedGitState(owned, head, head);

      expect(cleanState.writableDigest).toMatch(/^[a-f0-9]{64}$/u);

      // Mutating the submodule working tree changes writableDigest.
      await writeFile(path.join(wtPath, "child", "README.md"), "edited\n", "utf8");
      const dirtyState = await inspectOwnedGitState(owned, head, head);

      expect(dirtyState.writableDigest).toMatch(/^[a-f0-9]{64}$/u);
      expect(dirtyState.writableDigest).not.toBe(cleanState.writableDigest);

      // 2. Out-of-tree .git pointer degrades cleanly (omits writableDigest instead of probing outsideRepo).
      const childDotGit = path.join(wtPath, "child", ".git");
      const originalDotGit = await (await import("node:fs/promises")).readFile(
        childDotGit,
        "utf8",
      );

      await writeFile(
        childDotGit,
        `gitdir: ${path.join(outsideRepo, ".git")}\n`,
        "utf8",
      );
      const escapedState = await inspectOwnedGitState(owned, head, head);

      expect(escapedState.writableDigest).toBeUndefined();

      // 3. Symlinked .git degrades cleanly (omits writableDigest).
      await rm(childDotGit);
      await symlink(path.join(outsideRepo, ".git"), childDotGit);
      const symlinkState = await inspectOwnedGitState(owned, head, head);

      expect(symlinkState.writableDigest).toBeUndefined();

      // 4. Unborn nested Git repository inside allowed root degrades cleanly instead of throwing.
      await rm(childDotGit);
      const unbornGitDir = path.join(wtPath, ".unborn-git");

      await mkdir(unbornGitDir, { recursive: true });
      await git(unbornGitDir, "init", "--bare", "-q", "-b", "main");
      await git(unbornGitDir, "config", "core.bare", "false");
      await writeFile(childDotGit, `gitdir: ${unbornGitDir}\n`, "utf8");
      const unbornState = await inspectOwnedGitState(owned, head, head);

      expect(unbornState.writableDigest).toBeUndefined();

      // Restore the submodule pointer and remove the untracked bare repository.
      await writeFile(childDotGit, originalDotGit, "utf8");
      await rm(unbornGitDir, { recursive: true });
      const restored = await inspectOwnedGitState(owned, head, head);

      expect(restored.writableDigest).toBe(dirtyState.writableDigest);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
