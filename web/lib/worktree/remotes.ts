import "server-only";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

import { currentBranchName } from "./branches";
import {
  asError,
  cLocaleGitEnv,
  errorText,
  EXEC_MAX_BUFFER,
  GIT_TIMEOUT_MS,
  gitErrorFields,
  isGitMissingRef,
  log,
  NETWORK_GIT_ENV,
  runGit,
  withRepoPromotionLock,
} from "./git-exec";
import {
  absolutePathSchema,
  branchNameSchema,
  gitCommitSchema,
  gitRefSchema,
  remoteNameSchema,
  validate,
} from "./schemas";
import { statusPorcelain } from "./working-tree";

import { MaisterError } from "@/lib/errors";
import { retryDigest } from "@/lib/agents/retry-digest";
import { normalizePublicationOrigin, readPublicationPushResult } from "../../../runtime/workspace-publication";
import { executeRepositoryGit } from "@/lib/project-config-persistence/git-process";
import { redactUrl } from "@/lib/repo-source";
import {
  inspectionFailure,
  inspectRemoteUrl,
  SourceInspectionError,
  verifyCheckoutRoot,
} from "@/lib/source-availability";

const execFileAsync = promisify(execFile);

export type PushBranchArgs = {
  projectRepoPath: string;
  remote: string;
  branch: string;
  // ADR-181 D4: the name the branch gets ON the remote (default: `branch`).
  // Always pushed as the refspec `refs/heads/<branch>:refs/heads/<remoteBranch>`,
  // so a run's internal branch can be published under a public name.
  remoteBranch?: string;
  /** A reviewed correction may only push to this single fetch/push identity. */
  repositoryDigest?: string;
  force?: boolean;
  // ADR-181 D4 / ADR-141: with `force`, an EXPLICIT-SHA lease on the remote ref,
  // captured by the caller BEFORE the push (`null` = expect the ref absent).
  // Omitted, `force` falls back to the tracking-ref `--force-with-lease`.
  leaseSha?: string | null;
  // ADR-257 (P9 / T46): update-existing-only lease. Requires an exact non-null
  // prior SHA on the remote ref; refuses both missing refs (create-on-miss) and
  // any drifted remote head without allowing an unconditional force push.
  requireExistingLeaseSha?: string;
  // ADR-257 (F04): when supplied, push this exact verified immutable commit SHA
  // (`<sourceCommit>:refs/heads/<remoteBranch>`) instead of the mutable local
  // branch ref so a concurrent local ref change cannot alter what is pushed.
  sourceCommit?: string;
  // ADR-093: `git push -u` — sets the branch's upstream while pushing; with a
  // refspec, `branch.<branch>.merge` names `<remoteBranch>`.
  setUpstream?: boolean;
};

export type PushRejectedReason = "non_fast_forward";

export class GitPushRejectedError extends MaisterError {
  readonly pushRejected: PushRejectedReason;
  readonly canForce: boolean;
  readonly retryHint: string;
  // ADR-181 D4: what a force would replace, set by a caller that read it — the
  // remote head (null when unknown) and `<remote>/<branch>`.
  readonly remoteHead?: string | null;
  readonly remoteRef?: string;

  constructor(
    message: string,
    options?: ErrorOptions & {
      pushRejected?: PushRejectedReason;
      canForce?: boolean;
      retryHint?: string;
      remoteHead?: string | null;
      remoteRef?: string;
    },
  ) {
    super("CONFLICT", message, {
      ...options,
      details: { reason: options?.pushRejected ?? "non_fast_forward" },
    });
    this.name = "GitPushRejectedError";
    this.pushRejected = options?.pushRejected ?? "non_fast_forward";
    this.canForce = options?.canForce ?? true;
    this.retryHint =
      options?.retryHint ??
      "Remote branch has newer commits. Review the remote branch or retry with force-with-lease.";
    if (options?.remoteHead !== undefined) this.remoteHead = options.remoteHead;
    if (options?.remoteRef !== undefined) this.remoteRef = options.remoteRef;
    Object.setPrototypeOf(this, GitPushRejectedError.prototype);
  }
}

