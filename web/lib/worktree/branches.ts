import "server-only";

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  asError,
  errorText,
  EXEC_MAX_BUFFER,
  GIT_TIMEOUT_MS,
  gitErrorFields,
  isGitMissingRef,
  log,
  runGit,
} from "./git-exec";
import {
  absolutePathSchema,
  branchNameSchema,
  gitCommitSchema,
  gitRefSchema,
  mergeBaseRefSchema,
  remoteNameSchema,
  repoRelPathSchema,
  validate,
} from "./schemas";

import { MaisterError } from "@/lib/errors";
import {
  inspectionFailure,
  verifyCheckoutRoot,
} from "@/lib/source-availability";

const execFileAsync = promisify(execFile);

export type ResolveBaseCommitArgs = {
  projectRepoPath: string;
  baseRef: string;
  // Prefer the remote-tracking commit (`<preferRemote>/<baseRef>`) when it
  // resolves, so a launch forks from the freshest fetched origin state instead
  // of a stale local branch; falls back to `<baseRef>`. Only meaningful right
  // after a fetch. Omitted by callers that want the local ref verbatim.
  preferRemote?: string;
};

function baseRefCandidates(baseRef: string, preferRemote?: string): string[] {
  if (preferRemote === undefined) return [baseRef];

  const remote = validate(remoteNameSchema, preferRemote, "preferRemote");

  return [`${remote}/${baseRef}`, baseRef];
}

