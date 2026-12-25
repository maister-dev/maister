import "server-only";

import type { DiffNameStatusArgs } from "./diff";

import { asError, errorText, gitErrorFields, log, runGit } from "./git-exec";
import {
  absolutePathSchema,
  branchNameSchema,
  gitCommitSchema,
  gitRefSchema,
  validate,
} from "./schemas";

import {
  DELIVERY_HISTORY_NUL_GIT_FORMAT,
  parseTimestampedDeliveryHistory,
  summarizeDeliveryHistory,
} from "@/lib/delivery-history-core";
import {
  DELIVERY_PATHSPEC,
  type DeliveryDiffStat,
} from "@/lib/delivery-pathspec";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  composeCommitMessage,
  parseMaisterTrailers,
} from "@/lib/worktree-provenance-core";

export type FirstParentDeliveryHistoryArgs = {
  projectRepoPath: string;
  headRef: string;
  baseRef?: string;
  since?: Date;
};

export async function firstParentDeliveryHistory(
  args: FirstParentDeliveryHistoryArgs,
): Promise<ReturnType<typeof parseTimestampedDeliveryHistory>> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const head = validate(gitRefSchema, args.headRef, "headRef");
  const base =
    args.baseRef === undefined
      ? undefined
      : validate(gitRefSchema, args.baseRef, "baseRef");

  if (args.since !== undefined && Number.isNaN(args.since.getTime())) {
    throw new MaisterError("CONFIG", "delivery-history since must be a date");
  }

  const range = base === undefined ? head : `${base}..${head}`;
  const sinceArgs =
    args.since === undefined ? [] : [`--since=${args.since.toISOString()}`];

  try {
    const { stdout } = await runGit(repo, [
      "log",
      "--first-parent",
      "--diff-merges=first-parent",
      `--format=${DELIVERY_HISTORY_NUL_GIT_FORMAT}`,
      "--numstat",
      "-z",
      "--find-renames",
      "--no-color",
      ...sinceArgs,
      "--end-of-options",
      range,
      "--",
      ...DELIVERY_PATHSPEC,
    ]);

    return parseTimestampedDeliveryHistory(stdout);
  } catch (error) {
    if (error instanceof MaisterError) throw error;

    if (error instanceof RangeError) {
      throw new MaisterError("CONFIG", error.message, { cause: error });
    }

    throw new MaisterError(
      "CONFLICT",
      `git log --numstat ${range} failed: ${
        errorText(error) || asError(error).message
      }`,
      { cause: asError(error) },
    );
  }
}

export async function deliveryHistoryStats(
  args: DiffNameStatusArgs,
): Promise<DeliveryDiffStat> {
  const history = await firstParentDeliveryHistory({
    projectRepoPath: args.worktreePath,
    baseRef: args.baseRef,
    headRef: args.branch,
  });

  return summarizeDeliveryHistory(history);
}

export async function deliveryCommitStats(args: {
  projectRepoPath: string;
  commit: string;
}): Promise<DeliveryDiffStat> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const commit = validate(gitCommitSchema, args.commit, "commit");

  try {
    const { stdout } = await runGit(repo, [
      "rev-list",
      "--parents",
      "-n",
      "1",
      "--end-of-options",
      commit,
    ]);
    const [, firstParent] = stdout.trim().split(" ");

    if (!firstParent) {
      throw new MaisterError(
        "PRECONDITION",
        `delivery commit has no first parent: ${commit}`,
      );
    }

    return summarizeDeliveryHistory(
      await firstParentDeliveryHistory({
        projectRepoPath: repo,
        baseRef: validate(gitCommitSchema, firstParent, "firstParent"),
        headRef: commit,
      }),
    );
  } catch (error) {
    if (error instanceof MaisterError) throw error;

    throw new MaisterError(
      "CONFLICT",
      `could not read delivery commit ${commit}: ${
        errorText(error) || asError(error).message
      }`,
      { cause: asError(error) },
    );
  }
}

