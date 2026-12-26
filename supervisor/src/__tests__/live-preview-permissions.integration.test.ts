import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { grantLinuxPreviewReadAccess } from "../prepare-owned-workspace";

it("truncates the real preview traversal at depth 128 and leaves the next file private", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-lp-depth-"));

  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, "worktree");
  const deep = join(worktree, "d/".repeat(129));
  const file = join(deep, "private.html");

  await mkdir(deep, { recursive: true, mode: 0o700 });
  await writeFile(file, "deep", { mode: 0o600 });

  // Each step reopens and verifies the actual ancestor chain from the root.
  const visits: number[] = [];
  const result = await grantLinuxPreviewReadAccess(worktree, {
    force: true,
    onBeforeDirectoryStep(path) {
      visits.push(path.split("/").length);
    },
  });

  expect(visits).toEqual(Array.from({ length: 128 }, (_, i) => i + 1));
  expect(result).toEqual({ granted: true, truncated: true });
  expect((await stat(file)).mode & 0o777).toBe(0o600);
});
