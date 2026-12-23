import "server-only";

import {
  asError,
  commitIdentityArgs,
  errorText,
  EXEC_MAX_BUFFER,
  GIT_TIMEOUT_MS,
  log,
  runGit,
  withTempIndexCopy,
} from "./git-exec";
import {
  absolutePathSchema,
  commitMessageSchema,
  gitCommitSchema,
  repoRelPathSchema,
  RESCUE_REF_ROOT,
  runIdSchema,
  validate,
} from "./schemas";

import { MaisterError } from "@/lib/errors";
import { containmentAssert } from "@/lib/flows/graph/workspace-checkpoint";
import { executeRepositoryGit } from "@/lib/project-config-persistence/git-process";

export type WorktreeStatusArgs = {
  worktreePath: string;
};

// Read-only `git status --porcelain=v1 --untracked-files=all`. Returns the raw
// porcelain output; empty string means a clean worktree (no staged, unstaged,
// or untracked changes). Mirrors logRange/diffRange validation + CONFLICT-on-
// git-failure convention. Used by the takeover return route to refuse a return
// whose uncommitted tracked edits / untracked files would otherwise be silently
// dropped from the commit-ref-only `base..branch` log/diff.
export async function statusPorcelain(
  args: WorktreeStatusArgs,
): Promise<string> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");

  log.debug({ worktreePath: wt }, "statusPorcelain");

  try {
    const { stdout } = await runGit(wt, [
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--end-of-options",
    ]);

    return stdout;
  } catch (err) {
    throw new MaisterError("CONFLICT", `git status failed: ${errorText(err)}`, {
      cause: asError(err),
    });
  }
}

export type SnapshotDirtyWorktreeArgs = {
  worktreePath: string;
  commitMessage: string;
};

export async function snapshotDirtyWorktree(
  args: SnapshotDirtyWorktreeArgs,
): Promise<boolean> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const commitMessage = validate(
    commitMessageSchema,
    args.commitMessage,
    "commitMessage",
  );
  const porcelain = await statusPorcelain({ worktreePath: wt });

  if (porcelain.trim() === "") {
    return false;
  }

  await runGit(wt, ["add", "-A"]);

  const identityArgs = await commitIdentityArgs(wt);

  await runGit(wt, [
    ...identityArgs,
    "commit",
    "--no-verify",
    "-m",
    commitMessage,
  ]);

  return true;
}

export type SquashRunBranchArgs = {
  worktreePath: string;
  baseCommit: string;
  message: string;
};

export type SquashRunBranchResult = {
  squashed: boolean;
  collapsed: number;
  reason?: "no-commits" | "tree-drift" | "git-error";
};

// C2 (execution-policy commits=squash_rework / squash_on_promote): collapse the
// run branch's commits (base..HEAD) into ONE commit pre-promote — a deterministic
// engine op, NOT an agent node. `git reset --soft <base>` keeps the index/worktree
// intact, so the single re-commit records the SAME tree. The ★ tree-preserving
// guard verifies HEAD^{tree} is byte-identical before/after; ANY drift (or any git
// failure) reverts to the original HEAD and reports not-squashed so the caller
// falls back to keep_all — a botched history NEVER promotes. <=1 commit is a no-op.
export async function squashRunBranch(
  args: SquashRunBranchArgs,
): Promise<SquashRunBranchResult> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const message = validate(commitMessageSchema, args.message, "squash message");
  const base = validate(gitCommitSchema, args.baseCommit, "baseCommit");

  // Best-effort by contract: ANY git failure returns not-squashed so the caller
  // promotes the original history (keep_all) — squash never fails a promote.
  let oldHead: string | null = null;

  try {
    oldHead = (await runGit(wt, ["rev-parse", "HEAD"])).stdout.trim();
    const oldTree = (
      await runGit(wt, ["rev-parse", "HEAD^{tree}"])
    ).stdout.trim();

    const collapsed = Number.parseInt(
      (
        await runGit(wt, ["rev-list", "--count", `${base}..HEAD`])
      ).stdout.trim(),
      10,
    );

    if (!Number.isFinite(collapsed) || collapsed <= 1) {
      return { squashed: false, collapsed: 0, reason: "no-commits" };
    }

    await runGit(wt, ["reset", "--soft", base]);

    const identityArgs = await commitIdentityArgs(wt);

    await runGit(wt, [...identityArgs, "commit", "--no-verify", "-m", message]);

    const newTree = (
      await runGit(wt, ["rev-parse", "HEAD^{tree}"])
    ).stdout.trim();

    if (newTree !== oldTree) {
      await runGit(wt, ["reset", "--hard", oldHead]);
      log.error(
        { worktreePath: wt, oldTree, newTree },
        "[squash] tree drift after rewrite — reverted to original HEAD (keep_all)",
      );

      return { squashed: false, collapsed: 0, reason: "tree-drift" };
    }

    log.info(
      { worktreePath: wt, collapsed },
      "[squash] run branch collapsed to one commit (tree preserved)",
    );

    return { squashed: true, collapsed };
  } catch (err) {
    if (oldHead) {
      await runGit(wt, ["reset", "--hard", oldHead]).catch(() => undefined);
    }
    log.error(
      { worktreePath: wt, err: asError(err).message },
      "[squash] rewrite failed — reverted to original HEAD (keep_all)",
    );

    return { squashed: false, collapsed: 0, reason: "git-error" };
  }
}

