import "server-only";

import { realpath as fsRealpath, utimes as fsUtimes } from "node:fs/promises";

import {
  disableGitPreviewFilters,
  isolatedGitPreviewObjects,
} from "../../../runtime/git-preview-objects";
import {
  boundedGitPreviewOutput,
  readGitChangePreview,
  readWitnessedGitSide,
  type WorkspaceChangePreview,
  type WorkspaceChangeSelection,
  type WorkspaceChangeSource,
  type WorkspacePreviewReason,
} from "../../../runtime/workspace-change-preview";

import { cLocaleGitEnv, gitErrorFields, withTempIndexCopy } from "./git-exec";
import { absolutePathSchema, branchNameSchema, validate } from "./schemas";

import { isMaisterError, MaisterError } from "@/lib/errors";
import { executeRepositoryGitBytes } from "@/lib/project-config-persistence/git-process";

async function verifyPreviewWorktreePath(
  worktreePath: string,
): Promise<boolean> {
  return (await fsRealpath(worktreePath)) === worktreePath;
}

/** Capture a read-only, immutable Git object view without staging in the operator's index. */
type LocalWorktreeSnapshot = {
  workspaceId: string;
  worktreePath: string;
  parentRepoPath: string;
  base: string;
  signal: AbortSignal;
};

type LocalWorkspacePreview = {
  wt: string;
  execute: (
    repo: string,
    args: readonly string[],
    max: number,
    env?: NodeJS.ProcessEnv,
    config?: readonly string[],
  ) => Promise<Buffer>;
  output: (repo: string, args: readonly string[]) => Promise<string>;
  fail: WorkspaceChangeSource["fail"];
};

async function withLocalWorkspacePreview<T>(
  input: LocalWorktreeSnapshot,
  read: (owner: LocalWorkspacePreview) => Promise<T>,
): Promise<T> {
  const wt = validate(absolutePathSchema, input.worktreePath, "worktreePath");
  const parent = validate(
    absolutePathSchema,
    input.parentRepoPath,
    "parentRepoPath",
  );
  const fail = (reason: WorkspacePreviewReason): never => {
    throw new MaisterError(
      reason === "invalid_request" ? "CONFIG" : "PRECONDITION",
      "The selected workspace preview is unavailable",
      { details: { reason } },
    );
  };
  const timer = AbortSignal.any([input.signal, AbortSignal.timeout(10_000)]);
  const execute = async (
    repo: string,
    args: readonly string[],
    max: number,
    env = cLocaleGitEnv(),
    config: readonly string[] = [],
  ) => {
    timer.throwIfAborted();

    return (
      await executeRepositoryGitBytes(
        repo,
        [
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.splitIndex=false",
          "--no-optional-locks",
          "--no-replace-objects",
          ...config,
          ...args,
        ],
        { timeout: 4000, maxBuffer: max, env },
      )
    ).stdout;
  };
  const output = async (repo: string, args: readonly string[]) =>
    (await execute(repo, args, 8192)).toString("utf8").trim();

  try {
    if (
      !(await verifyPreviewWorktreePath(wt)) ||
      (await output(wt, ["rev-parse", "--show-toplevel"])) !== wt
    )
      return fail("stale_source");
    const common = ["rev-parse", "--path-format=absolute", "--git-common-dir"];

    if ((await output(wt, common)) !== (await output(parent, common)))
      return fail("stale_source");
    const result = await read({ wt, execute, output, fail });

    if (!(await verifyPreviewWorktreePath(wt))) return fail("stale_source");

    return result;
  } catch (error) {
    if (isMaisterError(error)) throw error;
    if (gitErrorFields(error)?.code === "ENOENT")
      return fail("workspace_released");

    return fail("stale_source");
  }
}

async function readLocalWorktreeSnapshot<T>(
  input: LocalWorktreeSnapshot,
  includeIndex: boolean,
  read: (source: WorkspaceChangeSource) => Promise<T>,
): Promise<T> {
  return withLocalWorkspacePreview(
    input,
    async ({ wt, execute, output, fail }) => {
      const head = await output(wt, ["rev-parse", "--verify", "HEAD"]);
      const repositoryObjects = await output(wt, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "objects",
      ]);
      const disabledFilters = disableGitPreviewFilters(
        await execute(wt, ["config", "--null", "--list", "--name-only"], 65536),
      );
      const result = await withTempIndexCopy(wt, async (env) => {
        const index = env.GIT_INDEX_FILE;

        if (!index) return fail("stale_source");
        const previewEnv = {
          ...env,
          ...(await isolatedGitPreviewObjects(index, repositoryObjects)),
        };
        const writeTree = async (): Promise<string> =>
          (await execute(wt, ["write-tree"], 8192, previewEnv))
            .toString("utf8")
            .trim();

        await fsUtimes(index, 1, 1);
        const indexTree = includeIndex ? await writeTree() : undefined;

        await execute(
          wt,
          ["add", "-A", "--", "."],
          8192,
          previewEnv,
          disabledFilters,
        );
        const tree = await writeTree();

        return read({
          workspaceId: input.workspaceId,
          identity: [head],
          base: input.base,
          tree,
          indexTree,
          fail,
          git: (args, max) =>
            boundedGitPreviewOutput(
              () => execute(wt, args, max + 1, previewEnv),
              max,
            ),
        });
      });

      if ((await output(wt, ["rev-parse", "--verify", "HEAD"])) !== head)
        return fail("stale_source");

      return result;
    },
  );
}

export async function readLocalWorktreeChangePreview(
  input: LocalWorktreeSnapshot & {
    selection: WorkspaceChangeSelection;
  },
): Promise<WorkspaceChangePreview> {
  return readLocalWorktreeSnapshot(
    input,
    input.selection.includeIndexWitness === true,
    (source) => readGitChangePreview(source, input.selection),
  );
}

export async function readLocalWorktreeMedia(
  input: LocalWorktreeSnapshot & {
    selection: Parameters<typeof readWitnessedGitSide>[1];
  },
): Promise<Buffer> {
  return readLocalWorktreeSnapshot(
    input,
    input.selection.side === "index",
    (source) => readWitnessedGitSide(source, input.selection),
  );
}

/** Read the committed side of a legacy Flow's Run diff, independent of its live checkout. */
export async function readLocalCommittedWorkspace<T>(
  input: LocalWorktreeSnapshot & { branch: string },
  read: (source: WorkspaceChangeSource) => Promise<T>,
): Promise<T> {
  const branch = validate(branchNameSchema, input.branch, "branch");

  return withLocalWorkspacePreview(
    input,
    async ({ wt, execute, output, fail }) => {
      const rev = [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `refs/heads/${branch}^{commit}`,
      ];
      const commit = await output(wt, rev);
      const result = await read({
        workspaceId: input.workspaceId,
        identity: [branch, commit],
        base: input.base,
        tree: commit,
        fail,
        git: (args, max) =>
          boundedGitPreviewOutput(() => execute(wt, args, max + 1), max),
      });

      if ((await output(wt, rev)) !== commit) return fail("stale_source");

      return result;
    },
  );
}
