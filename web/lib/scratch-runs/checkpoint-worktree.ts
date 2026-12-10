import "server-only";

import { GIT_OBJECT_ID } from "../../../runtime/wait-head";

import { MaisterError } from "@/lib/errors";
import { git, gitResult } from "@/lib/project-config-persistence/git";

/** Resolve the recorded workspace HEAD without putting the snapshot commit on a branch. */
export async function resolveScratchCheckpointParent(
  repoPath: string,
  checkpointCommit: string,
): Promise<string> {
  if (!GIT_OBJECT_ID.test(checkpointCommit))
    throw new MaisterError("CHECKPOINT", "Invalid Scratch checkpoint commit");
  const parents = await gitResult(repoPath, [
    "--no-replace-objects",
    "show",
    "-s",
    "--format=%P",
    checkpointCommit,
    "--",
  ]);
  const parent = parents.stdout.trim();

  if (parents.code !== 0 || !GIT_OBJECT_ID.test(parent))
    throw new MaisterError(
      "PRECONDITION",
      "Scratch checkpoint is unavailable",
      {
        details: { reason: "scratch_checkpoint_unavailable" },
      },
    );

  return parent;
}

/** Overlay a snapshot onto its new checkout, leaving captured edits available for review. */
export async function applyScratchCheckpointTree(
  worktreePath: string,
  checkpointCommit: string,
): Promise<void> {
  const parent = await resolveScratchCheckpointParent(
    worktreePath,
    checkpointCommit,
  );
  const head = (
    await git(worktreePath, ["rev-parse", "--verify", "HEAD"])
  ).trim();

  if (head !== parent)
    throw new MaisterError(
      "CHECKPOINT",
      "Scratch branch has a different base commit",
    );

  await git(worktreePath, [
    "--no-replace-objects",
    "read-tree",
    "-m",
    "-u",
    parent,
    checkpointCommit,
  ]);
  // Restore only the index. New files become untracked and HEAD remains at the source tip.
  await git(worktreePath, ["--no-replace-objects", "read-tree", parent]);
}