// M30 (ADR-082, dirty-resolution "Discard"): drop ALL uncommitted work in the
// worktree — staged + unstaged restored to HEAD, untracked source removed.
// `git clean -fd`, never `-fdx` (ADR-079 §3: ignored build caches and an
// ignored .maister/ survive). Hard containment guard: refuses when the
// runtime artifacts root resolves inside the worktree, since a non-ignored
// artifacts path could otherwise be reached by the clean. v1 all-or-nothing.
// Callers re-run bundle materialization afterwards (ADR-079 §4).
export async function discardWorktree(worktreePath: string): Promise<void> {
  const wt = validate(absolutePathSchema, worktreePath, "worktreePath");

  // Shared DD10 guard (ADR-079 §5): refuse when the runtime artifacts root
  // resolves inside the worktree, so `git clean -fd` can never reach it.
  try {
    containmentAssert(wt);
  } catch (err) {
    log.error(
      { worktreePath: wt },
      "[dirty] discard refused — runtime artifacts root resolves inside the worktree",
    );

    throw err;
  }

  await runGit(wt, ["restore", "--staged", "--worktree", "."]);
  await runGit(wt, ["clean", "-fd"]);

  log.info({ worktreePath: wt }, "[dirty] worktree discarded to HEAD");
}

export type RescueRef = { ref: string; sha: string; createdAt: string };

// The copyable restore line for a rescue ref. It keeps its `-C <worktree>`: a
// path-free restore pasted into the parent checkout would overwrite the
// parent's files (ADR-181 C20).
export function rescueRestoreCommand(
  worktreePath: string,
  ref: string,
): string {
  return `git -C ${worktreePath} restore --source=${ref} -- .`;
}

function rescueIndex(ref: string): number {
  const n = Number(ref.slice(ref.lastIndexOf("/") + 1));

  return Number.isInteger(n) && n > 0 ? n : 0;
}

export async function listRescueRefs(args: {
  projectRepoPath: string;
  runId: string;
}): Promise<RescueRef[]> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const runId = validate(runIdSchema, args.runId, "runId");
  const { stdout } = await runGit(repo, [
    "for-each-ref",
    "--format=%(refname)%00%(objectname)%00%(creatordate:iso-strict)",
    `${RESCUE_REF_ROOT}/${runId}/`,
  ]);

  return stdout
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [ref, sha, createdAt] = line.split("\0");

      return { ref, sha, createdAt };
    })
    .filter((r) => rescueIndex(r.ref) > 0)
    .sort((a, b) => rescueIndex(a.ref) - rescueIndex(b.ref));
}