function isNonFastForwardPush(stderrText: string): boolean {
  const lower = stderrText.toLowerCase();

  return (
    lower.includes("non-fast-forward") ||
    lower.includes("fetch first") ||
    lower.includes("stale info") ||
    (lower.includes("[rejected]") && lower.includes("failed to push"))
  );
}

async function publicationDestination(projectRepoPath: string, remote: string) {
  const [destinations, fetchUrl] = await Promise.all([
    getRemotePushUrls({ projectRepoPath, name: remote }),
    getRemoteUrl({ projectRepoPath, name: remote }),
  ]);
  const identity = destinations.length === 1 && normalizePublicationOrigin(destinations[0]);

  if (!identity || !fetchUrl || normalizePublicationOrigin(fetchUrl) !== identity) return undefined;

  return { digest: retryDigest(identity), url: destinations[0] };
}

export async function publicationRepositoryDigest(projectRepoPath: string, remote: string): Promise<string | undefined> {
  return (await publicationDestination(projectRepoPath, remote))?.digest;
}

// Pin reads and pushes to the verified URL even if the alias is changed
// before Git starts. Keep raw URLs out of argv, diagnostics and receipts.
async function reviewedDestination(repo: string, remote: string, digest: string) {
  const destination = await publicationDestination(repo, remote);

  if (!destination || destination.digest !== digest)
    throw new MaisterError("CONFLICT", "The correction publication destination changed", {
      details: { reason: "repository_identity_mismatch" },
    });
  const name = `maister-${randomUUID()}`;
  const index = Number(NETWORK_GIT_ENV.GIT_CONFIG_COUNT ?? 0);

  return {
    name,
    env: {
      ...NETWORK_GIT_ENV,
      GIT_CONFIG_COUNT: String(index + 2),
      [`GIT_CONFIG_KEY_${index}`]: `remote.${name}.url`,
      [`GIT_CONFIG_VALUE_${index}`]: destination.url,
      [`GIT_CONFIG_KEY_${index + 1}`]: `remote.${name}.pushurl`,
      [`GIT_CONFIG_VALUE_${index + 1}`]: destination.url,
    },
  };
}

