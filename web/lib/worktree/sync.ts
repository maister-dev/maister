import "server-only";

import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import { localBranchHead } from "./branches";
import {
  abortMerge,
  abortRebase,
  asError,
  cLocaleGitEnv,
  currentBranch,
  errorText,
  EXEC_MAX_BUFFER,
  GIT_TIMEOUT_MS,
  gitErrorFields,
  isAncestor,
  log,
  pathExists,
  resolveGitDir,
  revListLeftRightCounts,
  runGit,
  unmergedFiles,
  withRepoPromotionLock,
} from "./git-exec";
import { GitPushRejectedError, pushBranch } from "./remotes";
import {
  absolutePathSchema,
  branchNameSchema,
  gitCommitSchema,
  gitRefSchema,
  validate,
} from "./schemas";

import { MaisterError } from "@/lib/errors";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Branch sync (ADR-141): rebase / merge / fast-forward helpers over the same
// git-exec seam. Sync ops act on a run's worktree and its local branch; a
// conflict is reported structurally and LEFT in place for the caller to resolve
// or abort — never silently aborted mid-flight.
// ---------------------------------------------------------------------------

export type SyncApplyResult =
  { ok: true } | { ok: false; conflict: true; conflictedFiles: string[] };

// ADR-160: fast-forward the run WORKTREE's checked-out branch to a remote-
// tracking ref, and report the outcome truthfully. Fast-forward only — no
// merge, no rebase, no conflict resolution.
//
// Divergence is PROVEN with `merge-base --is-ancestor` before it is claimed,
// never inferred from `merge --ff-only`'s exit code: that command also exits
// non-zero for a dirty tree, and reading its failure as "diverged" would report
// a provably false divergence between two SHAs in a perfect fast-forward
// relationship (the exact defect ADR-141 already paid for).
export type FastForwardOutcome =
  | { kind: "up_to_date"; sha: string }
  | { kind: "fast_forwarded"; before: string; after: string }
  | {
      kind: "diverged";
      command: string;
      localSha: string;
      remoteSha: string;
      aheadBy: number;
      behindBy: number;
    };