// ADR-181 D8 step 3 — the point of no return is AFTER this: every staged,
// unstaged and untracked (non-ignored) change becomes a commit on top of HEAD,
// written through a COPY of the index, so the operator's real index is exactly
// as it was if the reset below never runs. `<n>` is max+1 and the ref is
// created only if absent: a retry after a crash writes `#n+1`, never over a
// rescue that already holds the only copy of the work.
//
// The index as the operator left it is kept too, as the rescue's second parent
// (stash-style), whenever it holds something the rescued tree does not: a file
// staged at one version and edited to another, a staged file since deleted.
// Written before `add -A` rewrites the copy. An unmerged index has no tree to
// write, and its stages are the commits being merged.
export async function writeRescueRef(args: {
  worktreePath: string;
  runId: string;
}): Promise<{ ref: string; sha: string }> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const runId = validate(runIdSchema, args.runId, "runId");
  const head = validate(
    gitCommitSchema,
    (
      await runGit(wt, ["rev-parse", "--verify", "HEAD^{commit}"])
    ).stdout.trim(),
    "commit",
  );
  const existing = await listRescueRefs({ projectRepoPath: wt, runId });
  const n =
    existing.reduce((max, r) => Math.max(max, rescueIndex(r.ref)), 0) + 1;
  const ref = `${RESCUE_REF_ROOT}/${runId}/${n}`;
  const identityArgs = await commitIdentityArgs(wt);
  const headTree = (
    await runGit(wt, ["rev-parse", "--verify", `${head}^{tree}`])
  ).stdout.trim();
  const { sha, indexCommit } = await withTempIndexCopy(wt, async (indexEnv) => {
    const env = { ...indexEnv, LC_ALL: "C" };
    const opts = {
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: EXEC_MAX_BUFFER,
      env,
    };
    const commitTree = async (
      tree: string,
      parents: string[],
      message: string,
    ): Promise<string> => {
      const { stdout } = await executeRepositoryGit(
        wt,
        [
          ...identityArgs,
          "commit-tree",
          tree,
          ...parents.flatMap((parent) => ["-p", parent]),
          "-m",
          message,
        ],
        opts,
      );

      return validate(gitCommitSchema, stdout.trim(), "commit");
    };

    const indexTree = await executeRepositoryGit(wt, ["write-tree"], opts).then(
      ({ stdout }) => stdout.trim(),
      () => null,
    );

    await executeRepositoryGit(wt, ["add", "-A"], opts);
    const workTree = (
      await executeRepositoryGit(wt, ["write-tree"], opts)
    ).stdout.trim();
    const index =
      indexTree !== null && indexTree !== headTree && indexTree !== workTree
        ? await commitTree(
            indexTree,
            [head],
            `maister: rescue ${runId} #${n} (index)`,
          )
        : null;

    return {
      indexCommit: index,
      sha: await commitTree(
        workTree,
        index === null ? [head] : [head, index],
        index === null
          ? `maister: rescue ${runId} #${n}`
          : `maister: rescue ${runId} #${n} (the index is its second parent)`,
      ),
    };
  });

  await runGit(wt, ["update-ref", "-m", "maister: rescue", ref, sha, ""]);
  log.info(
    { worktreePath: wt, runId, ref, sha, head, indexCommit },
    "rescue ref written",
  );

  return { ref, sha };
}

// ADR-181 D8 step 4: the destructive half of discard-changes, run only after
// `writeRescueRef` returned. `reset --hard` (not `restore`) because a parked
// tree can hold an unmerged index; `clean -fd` without `-x`: ignored files are
// not the operator's work. Same containment guard as `discardWorktree`.
export async function discardWorktreeChanges(
  worktreePath: string,
): Promise<void> {
  const wt = validate(absolutePathSchema, worktreePath, "worktreePath");

  containmentAssert(wt);
  await runGit(wt, ["reset", "--hard", "--quiet", "HEAD"]);
  await runGit(wt, ["clean", "-fd", "--quiet"]);

  log.info({ worktreePath: wt }, "worktree changes discarded to HEAD");
}

export type CommitFileArgs = {
  repo: string;
  file: string;
  message: string;
};

export type CommitFileResult = {
  usedDefaultAuthor: boolean;
};

// ADR-093 (persist-config): stage one repo-relative file and commit it. When the
// host git author is UNSET, supply a default identity PER-FIELD via `-c` (a
// configured host name/email is never overridden — only the missing one is
// defaulted) and report `usedDefaultAuthor` so the UI can nudge the operator.
// Works on an unborn HEAD (the first commit of a fresh `git init` repo). NOT a
// network op — push is the caller's opt-in step.
export async function commitFile(
  args: CommitFileArgs,
): Promise<CommitFileResult> {
  const repo = validate(absolutePathSchema, args.repo, "repo");
  const file = validate(repoRelPathSchema, args.file, "file");
  const message = validate(commitMessageSchema, args.message, "commitMessage");

  log.info({ repo, file }, "commitFile");

  try {
    await runGit(repo, ["add", "--", file]);

    const identityArgs = await commitIdentityArgs(repo);
    const usedDefaultAuthor = identityArgs.length > 0;

    const { stdout, stderr } = await runGit(repo, [
      ...identityArgs,
      "commit",
      "-m",
      message,
    ]);

    log.info({ repo, file, usedDefaultAuthor }, "commitFile done");
    log.debug({ stdout, stderr }, "commitFile git output");

    return { usedDefaultAuthor };
  } catch (err) {
    throw new MaisterError(
      "PRECONDITION",
      `git commit failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}