// THE push primitive (ADR-181 D4): publish, branch sync and promotion all put a
// branch on a remote through here, using the host git credential helper (no
// token in argv). A non-fast-forward rejection — or an explicit lease that went
// stale — is an operator conflict; other failures remain transient by
// classification.
export async function pushBranch(args: PushBranchArgs): Promise<void> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const remote = validate(remoteNameSchema, args.remote, "remote");
  const branch = validate(branchNameSchema, args.branch, "branch");
  const remoteBranch =
    args.remoteBranch === undefined
      ? branch
      : validate(branchNameSchema, args.remoteBranch, "remoteBranch");
  const force = args.force === true;
  const requireExistingLease =
    args.requireExistingLeaseSha !== undefined
      ? validate(
          gitCommitSchema,
          args.requireExistingLeaseSha,
          "requireExistingLeaseSha",
        )
      : null;
  if (requireExistingLease && force) {
    throw new MaisterError(
      "PRECONDITION",
      "Update-existing lease push cannot be combined with unconditional force push",
      { details: { reason: "force_push_forbidden" } },
    );
  }
  const explicitLease =
    requireExistingLease !== null || (force && args.leaseSha !== undefined);
  const leaseSha =
    requireExistingLease !== null
      ? requireExistingLease
      : explicitLease && args.leaseSha !== null && args.leaseSha !== undefined
        ? validate(gitCommitSchema, args.leaseSha, "leaseSha")
        : null;
  const requireCreation = explicitLease && leaseSha === null;
  const leaseArgs = explicitLease
    ? [`--force-with-lease=refs/heads/${remoteBranch}:${leaseSha ?? ""}`]
    : force
      ? ["--force-with-lease"]
      : [];
  const sourceCommit =
    args.sourceCommit !== undefined
      ? validate(gitCommitSchema, args.sourceCommit, "sourceCommit")
      : null;
  const sourceRef = sourceCommit ?? `refs/heads/${branch}`;
  const targetRef = `refs/heads/${remoteBranch}`;
  const setUpstream = args.setUpstream === true && sourceCommit === null;
  const target =
    remoteBranch === branch
      ? `${remote} ${branch}`
      : `${remote} ${branch}:${remoteBranch}`;

  log.info(
    {
      projectRepoPath: repo,
      remote,
      branch,
      sourceCommit: sourceCommit ?? undefined,
      remoteBranch,
      force,
      leaseSha: explicitLease ? leaseSha : undefined,
      setUpstream,
    },
    "pushBranch",
  );

  const destination = args.repositoryDigest
    ? await reviewedDestination(repo, remote, args.repositoryDigest)
    : { name: remote, env: NETWORK_GIT_ENV };

  try {
    const pushArgs = [
      "-C",
      repo,
      "push",
      ...leaseArgs,
      // Only the requested ref may change, even if Git rejects its lease.
      "--no-follow-tags",
      "--recurse-submodules=no",
      ...(requireCreation ? ["--porcelain"] : []),
      ...(setUpstream ? ["--set-upstream"] : []),
      "--end-of-options",
      destination.name,
      `${sourceRef}:${targetRef}`,
    ];
    const { stdout, stderr } = await execFileAsync("git", pushArgs, {
      signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
      maxBuffer: EXEC_MAX_BUFFER,
      env: destination.env,
    });

    // An equal existing head yields a successful "up to date" even with an
    // empty lease. Only Git's new-ref receipt proves this Run created it.
    if (requireCreation) {
      const result = readPublicationPushResult(stdout, sourceRef, targetRef);

      if (result === "unchanged" || result === "rejected") {
        throw new GitPushRejectedError("The destination branch already exists", {
          canForce: false,
          retryHint: "Choose a new branch name.",
        });
      }
      if (result !== "created")
        throw new MaisterError("EXECUTOR_UNAVAILABLE", "Git did not confirm creation of the reviewed branch");
    }

    log.debug({ stdout: redactUrl(stdout), stderr: redactUrl(stderr) }, "pushBranch done");
  } catch (err) {
    if (err instanceof GitPushRejectedError) throw err;
    // git stderr embeds the resolved remote URL mid-message, which may carry
    // `https://user:token@host/…` creds (validateUrl accepts cred-bearing
    // remotes). redactUrl scrubs them before the message reaches the client/log.
    const stderrText = errorText(err) || asError(err).message;
    const redacted = redactUrl(stderrText);

    // In porcelain mode Git puts the per-ref outcome on stdout even on
    // failure. A transport error without a rejected ref stays uncertain.
    if (requireCreation) {
      const stdout = gitErrorFields(err)?.stdout;
      const result = typeof stdout === "string"
        ? readPublicationPushResult(stdout, sourceRef, targetRef)
        : "unknown";

      if (result === "rejected" || result === "unchanged") {
        log.info({ remote, remoteBranch }, "[FIX:AA04] received definitive branch creation rejection");
        throw new GitPushRejectedError("The remote refused to create the reviewed branch", {
          cause: asError(err), canForce: false, retryHint: "Check the destination and choose a fresh branch name.",
        });
      }
    }

    // A tracking-ref lease (`force` without `leaseSha`) keeps its historical
    // transient classification; an explicit lease's rejection means the remote
    // moved off the SHA the caller saw — a conflict, like a non-fast-forward.
    if (!requireCreation && (!force || explicitLease) && isNonFastForwardPush(stderrText)) {
      throw new GitPushRejectedError(
        `git push ${target} rejected: ${redacted}`,
        { cause: asError(err) },
      );
    }

    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `git push ${target} failed: ${redacted}`,
      { cause: asError(err) },
    );
  }
}