export async function fastForwardWorktreeToRef(
  worktree: string,
  ref: string,
): Promise<FastForwardOutcome> {
  const wt = validate(absolutePathSchema, worktree, "worktree");
  const target = validate(gitRefSchema, ref, "ref");
  const command = `git -C ${wt} merge --ff-only ${target}`;

  const localSha = (
    await runGit(wt, ["rev-parse", "--verify", "HEAD"])
  ).stdout.trim();
  const remoteSha = (
    await runGit(wt, ["rev-parse", "--verify", `${target}^{commit}`])
  ).stdout.trim();

  if (localSha === remoteSha) {
    log.debug(
      { worktree: wt, ref: target, sha: localSha },
      "ffWorktree up-to-date",
    );

    return { kind: "up_to_date", sha: localSha };
  }

  if (!(await isAncestor(wt, localSha, remoteSha))) {
    // revListLeftRightCounts(wt, remoteSha, localSha) returns [onlyInRemote, onlyInLocal].
    const [behindBy, aheadBy] = await revListLeftRightCounts(
      wt,
      remoteSha,
      localSha,
    );

    log.warn(
      {
        worktree: wt,
        ref: target,
        command,
        localSha,
        remoteSha,
        aheadBy,
        behindBy,
      },
      "ffWorktree refused — not a fast-forward",
    );

    return {
      kind: "diverged",
      command,
      localSha,
      remoteSha,
      aheadBy,
      behindBy,
    };
  }

  try {
    await runGit(wt, ["merge", "--ff-only", "--", target]);
  } catch (err) {
    // Proven fast-forwardable above, so this is not divergence — the usual
    // cause is uncommitted work in the worktree.
    throw new MaisterError(
      "PRECONDITION",
      `cannot fast-forward ${wt} to ${target} even though it is a fast-forward — the worktree may have uncommitted changes: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }

  log.info(
    { worktree: wt, ref: target, before: localSha, after: remoteSha },
    "ffWorktree fast-forwarded",
  );

  return { kind: "fast_forwarded", before: localSha, after: remoteSha };
}

// Whether a remote-tracking ref exists locally (post-fetch). A branch with no
// upstream is a NO-OP success for the ADR-160 ingest, not a failure — the
// purely-local edit loop must still return.
export async function remoteTrackingRefExists(
  worktree: string,
  ref: string,
): Promise<boolean> {
  const wt = validate(absolutePathSchema, worktree, "worktree");
  const r = validate(gitRefSchema, ref, "ref");

  try {
    await runGit(wt, ["rev-parse", "--verify", `${r}^{commit}`]);

    return true;
  } catch {
    return false;
  }
}

// Symmetric-difference counts for a sync decision: how far `ref` is ahead of and
// behind `base`. `git rev-list --left-right --count base...ref` prints
// "<left>\t<right>" where left = commits in base not in ref (BEHIND) and right =
// commits in ref not in base (AHEAD).
export async function aheadBehindCounts(
  repo: string,
  base: string,
  ref: string,
): Promise<{ ahead: number; behind: number }> {
  const repoPath = validate(absolutePathSchema, repo, "repo");
  const baseRef = validate(gitRefSchema, base, "base");
  const targetRef = validate(gitRefSchema, ref, "ref");

  try {
    const { stdout } = await runGit(repoPath, [
      "rev-list",
      "--left-right",
      "--count",
      "--end-of-options",
      `${baseRef}...${targetRef}`,
    ]);
    const [left, right] = stdout.trim().split(/\s+/);
    const behind = Number.parseInt(left ?? "", 10);
    const ahead = Number.parseInt(right ?? "", 10);

    if (!Number.isFinite(behind) || !Number.isFinite(ahead)) {
      throw new MaisterError(
        "CONFLICT",
        `git rev-list --left-right ${baseRef}...${targetRef} returned unparseable counts: ${JSON.stringify(stdout)}`,
      );
    }

    return { ahead, behind };
  } catch (err) {
    if (err instanceof MaisterError) throw err;

    throw new MaisterError(
      "CONFLICT",
      `git rev-list --left-right ${baseRef}...${targetRef} failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

// Fast-forward the local `branch` to `toSha`, refusing any non-fast-forward
// divergence (PRECONDITION). When `branch` is the worktree's checked-out branch,
// `git merge --ff-only` moves HEAD + working tree (requires a clean tree);
// otherwise the ref is moved with `git branch -f`, but only after confirming the
// current head is an ancestor of `toSha` (a true fast-forward).
export async function ffUpdateLocalBranch(
  repo: string,
  branch: string,
  toSha: string,
): Promise<void> {
  const repoPath = validate(absolutePathSchema, repo, "repo");
  const br = validate(branchNameSchema, branch, "branch");
  const target = validate(gitCommitSchema, toSha, "toSha");

  // The mutation is on the SHARED parent repo, but every claim upstream of here
  // is per-WORKSPACE: two runs of one project each hold a valid sync claim and
  // would race `.git/index.lock` in the same checkout. Take the same repo-scoped
  // lock promotion takes — held here, at the choke point, so it covers every
  // caller rather than one call site.
  return withRepoPromotionLock(repoPath, async () => {
    const currentHead = await localBranchHead({
      projectRepoPath: repoPath,
      branch: br,
    });

    if (currentHead === null) {
      throw new MaisterError(
        "PRECONDITION",
        `local branch does not exist: ${br}`,
      );
    }

    // PROVE divergence before claiming it — for BOTH arms. `merge --ff-only`
    // exits non-zero for a dirty working tree just as it does for a real
    // non-fast-forward, so reading its failure as "diverged" reported a provably
    // false divergence: it named two SHAs that are in a perfect fast-forward
    // relationship, and settled the sync `aborted`.
    if (!(await isAncestor(repoPath, currentHead, target))) {
      throw new MaisterError(
        "PRECONDITION",
        `refusing non-fast-forward update of ${br}: ${currentHead} is not an ancestor of ${target}`,
      );
    }

    if ((await currentBranch(repoPath)) === br) {
      try {
        await runGit(repoPath, ["merge", "--ff-only", "--", target]);

        return;
      } catch (err) {
        // FF-able (proven above) and it STILL refused — so this is not
        // divergence. The usual cause is uncommitted work in the parent
        // checkout, which the run-worktree dirty check upstream cannot see.
        throw new MaisterError(
          "PRECONDITION",
          `cannot fast-forward the checked-out branch ${br} to ${target} even though it is a fast-forward — the parent checkout ${repoPath} may have uncommitted changes: ${errorText(err) || asError(err).message}`,
          { cause: asError(err) },
        );
      }
    }

    try {
      await runGit(repoPath, ["branch", "-f", "--", br, target]);
    } catch (err) {
      throw new MaisterError(
        "CONFLICT",
        `git branch -f ${br} failed: ${errorText(err) || asError(err).message}`,
        { cause: asError(err) },
      );
    }
  });
}

// Rebase the worktree's current branch onto `ref`. A conflict is reported with
// the conflicted paths and the rebase is LEFT in place (the caller resolves or
// aborts); a non-conflict failure aborts and throws.
export async function rebaseOntoRef(
  worktree: string,
  ref: string,
): Promise<SyncApplyResult> {
  const wt = validate(absolutePathSchema, worktree, "worktree");
  const target = validate(gitRefSchema, ref, "ref");

  try {
    await runGit(wt, ["rebase", "--", target]);

    return { ok: true };
  } catch (err) {
    const conflictedFiles = await unmergedFiles(wt);

    if (conflictedFiles.length > 0) {
      return { ok: false, conflict: true, conflictedFiles };
    }

    await abortRebase(wt);

    throw new MaisterError(
      "CONFLICT",
      `git rebase ${target} failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

// Merge `ref` into the worktree's current branch. Same result contract as
// `rebaseOntoRef`: a conflict is reported with the conflicted paths and the
// merge is LEFT in place; a non-conflict failure aborts and throws.
export async function mergeFromRef(
  worktree: string,
  ref: string,
): Promise<SyncApplyResult> {
  const wt = validate(absolutePathSchema, worktree, "worktree");
  const target = validate(gitRefSchema, ref, "ref");

  try {
    await runGit(wt, ["merge", "--no-edit", "--", target]);

    return { ok: true };
  } catch (err) {
    const conflictedFiles = await unmergedFiles(wt);

    if (conflictedFiles.length > 0) {
      return { ok: false, conflict: true, conflictedFiles };
    }

    await abortMerge(wt);

    throw new MaisterError(
      "CONFLICT",
      `git merge ${target} failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

async function resolveActiveSyncState(worktree: string): Promise<{
  rebaseMerge: boolean;
  rebaseApply: boolean;
  mergeHead: boolean;
}> {
  const gitDir = await resolveGitDir(worktree);
  const [rebaseMerge, rebaseApply, mergeHead] = await Promise.all([
    pathExists(path.join(gitDir, "rebase-merge")),
    pathExists(path.join(gitDir, "rebase-apply")),
    pathExists(path.join(gitDir, "MERGE_HEAD")),
  ]);

  return { rebaseMerge, rebaseApply, mergeHead };
}

// True when a rebase or merge is mid-flight, detected via the per-worktree git
// dir's `rebase-merge` / `rebase-apply` directories or `MERGE_HEAD`.
export async function syncOperationInProgress(
  worktree: string,
): Promise<boolean> {
  const wt = validate(absolutePathSchema, worktree, "worktree");
  const { rebaseMerge, rebaseApply, mergeHead } =
    await resolveActiveSyncState(wt);

  return rebaseMerge || rebaseApply || mergeHead;
}

// Abort whichever sync op is in progress (rebase or merge); a no-op when none is.
export async function abortSyncOperation(worktree: string): Promise<void> {
  const wt = validate(absolutePathSchema, worktree, "worktree");
  const { rebaseMerge, rebaseApply, mergeHead } =
    await resolveActiveSyncState(wt);

  if (rebaseMerge || rebaseApply) await abortRebase(wt);
  if (mergeHead) await abortMerge(wt);
}

// ADR-141 sync AI-resolver failure restore: abort any in-progress rebase/merge,
// then hard-reset the worktree branch to `sha` with a clean tree. Covers both a
// mid-flight conflicted rebase (abort restores HEAD) AND a resolver that already
// completed the rebase (HEAD moved) but failed verification — the hard reset
// returns the run branch to its exact pre-sync HEAD.
export async function restoreWorktreeToCommit(
  worktree: string,
  sha: string,
): Promise<void> {
  const wt = validate(absolutePathSchema, worktree, "worktree");
  const commit = validate(gitCommitSchema, sha, "sha");

  await abortSyncOperation(wt);
  await runGit(wt, ["reset", "--hard", "--end-of-options", commit]);
}

// True when `git diff --check` finds leftover conflict markers anywhere in the
// worktree. `--check` also flags whitespace errors and exits non-zero for both,
// so the report (forced to a stable C locale) is scanned to single out conflict
// markers; a `fatal:` diagnostic is a real failure and is surfaced typed.
// ADR-141: `range` (e.g. `<targetSha>...HEAD`) is REQUIRED by the sync gate.
// A bare `git diff --check` compares the WORKING TREE to the index, so it is
// empty — and therefore always "clean" — for any committed conflict marker. The
// sync gate only reaches this after proving the tree clean, which made the bare
// form dead code: a resolver that COMMITS markers sailed through. Diffing the
// committed range is what actually inspects the resolver's own commits.
export async function hasConflictMarkers(
  worktree: string,
  sinceRef?: string,
): Promise<boolean> {
  const wt = validate(absolutePathSchema, worktree, "worktree");
  const rangeArgs = sinceRef
    ? [`${validate(gitRefSchema, sinceRef, "sinceRef")}...HEAD`, "--"]
    : [];

  try {
    await execFileAsync("git", ["-C", wt, "diff", "--check", ...rangeArgs], {
      signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
      maxBuffer: EXEC_MAX_BUFFER,
      env: cLocaleGitEnv(),
    });

    return false;
  } catch (err) {
    const fields = gitErrorFields(err);
    const stdout = typeof fields?.stdout === "string" ? fields.stdout : "";
    const stderr = typeof fields?.stderr === "string" ? fields.stderr : "";
    const report = `${stdout}${stderr}`;

    if (/leftover conflict marker/i.test(report)) return true;

    if (/^fatal:/im.test(stderr)) {
      throw new MaisterError(
        "CONFLICT",
        `git diff --check failed: ${stderr.trim() || asError(err).message}`,
        { cause: asError(err) },
      );
    }

    return false;
  }
}

export type ForceWithLeaseResult =
  { pushed: true } | { pushed: false; leaseFailed: true };

// ADR-141 (branch sync): push `branch` from its worktree with an EXPLICIT-SHA
// force-with-lease (`refs/heads/<branch>:<expectedSha>`), so the lease authority
// is the SHA captured BEFORE any fetch — independent of a possibly-updated
// remote-tracking ref (that is why the sync path can fetch all refs safely). A
// lease rejection (the remote moved off `expectedSha`) resolves
// `{ pushed:false, leaseFailed:true }` and is NOT thrown — the caller maps it to a
// typed CONFLICT and keeps the local rebase result. Any other push failure stays a
// transient EXECUTOR_UNAVAILABLE (redacted; URLs may carry creds). `expectedSha`
// null pushes with an empty lease (`:`), i.e. "expect the remote ref to be absent".
//
// ADR-181 D4: a thin wrapper over `pushBranch` (one push code path for publish,
// sync and promotion). `remote`/`remoteBranch` default to `origin` and `branch`;
// a published run passes its `published_remote`/`published_branch`.
export async function forceWithLeasePush(args: {
  worktreePath: string;
  branch: string;
  expectedSha: string | null;
  remote?: string;
  remoteBranch?: string;
  setUpstream?: boolean;
}): Promise<ForceWithLeaseResult> {
  try {
    await pushBranch({
      projectRepoPath: args.worktreePath,
      remote: args.remote ?? "origin",
      branch: args.branch,
      remoteBranch: args.remoteBranch,
      force: true,
      leaseSha: args.expectedSha,
      setUpstream: args.setUpstream,
    });

    return { pushed: true };
  } catch (err) {
    // A lease rejection is an expected outcome, not a transient failure, so it
    // resolves structurally instead of throwing.
    if (err instanceof GitPushRejectedError) {
      log.info(
        { worktreePath: args.worktreePath, branch: args.branch },
        "forceWithLeasePush lease rejected (remote moved)",
      );

      return { pushed: false, leaseFailed: true };
    }

    throw err;
  }
}
