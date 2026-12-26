import "server-only";

import type { MaisterProvenance } from "@/lib/worktree-provenance";

import {
  abortMerge,
  abortRebase,
  asError,
  currentBranch,
  errorText,
  log,
  promotionHasUnmergedFiles,
  runGit,
  withRepoPromotionLock,
} from "./git-exec";
import { absolutePathSchema, branchNameSchema, validate } from "./schemas";

import { isMaisterError, MaisterError } from "@/lib/errors";
import { composeCommitMessage } from "@/lib/worktree-provenance-core";

export type PromoteLocalMergeArgs = {
  projectRepoPath: string;
  sourceBranch: string;
  targetBranch: string;
  provenance?: MaisterProvenance;
  expected?: { head: string; base: string; runId: string; attemptId: string };
};

export type PromoteRebaseMergeArgs = PromoteLocalMergeArgs & {
  worktreePath: string;
};

async function withTargetBranchCheckout(
  repo: string,
  targetBranch: string,
  operationName: "promoteLocalMerge" | "promoteRebaseMerge",
  logContext: Record<string, unknown>,
  fn: () => Promise<string>,
): Promise<string> {
  return withRepoPromotionLock(repo, async () => {
    const previousBranch = await currentBranch(repo);

    log.info(logContext, `${operationName} acquired repo promotion lock`);

    try {
      return await fn();
    } finally {
      if (previousBranch && previousBranch !== targetBranch) {
        try {
          await runGit(repo, ["switch", "--", previousBranch]);
        } catch (err) {
          log.warn(
            {
              projectRepoPath: repo,
              previousBranch,
              err: asError(err).message,
            },
            `failed to restore previous branch after ${operationName}`,
          );
        }
      }
    }
  });
}

export async function promoteLocalMerge(
  args: PromoteLocalMergeArgs,
): Promise<string> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const sourceBranch = validate(branchNameSchema, args.sourceBranch, "source");
  const targetBranch = validate(branchNameSchema, args.targetBranch, "target");

  return withTargetBranchCheckout(
    repo,
    targetBranch,
    "promoteLocalMerge",
    { projectRepoPath: repo, sourceBranch, targetBranch },
    async () => {
      try {
        await runGit(repo, ["switch", "--", targetBranch]);
        let source = sourceBranch;

        if (args.expected) {
          const [base, head] = await Promise.all([
            runGit(repo, [
              "rev-parse",
              "--verify",
              "--end-of-options",
              "HEAD^{commit}",
            ]),
            runGit(repo, [
              "rev-parse",
              "--verify",
              "--end-of-options",
              `refs/heads/${sourceBranch}^{commit}`,
            ]),
          ]).then((anchors) => anchors.map(({ stdout }) => stdout.trim()));

          if (base !== args.expected.base || head !== args.expected.head)
            throw new MaisterError(
              "PRECONDITION",
              "The evidence-bound promotion refs changed",
              {
                details: { reason: "target_drift" },
              },
            );
          source = head;
        }
        const provenance = args.expected
          ? {
              ...(args.provenance ?? { runId: args.expected.runId }),
              promotionAttempt: args.expected.attemptId,
            }
          : args.provenance;
        const mergeArgs = provenance
          ? [
              "merge",
              "--no-ff",
              "-m",
              composeCommitMessage(
                `Merge branch '${sourceBranch}' into ${targetBranch}`,
                provenance,
              ),
              "--",
              source,
            ]
          : ["merge", "--no-ff", "--no-edit", "--", source];

        await runGit(repo, mergeArgs);

        const { stdout } = await runGit(repo, ["rev-parse", "HEAD"]);

        return stdout.trim();
      } catch (err) {
        if (isMaisterError(err) && err.code === "PRECONDITION") throw err;
        const conflicted = await promotionHasUnmergedFiles(repo).finally(() =>
          abortMerge(repo),
        );

        throw new MaisterError(
          "CONFLICT",
          `git merge failed: ${errorText(err) || asError(err).message}`,
          {
            cause: asError(err),
            ...(conflicted ? { details: { reason: "merge_conflict" } } : {}),
          },
        );
      }
    },
  );
}

export async function promoteRebaseMerge(
  args: PromoteRebaseMergeArgs,
): Promise<string> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const sourceBranch = validate(branchNameSchema, args.sourceBranch, "source");
  const targetBranch = validate(branchNameSchema, args.targetBranch, "target");
  const worktreePath = validate(
    absolutePathSchema,
    args.worktreePath,
    "worktreePath",
  );

  return withTargetBranchCheckout(
    repo,
    targetBranch,
    "promoteRebaseMerge",
    { projectRepoPath: repo, sourceBranch, targetBranch, worktreePath },
    async () => {
      try {
        await runGit(worktreePath, ["rebase", "--", targetBranch]);
        await runGit(repo, ["switch", "--", targetBranch]);
        await runGit(repo, ["merge", "--ff-only", "--", sourceBranch]);

        const { stdout } = await runGit(repo, ["rev-parse", "HEAD"]);

        return stdout.trim();
      } catch (err) {
        const conflicted = await promotionHasUnmergedFiles(
          worktreePath,
        ).finally(() => abortRebase(worktreePath));

        throw new MaisterError(
          "CONFLICT",
          `git rebase/merge failed: ${errorText(err) || asError(err).message}`,
          {
            cause: asError(err),
            ...(conflicted ? { details: { reason: "rebase_conflict" } } : {}),
          },
        );
      }
    },
  );
}
