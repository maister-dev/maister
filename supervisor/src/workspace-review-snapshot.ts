import type {
  WorkspaceGitReview,
  WorkspaceGitReviewFile,
} from "../../runtime/workspace-prepare";
import type { WorkspaceRow } from "./host-state";

import {
  isolatedGitPreviewObjects,
  type GitPreviewObjectEnvironment,
} from "../../runtime/git-preview-objects";
import { GIT_OBJECT_ID } from "../../runtime/wait-head";

import { SupervisorError } from "./types";
import { withPreparedGitIndex } from "./workspace-git-index";
import {
  executeWorkspaceGit,
  executeWorkspaceGitBytes,
} from "./workspace-source";

function invalidStats(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "The workspace review has inconsistent Git statistics",
    {
      details: { reason: "workspace_diff_range_invalid" },
    },
  );
}

function nulFields(bytes: Buffer): string[] {
  const fields = new TextDecoder("utf-8", { fatal: true })
    .decode(bytes)
    .split("\0");
  if (fields.pop() !== "") throw invalidStats();

  return fields;
}

function parseFileStats(
  names: Buffer,
  counts: Buffer,
): WorkspaceGitReviewFile[] {
  const entries = nulFields(names);
  const stats = nulFields(counts);
  const files: WorkspaceGitReviewFile[] = [];
  let statIndex = 0;
  for (let index = 0; index < entries.length;) {
    const status = entries[index++][0];
    if (
      status !== "A" &&
      status !== "C" &&
      status !== "D" &&
      status !== "M" &&
      status !== "R" &&
      status !== "T"
    )
      throw invalidStats();
    const isPair = status === "R" || status === "C";
    const oldPath = isPair ? entries[index++] : undefined;
    const path = entries[index++];
    const fields = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(
      stats[statIndex++] ?? "",
    );
    if (!fields || !path) throw invalidStats();
    const [, added, removed, statPath] = fields;
    if (isPair) {
      if (
        !oldPath ||
        statPath !== "" ||
        stats[statIndex++] !== oldPath ||
        stats[statIndex++] !== path
      )
        throw invalidStats();
    } else if (statPath !== path) throw invalidStats();
    const binary = added === "-";
    const additions = binary ? 0 : Number(added);
    const deletions = binary ? 0 : Number(removed);
    if (
      binary !== (removed === "-") ||
      !Number.isSafeInteger(additions) ||
      !Number.isSafeInteger(deletions)
    )
      throw invalidStats();
    files.push({
      path,
      ...(oldPath ? { oldPath } : {}),
      status,
      additions,
      deletions,
      binary,
    });
  }
  if (statIndex !== stats.length) throw invalidStats();

  return files;
}

type DiffOutput = (flags: readonly string[]) => Promise<Buffer>;

async function readFileStats(
  diff: DiffOutput,
): Promise<WorkspaceGitReviewFile[]> {
  const [names, counts] = await Promise.all([
    diff(["--name-status", "-z"]),
    diff(["--numstat", "-z"]),
  ]);
  return parseFileStats(names, counts);
}

/** Read each representation against the same tree, even if the checkout changes. */
async function withReviewTree<T>(
  git: readonly string[],
  base: string,
  indexFile: string,
  previewObjects: GitPreviewObjectEnvironment | undefined,
  read: (tree: string, diff: DiffOutput) => Promise<T>,
): Promise<T> {
  const options = { indexFile, previewObjects };
  await executeWorkspaceGitBytes([...git, "add", "-A", "--", "."], options);
  const tree = (await executeWorkspaceGitBytes([...git, "write-tree"], options))
    .toString("utf8")
    .trim();
  if (!GIT_OBJECT_ID.test(tree)) throw invalidStats();
  const diff: DiffOutput = (flags) =>
    executeWorkspaceGitBytes(
      [
        ...git,
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--find-renames",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        ...flags,
        base,
        tree,
        "--",
      ],
      { previewObjects },
    );
  return read(tree, diff);
}

async function snapshot(
  baseCommit: string,
  worktreeTree: string,
  diff: DiffOutput,
): Promise<WorkspaceGitReview> {
  const [patch, files] = await Promise.all([diff([]), readFileStats(diff)]);
  return {
    baseCommit,
    worktreeTree,
    patch: new TextDecoder("utf-8", { fatal: true }).decode(patch),
    files,
  };
}

export async function readWorkspaceReviewSnapshot(
  workspace: WorkspaceRow,
  git: readonly string[],
  baseCommit: string,
): Promise<WorkspaceGitReview> {
  return withPreparedGitIndex(workspace, git, (index) =>
    withReviewTree(git, baseCommit, index, undefined, (tree, diff) =>
      snapshot(baseCommit, tree, diff),
    ),
  );
}

/** Inline reads discard the temporary tree and blobs after collecting the requested representation. */
export async function inspectWorkspaceReview(
  workspace: WorkspaceRow,
  git: readonly string[],
  baseCommit: string,
  fingerprint?: "review",
): Promise<{ files: WorkspaceGitReviewFile[]; review?: WorkspaceGitReview }> {
  const repositoryObjects = await executeWorkspaceGit([
    ...git,
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "objects",
  ]);
  return withPreparedGitIndex(workspace, git, async (index) =>
    withReviewTree(
      git,
      baseCommit,
      index,
      await isolatedGitPreviewObjects(index, repositoryObjects),
      async (tree, diff) => {
        if (fingerprint) {
          const review = await snapshot(baseCommit, tree, diff);
          return { files: review.files, review };
        }
        return { files: await readFileStats(diff) };
      },
    ),
  );
}