export async function findEvidenceBoundMerge(args: {
  projectRepoPath: string;
  targetBranch: string;
  runId: string;
  attemptId: string;
  base: string;
  head: string;
}): Promise<string | null> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const target = validate(branchNameSchema, args.targetBranch, "targetBranch");
  const base = validate(gitCommitSchema, args.base, "baseCommit");
  const head = validate(gitCommitSchema, args.head, "sourceCommit");

  try {
    const { stdout } = await runGit(repo, [
      "log",
      "--first-parent",
      "--merges",
      "--fixed-strings",
      "--no-color",
      `--grep=Maister-Promotion-Attempt: ${args.attemptId}`,
      "--format=%H%x00%P%x00%B%x00",
      "--end-of-options",
      `refs/heads/${target}`,
    ]);
    const parts = stdout.split("\0");
    const matches: string[] = [];

    for (let index = 0; index + 2 < parts.length; index += 3) {
      const trailers = parseMaisterTrailers(parts[index + 2]);

      if (
        parts[index + 1] === `${base} ${head}` &&
        trailers.runId === args.runId &&
        trailers.promotionAttempt === args.attemptId
      )
        matches.push(
          validate(gitCommitSchema, parts[index].trim(), "mergeCommit"),
        );
    }

    if (matches.length <= 1) return matches[0] ?? null;
    throw new MaisterError(
      "CONFLICT",
      "Multiple evidence-bound delivery commits match the retained attempt",
    );
  } catch (error: unknown) {
    if (isMaisterError(error)) throw error;
    throw new MaisterError(
      "CONFLICT",
      "The evidence-bound merge could not be verified",
      { cause: asError(error) },
    );
  }
}

export async function findTargetMergeByRunId(args: {
  projectRepoPath: string;
  targetBranch: string;
  runId: string;
}): Promise<string | null> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const targetBranch = validate(
    branchNameSchema,
    args.targetBranch,
    "targetBranch",
  );

  composeCommitMessage("validate", { runId: args.runId });

  try {
    const { stdout } = await runGit(repo, [
      "log",
      "--first-parent",
      "--merges",
      "--format=%H%x00%B%x00",
      "--no-color",
      "--end-of-options",
      targetBranch,
    ]);
    const fields = stdout.split("\0");
    const matches: string[] = [];

    for (let index = 0; index + 1 < fields.length; index += 2) {
      const rawSha = fields[index]?.trim();
      const message = fields[index + 1] ?? "";

      if (!rawSha) continue;

      const sha = validate(gitCommitSchema, rawSha, "mergeCommit");
      const trailers = parseMaisterTrailers(message);

      if (trailers.runId === args.runId) matches.push(sha);
    }

    if (matches.length > 1) {
      throw new MaisterError(
        "CONFLICT",
        `multiple target merge commits carry Maister-Run-Id ${args.runId}`,
      );
    }

    return matches[0] ?? null;
  } catch (error) {
    if (error instanceof MaisterError) throw error;
    if (error instanceof RangeError) {
      throw new MaisterError("CONFIG", error.message, { cause: error });
    }

    throw new MaisterError(
      "CONFLICT",
      `could not inspect target merge provenance: ${
        errorText(error) || asError(error).message
      }`,
      { cause: asError(error) },
    );
  }
}

/** Validate an exact inverse of the first-parent delivery, reachable from the witnessed target. */
export async function verifyDeliveredCommitReversal(input: {
  projectRepoPath: string;
  deliveredCommit: string;
  revertCommit: string;
  targetHead: string;
}): Promise<boolean> {
  const repo = validate(
    absolutePathSchema,
    input.projectRepoPath,
    "projectRepoPath",
  );
  const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

  if (
    ![input.deliveredCommit, input.revertCommit, input.targetHead].every(
      (value) => sha.test(value),
    ) ||
    input.deliveredCommit === input.revertCommit
  )
    return false;
  const readChanges = async (commit: string, reverse: boolean) => {
    const endpoints = reverse
      ? [commit, `${commit}^1`]
      : [`${commit}^1`, commit];
    const { stdout } = await runGit(repo, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--raw",
      "--no-abbrev",
      "-z",
      ...endpoints,
      "--",
    ]);
    const fields = stdout.split("\0");
    const entries: Array<[string, string]> = [];

    for (let index = 0; index < fields.length - 1; index += 2) {
      const metadata = fields[index];
      const pathname = fields[index + 1];

      if (
        !pathname ||
        pathname.includes("\uFFFD") ||
        !/^:\d{6} \d{6} [0-9a-f]+ [0-9a-f]+ [ADMT]$/.test(metadata)
      )
        return [];
      entries.push([pathname, metadata]);
    }

    return entries;
  };

  try {
    await runGit(repo, [
      "merge-base",
      "--is-ancestor",
      input.deliveredCommit,
      input.revertCommit,
    ]);
    await runGit(repo, [
      "merge-base",
      "--is-ancestor",
      input.revertCommit,
      input.targetHead,
    ]);
    const [delivered, reversed] = await Promise.all([
      readChanges(input.deliveredCommit, false),
      readChanges(input.revertCommit, true),
    ]);

    return (
      delivered.length > 0 &&
      JSON.stringify(delivered) === JSON.stringify(reversed)
    );
  } catch (error: unknown) {
    log.warn(
      {
        code: gitErrorFields(error)?.code,
        deliveredCommit: input.deliveredCommit,
        revertCommit: input.revertCommit,
      },
      "could not verify delivered commit reversal",
    );

    return false;
  }
}