export type RemoteOnlyCommitsArgs = {
  projectRepoPath: string;
  // The run branch a force-push would put on the remote, as it stands now.
  localBranch: string;
  // The remote head that push would replace (its objects fetched first).
  remoteSha: string;
  // Refs the pushed result will contain (an update's base or target).
  keptRefs?: readonly string[];
};

// Its parents keep everything a merge has when its tree is what git makes of
// them. A conflict, an octopus, or a git too old for `merge-tree --write-tree`
// (2.38) cannot show that, so the merge counts.
async function mergeOnlyJoinsItsParents(
  repo: string,
  merge: string,
): Promise<boolean> {
  const parents = (
    await runGit(repo, ["rev-list", "--parents", "--max-count=1", merge])
  ).stdout
    .trim()
    .split(" ")
    .slice(1);

  if (parents.length !== 2) return false;

  const [tree, merged] = await Promise.all([
    runGit(repo, ["rev-parse", "--verify", `${merge}^{tree}`]).then((out) =>
      out.stdout.trim(),
    ),
    runGit(repo, [
      "merge-tree",
      "--write-tree",
      "--no-messages",
      ...parents,
    ]).then(
      (out) => out.stdout.trim(),
      () => null,
    ),
  ]);

  return merged === tree;
}

// ADR-181 (C): the commits a force-push of `localBranch` would drop — reachable
// from `remoteSha`, from none of `keptRefs`, from no head the branch's reflog
// records, and not the same patch as one of the branch's own. A rebase or a
// squash that never reached the remote replaced the run's own commits, not the
// publication's, and the reflog is what still knows them; once it no longer
// records a head (expired, or reflogs off), only the patch match is left and
// the push is refused rather than guessed. A merge counts unless it is exactly
// what git makes of its two parents (a provider's "Update branch"): one that
// resolved a conflict or carries an edit of its own holds changes nothing else
// does. A `remoteSha` missing from the object store (the remote moved after the
// fetch) is a CONFLICT, never a silent zero.
export async function remoteOnlyCommitCount(
  args: RemoteOnlyCommitsArgs,
): Promise<number> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const local = `refs/heads/${validate(branchNameSchema, args.localBranch, "localBranch")}`;
  const remoteSha = validate(gitCommitSchema, args.remoteSha, "remoteSha");

  try {
    await runGit(repo, ["cat-file", "-e", `${remoteSha}^{commit}`]);
  } catch (err) {
    throw new MaisterError(
      "CONFLICT",
      `commit ${remoteSha} is not in ${repo} — the remote moved after the fetch`,
      { cause: asError(err) },
    );
  }

  const kept: string[] = [];

  for (const ref of args.keptRefs ?? []) {
    const name = validate(gitRefSchema, ref, "keptRef");
    const sha = await runGit(repo, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${name}^{commit}`,
    ]).then(
      (out) => out.stdout.trim(),
      () => null,
    );

    if (sha) kept.push(sha);
  }

  const reflog = await runGit(repo, [
    "log",
    "--walk-reflogs",
    "--format=%H",
    "--end-of-options",
    local,
  ]);
  const formerHeads = new Set(reflog.stdout.split("\n").filter(Boolean));
  const excluded = [...kept, ...formerHeads].map((sha) => `^${sha}`);

  const { stdout } = await runGit(repo, [
    "rev-list",
    "--count",
    "--no-merges",
    "--cherry-pick",
    "--right-only",
    `${local}...${remoteSha}`,
    ...excluded,
  ]);
  const merges = (
    await runGit(repo, [
      "rev-list",
      "--merges",
      "--right-only",
      `${local}...${remoteSha}`,
      ...excluded,
    ])
  ).stdout
    .split("\n")
    .filter(Boolean);
  let mergesWithChanges = 0;

  for (const merge of merges) {
    if (!(await mergeOnlyJoinsItsParents(repo, merge))) mergesWithChanges += 1;
  }
  const count = Number.parseInt(stdout.trim(), 10) + mergesWithChanges;

  log.debug(
    {
      projectRepoPath: repo,
      localBranch: local,
      remoteSha,
      kept,
      formerHeads: formerHeads.size,
      merges: merges.length,
      mergesWithChanges,
      count,
    },
    "remoteOnlyCommitCount",
  );

  return count;
}

export type ListRemotesArgs = {
  projectRepoPath: string;
};

export async function listRemotes(args: ListRemotesArgs): Promise<string[]> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );

  log.debug({ projectRepoPath: repo }, "listRemotes");

  try {
    const { stdout } = await runGit(repo, ["remote"]);

    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((remote) => validate(remoteNameSchema, remote, "remote"));
  } catch (err) {
    throw new MaisterError(
      "CONFLICT",
      `git remote failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

// ADR-093 Workstream 6: git remote management primitives. `name` is validated
// against the SHARED remoteNameSchema (dotted/slashed allowed, no leading '-')
// — the same schema listRemotes/pushBranch validate, so a slashed remote added
// here never throws in those readers. `url` is scheme-validated by the caller
// (git-remotes.validateUrl) before reaching here; neither arg can be read as an
// option (name has no leading '-', url carries a scheme). Path-confined to the
// project repo (server-state). All git stderr is redacted (URLs carry creds).
export type RemoteMutateArgs = {
  projectRepoPath: string;
  name: string;
  url: string;
};

export async function remoteAdd(args: RemoteMutateArgs): Promise<void> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const name = validate(remoteNameSchema, args.name, "remote");

  log.info({ projectRepoPath: repo, remote: name }, "remoteAdd");

  try {
    await runGit(repo, ["remote", "add", name, args.url]);
  } catch (err) {
    const stderrText = errorText(err);

    if (stderrText.includes("already exists")) {
      throw new MaisterError("CONFLICT", `remote already exists: ${name}`, {
        cause: asError(err),
      });
    }

    throw new MaisterError(
      "CONFLICT",
      `git remote add failed: ${redactUrl(stderrText || asError(err).message)}`,
      { cause: asError(err) },
    );
  }
}

export async function remoteSetUrl(args: RemoteMutateArgs): Promise<void> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const name = validate(remoteNameSchema, args.name, "remote");

  log.info({ projectRepoPath: repo, remote: name }, "remoteSetUrl");

  try {
    await runGit(repo, ["remote", "set-url", name, args.url]);
  } catch (err) {
    const stderrText = errorText(err);

    if (stderrText.includes("No such remote")) {
      throw new MaisterError("PRECONDITION", `remote not found: ${name}`, {
        cause: asError(err),
      });
    }

    throw new MaisterError(
      "CONFLICT",
      `git remote set-url failed: ${redactUrl(stderrText || asError(err).message)}`,
      { cause: asError(err) },
    );
  }
}