export async function resolveBaseCommit(
  args: ResolveBaseCommitArgs,
): Promise<string> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const baseRef = validate(gitRefSchema, args.baseRef, "baseRef");

  const candidates = baseRefCandidates(baseRef, args.preferRemote);
  let lastErr: unknown;

  for (const ref of candidates) {
    try {
      const { stdout } = await runGit(repo, [
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${ref}^{commit}`,
      ]);

      return validate(
        gitCommitSchema,
        stdout.trim(),
        "baseCommit",
      ).toLowerCase();
    } catch (err) {
      lastErr = err;
    }
  }

  throw new MaisterError(
    "PRECONDITION",
    `base ref does not resolve to a commit: ${baseRef}`,
    { cause: asError(lastErr) },
  );
}

export type AssertBaseCommitReachableArgs = {
  projectRepoPath: string;
  baseRef: string;
  baseCommit: string;
  // Same resolution rule as `resolveBaseCommit`: check against the remote
  // tracking ref when present, then fall back to the local branch.
  preferRemote?: string;
};

export async function assertBaseCommitReachable(
  args: AssertBaseCommitReachableArgs,
): Promise<string> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const baseRef = validate(gitRefSchema, args.baseRef, "baseRef");
  const baseCommit = validate(
    gitCommitSchema,
    args.baseCommit,
    "baseCommit",
  ).toLowerCase();
  const candidates = baseRefCandidates(baseRef, args.preferRemote);
  let lastResolveErr: unknown;

  for (const ref of candidates) {
    try {
      await runGit(repo, [
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        `${ref}^{commit}`,
      ]);
    } catch (err) {
      lastResolveErr = err;
      continue;
    }

    try {
      await runGit(repo, ["merge-base", "--is-ancestor", baseCommit, ref]);

      return baseCommit;
    } catch (err) {
      lastResolveErr = err;
      const stderrText = errorText(err);

      const errFields = gitErrorFields(err);

      log.warn(
        {
          projectRepoPath: repo,
          baseRef,
          resolvedBaseRef: ref,
          baseCommit,
          gitExitCode: errFields?.code,
          gitSignal: errFields?.signal,
          stderrText,
        },
        "pinned base commit reachability check failed",
      );
    }
  }

  throw new MaisterError(
    "PRECONDITION",
    `base commit ${baseCommit} is not reachable from base ref ${baseRef}`,
    { cause: asError(lastResolveErr) },
  );
}

export type BranchRefArgs = {
  projectRepoPath: string;
  branch: string;
};

export async function branchExists(args: BranchRefArgs): Promise<boolean> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const branch = validate(branchNameSchema, args.branch, "branch");

  try {
    await runGit(repo, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);

    return true;
  } catch (err) {
    const exitCode = gitErrorFields(err)?.code;

    if (exitCode === 1) return false;

    throw new MaisterError(
      "CONFLICT",
      `git show-ref failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

export async function removeBranch(args: BranchRefArgs): Promise<void> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const branch = validate(branchNameSchema, args.branch, "branch");

  log.info({ projectRepoPath: repo, branch }, "removeBranch");

  try {
    const { stdout, stderr } = await runGit(repo, [
      "branch",
      "-D",
      "--",
      branch,
    ]);

    log.debug({ stdout, stderr }, "removeBranch done");
  } catch (err) {
    const stderrText = errorText(err);

    if (stderrText.includes("not found")) {
      log.debug(
        { projectRepoPath: repo, branch, stderrText },
        "removeBranch: missing — no-op",
      );

      return;
    }

    throw new MaisterError(
      "CONFLICT",
      `git branch delete failed: ${stderrText || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

export async function listBranches(
  projectRepoPath: string,
  opts?: { includeRemotes?: boolean; containsCommit?: string },
): Promise<string[]> {
  const repo = validate(absolutePathSchema, projectRepoPath, "projectRepoPath");

  try {
    const { stdout } = await runGit(repo, [
      "for-each-ref",
      "--format=%(refname)",
      ...(opts?.containsCommit === undefined
        ? []
        : [
            `--contains=${validate(gitCommitSchema, opts.containsCommit, "containsCommit")}`,
          ]),
      "refs/heads",
      ...(opts?.includeRemotes ? ["refs/remotes/origin"] : []),
    ]);

    // Collapse local `refs/heads/<name>` and remote `refs/remotes/origin/<name>`
    // onto the bare branch name so a branch appears once whether it is local,
    // remote, or both; skip the `origin/HEAD` symbolic default. Full refnames
    // are used (not `refname:short`, which renders origin/HEAD as the ambiguous
    // bare `origin`). Insertion order keeps local heads first.
    const names: string[] = [];
    const seen = new Set<string>();

    for (const line of stdout.split("\n")) {
      const ref = line.trim();
      let name: string | null = null;

      if (ref.startsWith("refs/heads/")) {
        name = ref.slice("refs/heads/".length);
      } else if (ref.startsWith("refs/remotes/origin/")) {
        const remoteName = ref.slice("refs/remotes/origin/".length);

        if (remoteName !== "HEAD") name = remoteName;
      }

      if (name !== null && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }

    return names;
  } catch (err) {
    throw new MaisterError(
      "CONFLICT",
      `git branch list failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

export async function hasTagContainingCommit(
  projectRepoPath: string,
  commit: string,
): Promise<boolean> {
  const repo = validate(absolutePathSchema, projectRepoPath, "projectRepoPath");
  const sha = validate(gitCommitSchema, commit, "commit");

  try {
    const { stdout } = await runGit(repo, [
      "for-each-ref",
      "--format=%(refname)",
      `--contains=${sha}`,
      "--count=1",
      "refs/tags",
    ]);

    return stdout.trim() !== "";
  } catch (err) {
    throw new MaisterError("CONFLICT", "Git tag reachability check failed", {
      cause: asError(err),
    });
  }
}

// Resolve a repo's default branch for DB-default registration (ADR-093): the
// remote's HEAD when a clone has one, else the current local branch, else the
// "main" literal. Best-effort and never-throw, mirroring readRemoteOrigin.
export async function getDefaultBranch(
  projectRepoPath: string,
): Promise<string> {
  const repo = validate(absolutePathSchema, projectRepoPath, "projectRepoPath");

  log.debug({ projectRepoPath: repo }, "getDefaultBranch");

  // Answer about THIS repository or not at all. Every probe below runs `git -C
  // <dir>`, and git resolves upward from there — so on a directory that is not
  // itself a repository root, they all silently describe the ENCLOSING
  // checkout. That is not hypothetical: the new-empty onboarding path writes
  // the manifest BEFORE `gitInit` runs (the operator's directory is mutated
  // last on purpose), so a greenfield folder created inside another working
  // tree reported that tree's `origin/HEAD` and stamped `main_branch: master`
  // into a manifest for a repo `gitInit` then created on `main`.
  //
  // `--show-prefix` is empty exactly at a work-tree root and is the path down
  // from the root otherwise, so it separates the two cases without any
  // symlink-sensitive path comparison, and it fails outright outside a repo.
  try {
    const { stdout } = await runGit(repo, ["rev-parse", "--show-prefix"]);

    if (stdout.trim() !== "") {
      log.debug(
        { branch: "main", tier: "not-a-repo-root" },
        "getDefaultBranch resolved",
      );

      return "main";
    }
  } catch {
    log.debug(
      { branch: "main", tier: "not-a-repo" },
      "getDefaultBranch resolved",
    );

    return "main";
  }

  try {
    const { stdout } = await runGit(repo, [
      "symbolic-ref",
      "--short",
      "refs/remotes/origin/HEAD",
    ]);
    const ref = stdout.trim();

    if (ref) {
      const branch = ref.replace(/^origin\//, "");

      log.debug({ branch, tier: "origin-head" }, "getDefaultBranch resolved");

      return branch;
    }
  } catch {
    // no refs/remotes/origin/HEAD — fall through to the local HEAD
  }

  try {
    const { stdout } = await runGit(repo, [
      "rev-parse",
      "--abbrev-ref",
      "HEAD",
    ]);
    const branch = stdout.trim();

    if (branch && branch !== "HEAD") {
      log.debug({ branch, tier: "head" }, "getDefaultBranch resolved");

      return branch;
    }
  } catch {
    // not a git repo / detached HEAD — fall through to the default
  }

  log.debug({ branch: "main", tier: "fallback" }, "getDefaultBranch resolved");

  return "main";
}

// ADR-093 (persist-config): the current branch via `symbolic-ref` — which,
// unlike `rev-parse --abbrev-ref`, resolves on an UNBORN HEAD (a fresh
// `git init` repo points at its default branch with no commits yet), so the
// new-empty onboarding case passes the "HEAD on main_branch" precondition.
// null = detached HEAD or not a git repo.
export async function currentBranchName(
  projectRepoPath: string,
): Promise<string | null> {
  const repo = validate(absolutePathSchema, projectRepoPath, "projectRepoPath");

  try {
    const { stdout } = await runGit(repo, ["symbolic-ref", "--short", "HEAD"]);
    const branch = stdout.trim();

    return branch.length > 0 ? branch : null;
  } catch {
    return null;
  }
}

export type HeadCommitArgs = {
  worktreePath: string;
};

export async function headCommit(args: HeadCommitArgs): Promise<string> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");

  log.debug({ worktreePath: wt }, "headCommit");

  try {
    const { stdout } = await runGit(wt, ["rev-parse", "HEAD"]);

    return validate(gitCommitSchema, stdout.trim(), "commit");
  } catch (err) {
    throw new MaisterError(
      "CONFLICT",
      `git rev-parse HEAD failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

export type LocalBranchHeadArgs = {
  projectRepoPath: string;
  branch: string;
};

export async function localBranchHead(
  args: LocalBranchHeadArgs,
): Promise<string | null> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const branch = validate(branchNameSchema, args.branch, "branch");

  log.debug({ projectRepoPath: repo, branch }, "localBranchHead");

  try {
    const { stdout } = await runGit(repo, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${branch}^{commit}`,
    ]);

    return validate(gitCommitSchema, stdout.trim(), "commit");
  } catch (err) {
    if (isGitMissingRef(err)) return null;

    throw new MaisterError(
      "CONFLICT",
      `git rev-parse ${branch} failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

export type RemoteTrackingBranchHeadArgs = {
  projectRepoPath: string;
  remote: string;
  branch: string;
};

// Reads only the ref materialized by a preceding fetch. The delivery scanner
// must not fall back to a stale local branch or make a second network request.
export async function remoteTrackingBranchHead(
  args: RemoteTrackingBranchHeadArgs,
): Promise<string | null> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const remote = validate(remoteNameSchema, args.remote, "remote");
  const branch = validate(branchNameSchema, args.branch, "branch");
  const ref = `refs/remotes/${remote}/${branch}`;

  log.debug(
    { projectRepoPath: repo, remote, branch },
    "remoteTrackingBranchHead",
  );

  try {
    const { stdout } = await runGit(repo, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${ref}^{commit}`,
    ]);

    return validate(gitCommitSchema, stdout.trim(), "commit").toLowerCase();
  } catch (err) {
    if (isGitMissingRef(err)) return null;

    throw new MaisterError(
      "CONFLICT",
      `git rev-parse ${ref} failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

export type CreateBranchAtHeadArgs = {
  worktreePath: string;
  branch: string;
};

export async function createBranchAtHead(
  args: CreateBranchAtHeadArgs,
): Promise<void> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const branch = validate(branchNameSchema, args.branch, "branch");

  log.info({ worktreePath: wt, branch }, "createBranchAtHead");

  try {
    const { stdout, stderr } = await runGit(wt, [
      "branch",
      "--",
      branch,
      "HEAD",
    ]);

    log.debug({ stdout, stderr }, "createBranchAtHead done");
  } catch (err) {
    const stderrText = errorText(err);

    if (stderrText.includes("already exists")) {
      throw new MaisterError(
        "CONFLICT",
        `local branch already exists: ${branch}`,
        { cause: asError(err) },
      );
    }

    throw new MaisterError(
      "CONFLICT",
      `git branch ${branch} failed: ${stderrText || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

// ADR-141: create a local branch at a start-point. Used by reopen's
// GC'd-worktree revival when the local branch was pruned but the remote-tracking
// ref survived a fetch — recreate it, then `addWorktreeForBranch` can attach.
export async function createLocalBranchAt(
  repo: string,
  branch: string,
  startPoint: string,
): Promise<void> {
  const repoPath = validate(absolutePathSchema, repo, "repo");
  const br = validate(branchNameSchema, branch, "branch");

  await runGit(repoPath, ["branch", "--", br, startPoint]);
}

export type BranchUpstream = { remote: string; branch: string };

// ADR-181 D4: where `branch` is published — `branch.<b>.remote` plus the
// remote-side name from `branch.<b>.merge` (`refs/heads/<name>`), which differs
// from `branch` once it was pushed under a public name. Read from config, not
// from `<b>@{upstream}`: a remote name may contain `/`, so the tracking ref
// `refs/remotes/<r>/<b>` cannot be split back into remote and branch.
// `branchNameSchema` bounds the key to `[A-Za-z0-9_./-]`, so it cannot address
// another config section.
export async function branchUpstream(
  repo: string,
  branch: string,
): Promise<BranchUpstream | null> {
  const repoPath = validate(absolutePathSchema, repo, "repo");
  const br = validate(branchNameSchema, branch, "branch");
  const read = async (key: string): Promise<string | null> => {
    try {
      const { stdout } = await runGit(repoPath, ["config", "--get", key]);
      const value = stdout.trim();

      return value.length > 0 ? value : null;
    } catch (err) {
      if (isGitMissingRef(err)) return null;

      throw new MaisterError(
        "CONFLICT",
        `git config --get ${key} failed: ${errorText(err) || asError(err).message}`,
        { cause: asError(err) },
      );
    }
  };
  const [remote, merge] = await Promise.all([
    read(`branch.${br}.remote`),
    read(`branch.${br}.merge`),
  ]);

  if (remote === null || merge === null || !merge.startsWith("refs/heads/")) {
    return null;
  }

  const upstream = { remote, branch: merge.slice("refs/heads/".length) };

  log.debug(
    { projectRepoPath: repoPath, branch: br, upstream },
    "branchUpstream",
  );

  return upstream;
}

// Whether `branch` has a configured upstream.
export async function branchHasUpstream(
  repo: string,
  branch: string,
): Promise<boolean> {
  return (await branchUpstream(repo, branch)) !== null;
}

// ADR-181 D10: point `branch`'s upstream at `<remote>/<upstream.branch>` —
// the same two keys `branchUpstream` reads, written directly: a remote name
// may contain `/`, so `--set-upstream-to=<remote>/<branch>` could not say
// which part is the remote.
export async function setBranchUpstream(
  repo: string,
  branch: string,
  upstream: BranchUpstream,
): Promise<void> {
  const repoPath = validate(absolutePathSchema, repo, "repo");
  const br = validate(branchNameSchema, branch, "branch");
  const remote = validate(remoteNameSchema, upstream.remote, "remote");
  const remoteBranch = validate(
    branchNameSchema,
    upstream.branch,
    "upstream branch",
  );

  await runGit(repoPath, ["config", `branch.${br}.remote`, remote]);
  await runGit(repoPath, [
    "config",
    `branch.${br}.merge`,
    `refs/heads/${remoteBranch}`,
  ]);
  log.debug(
    {
      projectRepoPath: repoPath,
      branch: br,
      upstream: { remote, remoteBranch },
    },
    "setBranchUpstream",
  );
}

export type ResolveBaseRefArgs = {
  worktreePath: string;
  branch: string;
  mainBranch: string;
};

/** Compare pinned commits without changing the index, branch, or working tree. */
export async function inspectDeliveryBase(args: {
  worktreePath: string;
  head: string;
  target: string;
}): Promise<{ base: string; alreadyInTarget: boolean }> {
  const repo = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const head = validate(gitCommitSchema, args.head, "head");
  const target = validate(gitCommitSchema, args.target, "target");
  const base = await resolveBaseRef({
    worktreePath: repo,
    branch: head,
    mainBranch: target,
  });

  if (base === head) return { base, alreadyInTarget: true };

  const [headTree, targetTree] = await Promise.all(
    [head, target].map(async (sha) =>
      (
        await runGit(repo, ["rev-parse", "--verify", `${sha}^{tree}`])
      ).stdout.trim(),
    ),
  );

  if (headTree === targetTree) return { base, alreadyInTarget: true };
  if (base === target) return { base, alreadyInTarget: false };

  try {
    const merged = await runGit(repo, [
      "merge-tree",
      "--write-tree",
      "--no-messages",
      target,
      head,
    ]);

    return { base, alreadyInTarget: merged.stdout.trim() === targetTree };
  } catch (err) {
    if (gitErrorFields(err)?.code === 1)
      return { base, alreadyInTarget: false };
    throw err;
  }
}

export async function resolveBaseRef(
  args: ResolveBaseRefArgs,
): Promise<string> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const br = validate(mergeBaseRefSchema, args.branch, "branch");
  const main = validate(mergeBaseRefSchema, args.mainBranch, "mainBranch");

  log.debug(
    { worktreePath: wt, branch: br, mainBranch: main },
    "resolveBaseRef",
  );

  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", wt, "merge-base", "--end-of-options", main, br],
      {
        signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
        maxBuffer: EXEC_MAX_BUFFER,
      },
    );

    const sha = stdout.trim();

    if (!sha) {
      throw new MaisterError(
        "CONFLICT",
        `git merge-base ${main} ${br} returned no base ref`,
      );
    }

    log.info({ worktreePath: wt, baseRef: sha }, "resolveBaseRef done");

    return sha;
  } catch (err) {
    if (err instanceof MaisterError) throw err;

    throw new MaisterError(
      "CONFLICT",
      `git merge-base ${main} ${br} failed: ${errorText(err)}`,
      { cause: asError(err) },
    );
  }
}

// Resolve a ref (branch/tag/SHA) to its immutable 40-char commit SHA. Used at
// artifact-record time so git locators store a fixed SHA, never a mutable
// branch name (PR2/F3). Same input hardening as the sibling git helpers.
export async function resolveRefSha(
  worktreePath: string,
  ref: string,
): Promise<string> {
  const wt = validate(absolutePathSchema, worktreePath, "worktreePath");
  const r = validate(gitRefSchema, ref, "ref");

  log.debug({ worktreePath: wt, ref: r }, "resolveRefSha");

  try {
    // `rev-parse` echoes `--end-of-options`, so it cannot use the option
    // terminator the sibling helpers rely on. `--verify` + the `gitRefSchema`
    // guard (no leading `-`) is the equivalent option-injection hardening; the
    // `^{commit}` peel resolves annotated tags to their commit SHA.
    const { stdout } = await execFileAsync(
      "git",
      ["-C", wt, "rev-parse", "--verify", `${r}^{commit}`],
      {
        signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
        maxBuffer: EXEC_MAX_BUFFER,
      },
    );

    const sha = stdout.trim();

    if (!sha) {
      throw new MaisterError("CONFLICT", `git rev-parse ${r} returned no SHA`);
    }

    log.info({ worktreePath: wt, ref: r, sha }, "resolveRefSha done");

    return sha;
  } catch (err) {
    if (err instanceof MaisterError) throw err;

    throw new MaisterError(
      "CONFLICT",
      `git rev-parse ${r} failed: ${errorText(err)}`,
      { cause: asError(err) },
    );
  }
}

export async function inspectSourceCommit(
  repo: string,
  ref: string,
): Promise<string> {
  try {
    await verifyCheckoutRoot((args) => runGit(repo, args));

    return await resolveRefSha(repo, ref);
  } catch (cause) {
    throw inspectionFailure(cause);
  }
}

// A failed blob or tree read is ambiguous. Only a successful literal tree
// lookup with no entry proves the selected path is absent.
export async function verifyTrackedPathAbsent(
  repo: string,
  ref: string,
  relativePath: string,
): Promise<boolean> {
  const path = validate(repoRelPathSchema, relativePath, "path");
  const commit = await inspectSourceCommit(repo, ref);

  try {
    const { stdout, stderr } = await runGit(repo, [
      "--literal-pathspecs",
      "ls-tree",
      "-z",
      "--full-tree",
      "--end-of-options",
      commit,
      "--",
      path,
    ]);

    return stdout === "" && stderr === "";
  } catch (cause) {
    throw inspectionFailure(cause);
  }
}