export type RemoteNameArgs = {
  projectRepoPath: string;
  name: string;
};

export async function remoteRemove(args: RemoteNameArgs): Promise<void> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const name = validate(remoteNameSchema, args.name, "remote");

  log.info({ projectRepoPath: repo, remote: name }, "remoteRemove");

  try {
    await runGit(repo, ["remote", "remove", name]);
  } catch (err) {
    const stderrText = errorText(err);

    if (stderrText.includes("No such remote")) {
      log.debug(
        { projectRepoPath: repo, remote: name },
        "remoteRemove: missing — no-op",
      );

      return;
    }

    throw new MaisterError(
      "CONFLICT",
      `git remote remove failed: ${stderrText || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

export type RemoteUrlEntry = { name: string; url: string };

// `git remote -v` collapsed to one row per remote (the fetch URL). URLs are
// returned RAW (may carry creds) — the orchestrator redacts before display.
export async function listRemoteUrls(
  projectRepoPath: string,
): Promise<RemoteUrlEntry[]> {
  const repo = validate(absolutePathSchema, projectRepoPath, "projectRepoPath");

  log.debug({ projectRepoPath: repo }, "listRemoteUrls");

  try {
    await verifyCheckoutRoot((args) => runGit(repo, args));
    const { stdout, stderr } = await runGit(repo, ["remote", "-v"]);

    if (stderr)
      throw new SourceInspectionError("incomplete", "Incomplete remote list");
    const byName = new Map<string, string>();

    for (const line of stdout.split(/\r?\n/)) {
      const match = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);

      if (!match) continue;
      const [, name, url, kind] = match;

      if (kind === "fetch" || !byName.has(name)) byName.set(name, url);
    }

    return [...byName.entries()].map(([name, url]) => ({ name, url }));
  } catch (err) {
    throw inspectionFailure(err);
  }
}

// Single remote's URL (`git remote get-url`), RAW. null when the remote is
// absent — used by the origin DB-cache self-heal (reconcile).
export async function getRemoteUrl(
  args: RemoteNameArgs,
): Promise<string | null> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const name = validate(remoteNameSchema, args.name, "remote");

  return inspectRemoteUrl((args) => runGit(repo, args), name);
}

/**
 * Effective push URLs for a Git remote (`git remote get-url --push --all`),
 * resolving `remote.<name>.pushurl`, `remote.<name>.url`, and any configured
 * `url.<base>.pushInsteadOf` rewrites. Returns `[]` if the remote does not
 * exist. Callers binding publication authority must require an exact single
 * expected push endpoint rather than trusting the fetch URL alone (ADR-257 F04).
 */
export async function getRemotePushUrls(
  args: RemoteNameArgs,
): Promise<string[]> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const name = validate(remoteNameSchema, args.name, "remote");

  try {
    const { stdout } = await runGit(repo, [
      "remote",
      "get-url",
      "--push",
      "--all",
      "--end-of-options",
      name,
    ]);

    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch (err) {
    const stderrText = errorText(err);

    if (stderrText.includes("No such remote")) return [];

    throw new MaisterError(
      "CONFLICT",
      `git remote get-url --push --all ${name} failed: ${redactUrl(stderrText || asError(err).message)}`,
      { cause: asError(err) },
    );
  }
}

// `git fetch <remote>` — a NETWORK op via host-ambient auth (NETWORK_GIT_ENV,
// no token in argv). A failure is EXECUTOR_UNAVAILABLE (redacted); the
// orchestrator surfaces it as an advisory, nothing to roll back.
export async function fetchRemote(args: RemoteNameArgs): Promise<void> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const name = validate(remoteNameSchema, args.name, "remote");

  log.info({ projectRepoPath: repo, remote: name }, "fetchRemote");

  try {
    await execFileAsync(
      "git",
      ["-C", repo, "fetch", "--end-of-options", name],
      {
        signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
        maxBuffer: EXEC_MAX_BUFFER,
        env: NETWORK_GIT_ENV,
      },
    );
  } catch (err) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `git fetch ${name} failed: ${redactUrl(errorText(err) || asError(err).message)}`,
      { cause: asError(err) },
    );
  }
}

/** Pull the selected, checked-out branch without merges, rebases, or stashes. */
export async function pullRemote(
  args: RemoteNameArgs & { branch: string },
): Promise<void> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const name = validate(remoteNameSchema, args.name, "remote");
  const branch = validate(branchNameSchema, args.branch, "branch");

  await withRepoPromotionLock(repo, async () => {
    const checkedOutBranch = await currentBranchName(repo);

    if (checkedOutBranch !== branch) {
      throw new MaisterError(
        "PRECONDITION",
        "pull requires the selected branch to be checked out",
        {
          details: { reason: "branch_mismatch", branch, checkedOutBranch },
        },
      );
    }
    if ((await statusPorcelain({ worktreePath: repo })).trim()) {
      throw new MaisterError(
        "PRECONDITION",
        "commit or stash local changes before pulling",
        {
          details: { reason: "dirty_worktree" },
        },
      );
    }

    log.info({ projectRepoPath: repo, remote: name, branch }, "pullRemote");

    // `git pull --ff-only` IS `fetch` + `merge --ff-only`; running the two
    // steps separately is what makes the contract's 409/503 split structural.
    // WHICH STEP failed decides the code — the transport step (unreachable
    // remote / auth, retryable 503) vs the local fast-forward (divergence,
    // terminal 409) — instead of pattern-matching git's stderr, which is
    // translated and so encoded the operator's machine language, not the
    // failure. Splitting is behaviour-preserving: the explicit fetch updates
    // the remote-tracking ref exactly as the implicit one did.
    const pullFailure = (
      err: unknown,
      code: "EXECUTOR_UNAVAILABLE" | "CONFLICT",
    ): MaisterError => {
      const detail = redactUrl(errorText(err) || asError(err).message);

      log.warn(
        { projectRepoPath: repo, remote: name, branch, detail },
        "pull failed",
      );

      return new MaisterError(code, `git pull failed: ${detail}`, {
        cause: asError(err),
      });
    };

    try {
      await executeRepositoryGit(
        repo,
        ["fetch", "--end-of-options", name, branch],
        {
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: EXEC_MAX_BUFFER,
          env: NETWORK_GIT_ENV,
        },
      );
    } catch (err) {
      throw pullFailure(err, "EXECUTOR_UNAVAILABLE");
    }

    try {
      await executeRepositoryGit(
        repo,
        [
          "merge",
          "--ff-only",
          "--no-autostash",
          "--end-of-options",
          "FETCH_HEAD",
        ],
        {
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: EXEC_MAX_BUFFER,
          env: cLocaleGitEnv(),
        },
      );
    } catch (err) {
      // A timed-out merge is "we do not know", never a divergence verdict —
      // calling it terminal would tell an unattended caller not to retry.
      throw pullFailure(
        err,
        asError(err).name === "AbortError" || gitErrorFields(err)?.killed === true
          ? "EXECUTOR_UNAVAILABLE"
          : "CONFLICT",
      );
    }
  });
}

export type RemoteBranchHeadArgs = {
  projectRepoPath: string;
  remote: string;
  branch: string;
  repositoryDigest?: string;
};

export async function remoteBranchHead(
  args: RemoteBranchHeadArgs,
): Promise<string | null> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const remote = validate(remoteNameSchema, args.remote, "remote");
  const branch = validate(branchNameSchema, args.branch, "branch");

  log.debug({ projectRepoPath: repo, remote, branch }, "remoteBranchHead");
  const destination = args.repositoryDigest
    ? await reviewedDestination(repo, remote, args.repositoryDigest)
    : { name: remote, env: NETWORK_GIT_ENV };

  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", repo, "ls-remote", "--exit-code", "--heads", "--", destination.name, `refs/heads/${branch}`],
      {
        signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
        maxBuffer: EXEC_MAX_BUFFER,
        env: destination.env,
      },
    );
    const exact = stdout.split("\n").find((line) => line.endsWith(`\trefs/heads/${branch}`));

    if (!exact) return null;

    return validate(gitCommitSchema, exact.split("\t", 1)[0], "commit");
  } catch (err) {
    if (isGitMissingRef(err)) return null;

    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `git ls-remote ${remote} ${branch} failed: ${redactUrl(errorText(err) || asError(err).message)}`,
      { cause: asError(err) },
    );
  }
}

export async function isCommitAncestor(args: {
  projectRepoPath: string;
  ancestor: string;
  descendant: string;
}): Promise<boolean> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const ancestor = validate(gitCommitSchema, args.ancestor, "ancestor");
  const descendant = validate(gitCommitSchema, args.descendant, "descendant");

  try {
    await runGit(repo, ["merge-base", "--is-ancestor", ancestor, descendant]);

    return true;
  } catch (err) {
    const code = (err as { code?: unknown }).code;

    if (code === 1) return false;

    throw new MaisterError(
      "CONFLICT",
      `git merge-base --is-ancestor failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}
