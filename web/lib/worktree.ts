import "server-only";

import { execFile, spawn } from "node:child_process";
import {
  access as fsAccess,
  copyFile as fsCopyFile,
  mkdtemp as fsMkdtemp,
  realpath as fsRealpath,
  rm as fsRm,
  utimes as fsUtimes,
} from "node:fs/promises";
import { tmpdir as osTmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import pino from "pino";
import { z } from "zod";

import { disableGitPreviewFilters, isolatedGitPreviewObjects } from "../../runtime/git-preview-objects";
import {
  publicRepositoryTreePaths,
  repositoryTreeArgs,
  REPOSITORY_TREE_MAX_BYTES,
  boundedGitPreviewOutput,
  readGitChangePreview,
  readWitnessedGitSide,
  type WorkspaceChangePreview,
  type WorkspaceChangeSelection,
  type WorkspaceChangeSource,
  type WorkspacePreviewReason,
} from "../../runtime/workspace-change-preview";

import { branchNameSchema } from "@/lib/git-ref-names";
import { withRepositoryMutationFence } from "@/lib/project-config-persistence/repository-lock";
import {
  executeRepositoryGit,
  executeRepositoryGitBytes,
} from "@/lib/project-config-persistence/git-process";
import { tracePreparationOperation } from "@/lib/agents/preparation-trace";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  DELIVERY_PATHSPEC,
  type DeliveryDiffStat,
} from "@/lib/delivery-pathspec";
import {
  DELIVERY_HISTORY_NUL_GIT_FORMAT,
  parseTimestampedDeliveryHistory,
  summarizeDeliveryHistory,
} from "@/lib/delivery-history-core";
import { containmentAssert } from "@/lib/flows/graph/workspace-checkpoint";
import { inspectRemoteUrl, inspectionFailure, SourceInspectionError, verifyCheckoutRoot } from "@/lib/source-availability";
import { redactUrl } from "@/lib/repo-source";
import {
  installWorktreeProvenance,
  type MaisterProvenance,
} from "@/lib/worktree-provenance";
import {
  composeCommitMessage,
  parseMaisterTrailers,
} from "@/lib/worktree-provenance-core";

const execFileAsync = promisify(execFile);

// git's human-facing diagnostics are gettext-translated, and on macOS libintl
// falls back to the system language when LANG/LC_ALL are unset — so on a
// Russian-language host `git` reports "Не удалось прочитать из внешнего
// репозитория", not "Could not read from remote repository". Every call site
// that CLASSIFIES a failure by scanning that text (classifyGitError,
// isNonFastForwardPush, the "already exists"/"not found" matchers) would then
// silently key off the operator's machine language. Pinning LC_ALL is what
// makes the text a stable signal — same reason hasConflictMarkers forces it.
// Built per call, never snapshotted at module load: tests (and the config-persist
// route) set HOME / GIT_CONFIG_GLOBAL on process.env AFTER this module is
// imported, and a frozen copy would silently ignore them.
const cLocaleGitEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  LC_ALL: "C",
});

// Hardened env mirroring repo-source's network git: a missing credential helper
// or unknown host key fails fast (no interactive prompt) instead of blocking
// until the 60s timeout. Applied ONLY to the network push, not local git.
const NETWORK_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
  LC_ALL: "C",
};

const log = pino({
  name: "worktree",
  level: process.env.LOG_LEVEL ?? "info",
});

const GIT_TIMEOUT_MS = 60_000;
const GIT_KILL_GRACE_MS = 2_000;
const EXEC_MAX_BUFFER = 4 * 1024 * 1024;
const repoPromotionLocks = new Map<string, Promise<unknown>>();

const absolutePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (p) => path.isAbsolute(p) && !p.split(path.sep).includes(".."),
    "must be absolute with no '..' segments",
  );

// The rule lives in a client-safe module so the manifest schema can validate a
// public-branch template without importing this server-only one.
export { branchNameSchema };

const gitRefSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_./-]+$/, "ref must match /^[A-Za-z0-9_./-]+$/")
  .refine((r) => !r.startsWith("-"), "ref must not start with '-'")
  .refine((r) => !r.includes(".."), "ref must not contain '..'")
  .refine((r) => !r.includes("@{"), "ref must not contain '@{'")
  .refine((r) => !r.endsWith("/"), "ref must not end with '/'")
  .refine((r) => !r.endsWith(".lock"), "ref must not end with .lock");

const mergeBaseRefSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_./-]+$/, "ref must match /^[A-Za-z0-9_./-]+$/")
  .refine((r) => !r.includes(".."), "ref must not contain '..'")
  .refine((r) => !r.includes("@{"), "ref must not contain '@{'")
  .refine((r) => !r.endsWith("/"), "ref must not end with '/'")
  .refine((r) => !r.endsWith(".lock"), "ref must not end with .lock");

const gitCommitSchema = z
  .string()
  .min(7)
  .max(64)
  .regex(/^[0-9a-fA-F]+$/, "commit must be hex");

// M22 Phase 4a (ADR-053): a repo-relative path/dir reachable by the workbench
// file reader. `ref` is server-state, but path/dir is query-controlled and
// UNTRUSTED — this rejects traversal (`..`), absolute / leading-`/`, leading-`-`
// (option injection), and NUL before git is ever shelled. Git plumbing cannot
// leave the repo object DB, so this is the outer ring of double confinement.
export const repoRelPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((p) => !p.includes("\0"), "no NUL")
  .refine((p) => !p.startsWith("/"), "must be relative")
  .refine((p) => !p.startsWith("-"), "no leading dash")
  .refine((p) => !p.split("/").includes(".."), "no .. segment");

export const remoteNameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_./-]+$/, "remote must match /^[A-Za-z0-9_./-]+$/")
  .refine((r) => !r.startsWith("-"), "remote must not start with '-'");

export const DIFF_TRUNCATED_MARKER =
  "\n\n[maister: diff truncated — exceeded EXEC_MAX_BUFFER bound]\n";

function validate<T>(
  schema: z.ZodType<T>,
  value: unknown,
  fieldName: string,
): T {
  const parsed = schema.safeParse(value);

  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => i.message).join("; ");

    throw new MaisterError("PRECONDITION", `Invalid ${fieldName}: ${msg}`);
  }

  return parsed.data;
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

async function runGit(
  repo: string,
  args: readonly string[],
): Promise<{ stdout: string; stderr: string }> {
  return executeRepositoryGit(repo, args, {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: EXEC_MAX_BUFFER,
    env: cLocaleGitEnv(),
  });
}

async function withRepoPromotionLock<T>(
  repo: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = repoPromotionLocks.get(repo) ?? Promise.resolve();
  const guarded = () => withRepositoryMutationFence(repo, fn);
  const run = previous.then(guarded, guarded);
  let next: Promise<unknown>;

  next = run
    .catch(() => undefined)
    .finally(() => {
      if (repoPromotionLocks.get(repo) === next) {
        repoPromotionLocks.delete(repo);
      }
    });

  repoPromotionLocks.set(repo, next);

  return run;
}

function errorText(err: unknown): string {
  const e = err as NodeJS.ErrnoException & { stderr?: string };

  return (e.stderr ?? e.message ?? "").toString().trim();
}

export type AddWorktreeArgs = {
  projectRepoPath: string;
  branch: string;
  worktreePath: string;
  startPoint?: string;
  provenance?: MaisterProvenance;
};

export async function addWorktree(args: AddWorktreeArgs): Promise<void> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const br = validate(branchNameSchema, args.branch, "branch");
  const startPoint =
    args.startPoint === undefined
      ? undefined
      : validate(gitRefSchema, args.startPoint, "startPoint");

  log.info(
    { projectRepoPath: repo, branch: br, worktreePath: wt, startPoint },
    "addWorktree",
  );

  try {
    const gitArgs = ["worktree", "add", "-b", br, "--", wt];

    if (startPoint) gitArgs.push(startPoint);

    const { stdout, stderr } = await runGit(repo, gitArgs);

    log.debug({ stdout, stderr }, "addWorktree done");

    if (args.provenance) {
      try {
        await installWorktreeProvenance({
          worktreePath: wt,
          metadata: args.provenance,
        });
      } catch (error) {
        try {
          await runGit(repo, ["worktree", "remove", "--force", "--", wt]);
          await runGit(repo, ["branch", "-D", "--", br]);
        } catch (compensationError) {
          log.error(
            {
              branch: br,
              worktreePath: wt,
              error:
                compensationError instanceof Error
                  ? compensationError.message
                  : String(compensationError),
            },
            "failed to compensate worktree provenance installation",
          );
        }

        throw error;
      }
    }
  } catch (err) {
    if (err instanceof MaisterError) throw err;

    const stderrText = errorText(err);

    if (
      stderrText.includes("already exists") ||
      stderrText.includes("already used by worktree")
    ) {
      throw new MaisterError(
        "PRECONDITION",
        `worktree or branch already exists: ${stderrText.trim()}`,
        { cause: asError(err) },
      );
    }

    throw new MaisterError(
      "CONFLICT",
      `git worktree add failed: ${stderrText || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

export type AddDetachedWorktreeArgs = {
  projectRepoPath: string;
  worktreePath: string;
  committish: string;
};

// ADR-090 rework (workspace_ref): an EPHEMERAL read-only checkout at a
// resolved ref — detached HEAD, no branch created, never switching the
// user's checkout. Removed at the run's terminal choke point.
export async function addDetachedWorktree(
  args: AddDetachedWorktreeArgs,
): Promise<void> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const committish = validate(gitRefSchema, args.committish, "committish");

  log.info(
    { projectRepoPath: repo, worktreePath: wt, committish },
    "addDetachedWorktree",
  );

  try {
    const { stdout, stderr } = await tracePreparationOperation(
      "checkout.add_detached",
      () => runGit(repo, ["worktree", "add", "--detach", "--", wt, committish]),
    );

    log.debug({ stdout, stderr }, "addDetachedWorktree done");
  } catch (err) {
    const stderrText = errorText(err);

    if (
      stderrText.includes("already exists") ||
      stderrText.includes("already used by worktree")
    ) {
      throw new MaisterError(
        "PRECONDITION",
        `worktree path already exists: ${stderrText.trim()}`,
        { cause: asError(err) },
      );
    }

    throw new MaisterError(
      "CONFLICT",
      `git worktree add --detach failed: ${stderrText || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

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

      log.warn(
        {
          projectRepoPath: repo,
          baseRef,
          resolvedBaseRef: ref,
          baseCommit,
          gitExitCode: (err as { code?: unknown }).code,
          gitSignal: (err as { signal?: unknown }).signal,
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
    const exitCode = (err as { code?: unknown }).code;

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

export type DiffRunWorkspaceArgs = {
  projectRepoPath: string;
  baseCommit: string;
  branch: string;
};

export type DiffRunWorkspaceFileMetadata = {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  oldOid: string;
  newOid: string;
};

type RawDiffMetadata = {
  path: string;
  status: string;
  oldOid: string;
  newOid: string;
};

function parseDiffMetadataCount(value: string | undefined): number {
  if (value === undefined || value === "-") return 0;

  const parsed = Number(value);

  return Number.isFinite(parsed) ? parsed : 0;
}

function parseNumstat(
  stdout: string,
): Map<string, { additions: number; deletions: number }> {
  const result = new Map<string, { additions: number; deletions: number }>();
  const parts = stdout.split("\0").filter((part) => part.length > 0);

  for (let index = 0; index < parts.length; index += 1) {
    const record = parts[index];
    const fields = record.split("\t");
    const pathTail = fields.length >= 3 ? fields.slice(2).join("\t") : "";

    if (pathTail.length > 0) {
      result.set(pathTail, {
        additions: parseDiffMetadataCount(fields[0]),
        deletions: parseDiffMetadataCount(fields[1]),
      });
      continue;
    }

    if (fields.length >= 2 && parts[index + 1] && parts[index + 2]) {
      result.set(parts[index + 2], {
        additions: parseDiffMetadataCount(fields[0]),
        deletions: parseDiffMetadataCount(fields[1]),
      });
      index += 2;
    }
  }

  return result;
}

function parseRawDiff(stdout: string): RawDiffMetadata[] {
  const result: RawDiffMetadata[] = [];
  const parts = stdout.split("\0").filter((part) => part.length > 0);

  for (let index = 0; index < parts.length; index += 1) {
    const meta = parts[index];

    if (!meta.startsWith(":")) continue;

    const tokens = meta.split(" ");
    const statusToken = tokens[4] ?? "M";
    const status = statusToken.slice(0, 1);
    const oldOid = tokens[2] ?? "";
    const newOid = tokens[3] ?? "";
    const pathPartCount = status === "R" || status === "C" ? 2 : 1;
    const path =
      pathPartCount === 2
        ? (parts[index + 2] ?? parts[index + 1] ?? "")
        : (parts[index + 1] ?? "");

    if (path.length > 0) {
      result.push({ path, status, oldOid, newOid });
    }

    index += pathPartCount;
  }

  return result;
}

export async function diffRunWorkspaceFileMetadata(
  args: DiffRunWorkspaceArgs,
): Promise<DiffRunWorkspaceFileMetadata[]> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const baseCommit = validate(gitCommitSchema, args.baseCommit, "baseCommit");
  const branch = validate(branchNameSchema, args.branch, "branch");
  const range = `${baseCommit}..${branch}`;

  try {
    const [raw, numstat] = await Promise.all([
      runGit(repo, ["diff", "--raw", "--no-abbrev", "-z", range]),
      runGit(repo, ["diff", "--numstat", "-z", range]),
    ]);
    const countsByPath = parseNumstat(numstat.stdout);

    return parseRawDiff(raw.stdout).map((metadata) => {
      const counts = countsByPath.get(metadata.path);

      return {
        ...metadata,
        additions: counts?.additions ?? 0,
        deletions: counts?.deletions ?? 0,
      };
    });
  } catch (err) {
    throw new MaisterError(
      "CONFLICT",
      `git diff metadata failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

export async function diffRunWorkspace(
  args: DiffRunWorkspaceArgs,
): Promise<DiffResult> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const baseCommit = validate(gitCommitSchema, args.baseCommit, "baseCommit");
  const branch = validate(branchNameSchema, args.branch, "branch");
  const diffArgs = [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--end-of-options",
    `${baseCommit}..${branch}`,
  ];
  const label = "git diff";

  log.debug(
    { worktreePath: repo, baseRef: baseCommit, branch },
    "diffRunWorkspace",
  );

  // 2-dot: the literal stored-base -> branch tree delta. A 3-dot range diffs
  // from merge-base(base, branch), which under-reports the branch when its
  // history is rewritten off its stored base (rebase/reset). Matches the
  // documented contract (workbench.md) and the M18 review-panel `diffRange`.
  const result = await streamGitTruncatedTo(
    repo,
    diffArgs,
    EXEC_MAX_BUFFER,
    label,
    cLocaleGitEnv(),
  );

  if (result.truncated) {
    log.info(
      { worktreePath: repo, maxBuffer: EXEC_MAX_BUFFER, label },
      "diffRunWorkspace truncated — diff exceeded EXEC_MAX_BUFFER",
    );
  }

  return result;
}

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
        code: (error as NodeJS.ErrnoException).code,
        deliveredCommit: input.deliveredCommit,
        revertCommit: input.revertCommit,
      },
      "could not verify delivered commit reversal",
    );

    return false;
  }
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

  return withRepoPromotionLock(repo, async () => {
    const previousBranch = await currentBranch(repo);

    log.info(
      { projectRepoPath: repo, sourceBranch, targetBranch },
      "promoteLocalMerge acquired repo promotion lock",
    );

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
            "failed to restore previous branch after promoteLocalMerge",
          );
        }
      }
    }
  });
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

  return withRepoPromotionLock(repo, async () => {
    const previousBranch = await currentBranch(repo);

    log.info(
      { projectRepoPath: repo, sourceBranch, targetBranch, worktreePath },
      "promoteRebaseMerge acquired repo promotion lock",
    );

    try {
      await runGit(worktreePath, ["rebase", "--", targetBranch]);
      await runGit(repo, ["switch", "--", targetBranch]);
      await runGit(repo, ["merge", "--ff-only", "--", sourceBranch]);

      const { stdout } = await runGit(repo, ["rev-parse", "HEAD"]);

      return stdout.trim();
    } catch (err) {
      const conflicted = await promotionHasUnmergedFiles(worktreePath).finally(
        () => abortRebase(worktreePath),
      );

      throw new MaisterError(
        "CONFLICT",
        `git rebase/merge failed: ${errorText(err) || asError(err).message}`,
        {
          cause: asError(err),
          ...(conflicted ? { details: { reason: "rebase_conflict" } } : {}),
        },
      );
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
            "failed to restore previous branch after promoteRebaseMerge",
          );
        }
      }
    }
  });
}

export type PushBranchArgs = {
  projectRepoPath: string;
  remote: string;
  branch: string;
  // ADR-181 D4: the name the branch gets ON the remote (default: `branch`).
  // Always pushed as the refspec `refs/heads/<branch>:refs/heads/<remoteBranch>`,
  // so a run's internal branch can be published under a public name.
  remoteBranch?: string;
  force?: boolean;
  // ADR-181 D4 / ADR-141: with `force`, an EXPLICIT-SHA lease on the remote ref,
  // captured by the caller BEFORE the push (`null` = expect the ref absent).
  // Omitted, `force` falls back to the tracking-ref `--force-with-lease`.
  leaseSha?: string | null;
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
  const explicitLease = force && args.leaseSha !== undefined;
  const leaseSha =
    explicitLease && args.leaseSha !== null && args.leaseSha !== undefined
      ? validate(gitCommitSchema, args.leaseSha, "leaseSha")
      : null;
  const leaseArgs = explicitLease
    ? [`--force-with-lease=refs/heads/${remoteBranch}:${leaseSha ?? ""}`]
    : force
      ? ["--force-with-lease"]
      : [];
  const target =
    remoteBranch === branch
      ? `${remote} ${branch}`
      : `${remote} ${branch}:${remoteBranch}`;

  log.info(
    {
      projectRepoPath: repo,
      remote,
      branch,
      remoteBranch,
      force,
      leaseSha: explicitLease ? leaseSha : undefined,
      setUpstream: args.setUpstream === true,
    },
    "pushBranch",
  );

  try {
    const pushArgs = [
      "-C",
      repo,
      "push",
      ...leaseArgs,
      ...(args.setUpstream === true ? ["--set-upstream"] : []),
      "--end-of-options",
      remote,
      `refs/heads/${branch}:refs/heads/${remoteBranch}`,
    ];
    const { stdout, stderr } = await execFileAsync("git", pushArgs, {
      signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
      maxBuffer: EXEC_MAX_BUFFER,
      env: NETWORK_GIT_ENV,
    });

    log.debug({ stdout, stderr }, "pushBranch done");
  } catch (err) {
    // git stderr embeds the resolved remote URL mid-message, which may carry
    // `https://user:token@host/…` creds (validateUrl accepts cred-bearing
    // remotes). redactUrl scrubs them before the message reaches the client/log.
    const stderrText = errorText(err) || asError(err).message;
    const redacted = redactUrl(stderrText);

    // A tracking-ref lease (`force` without `leaseSha`) keeps its historical
    // transient classification; an explicit lease's rejection means the remote
    // moved off the SHA the caller saw — a conflict, like a non-fast-forward.
    if ((!force || explicitLease) && isNonFastForwardPush(stderrText)) {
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
    if (stderr) throw new SourceInspectionError("incomplete", "Incomplete remote list");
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
        asError(err).name === "AbortError" ||
          (err as { killed?: boolean }).killed
          ? "EXECUTOR_UNAVAILABLE"
          : "CONFLICT",
      );
    }
  });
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

// ADR-093 (persist-config): is this path a git work tree at all? Distinct from
// getDefaultBranch (never-throw) so the persist precondition can give a clear
// "not a git repo" message before the branch/clean-tree checks.
export async function isGitRepo(projectRepoPath: string): Promise<boolean> {
  const repo = validate(absolutePathSchema, projectRepoPath, "projectRepoPath");

  try {
    await runGit(repo, ["rev-parse", "--git-dir"]);

    return true;
  } catch {
    return false;
  }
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

// ADR-093 (persist-config idempotent reconcile): a tracked file's content at
// HEAD. null when HEAD is unborn or the file is not committed. Used to detect a
// prior persist that committed maister.yaml but crashed before the DB flip.
export async function showFileAtHead(
  projectRepoPath: string,
  file: string,
): Promise<string | null> {
  const repo = validate(absolutePathSchema, projectRepoPath, "projectRepoPath");
  const f = validate(repoRelPathSchema, file, "file");

  try {
    const { stdout } = await runGit(repo, ["show", `HEAD:${f}`]);

    return stdout;
  } catch {
    return null;
  }
}

// Read a single git config value (any scope). null when unset (exit 1) so the
// caller can default rather than let `git commit` fail.
async function gitConfigValue(
  repo: string,
  key: "user.name" | "user.email",
): Promise<string | null> {
  try {
    const { stdout } = await runGit(repo, ["config", "--get", key]);
    const value = stdout.trim();

    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

// ADR-093: per-field `-c user.*` default args for `git commit` when the host git
// author is unset — a configured host name/email is never overridden, only the
// missing field is defaulted. Without this a `git commit` on a host (or CI
// runner) with no global identity fails with "empty ident name not allowed".
// Shared by commitFile, snapshotDirtyWorktree, and squashRunBranch.
async function commitIdentityArgs(repo: string): Promise<string[]> {
  const [name, email] = await Promise.all([
    gitConfigValue(repo, "user.name"),
    gitConfigValue(repo, "user.email"),
  ]);
  const identityArgs: string[] = [];

  if (!name) identityArgs.push("-c", "user.name=maister");
  if (!email) identityArgs.push("-c", "user.email=noreply@maister.local");

  return identityArgs;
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

function isGitMissingRef(err: unknown): boolean {
  const e = err as NodeJS.ErrnoException & { code?: number };

  return e.code === 1 || e.code === 2;
}

export type LocalBranchExistsArgs = {
  projectRepoPath: string;
  branch: string;
};

export async function localBranchExists(
  args: LocalBranchExistsArgs,
): Promise<boolean> {
  return (await localBranchHead(args)) !== null;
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

export type RemoteBranchExistsArgs = {
  projectRepoPath: string;
  remote: string;
  branch: string;
};

export async function remoteBranchExists(
  args: RemoteBranchExistsArgs,
): Promise<boolean> {
  return (await remoteBranchHead(args)) !== null;
}

export type RemoteBranchHeadArgs = {
  projectRepoPath: string;
  remote: string;
  branch: string;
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

  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", repo, "ls-remote", "--exit-code", "--heads", remote, branch],
      {
        signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
        maxBuffer: EXEC_MAX_BUFFER,
        env: NETWORK_GIT_ENV,
      },
    );
    const [commit] = stdout.trim().split(/\s+/, 1);

    return validate(gitCommitSchema, commit, "commit");
  } catch (err) {
    if (isGitMissingRef(err)) return null;

    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `git ls-remote ${remote} ${branch} failed: ${redactUrl(errorText(err) || asError(err).message)}`,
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

async function currentBranch(repo: string): Promise<string | null> {
  try {
    const { stdout } = await runGit(repo, [
      "rev-parse",
      "--abbrev-ref",
      "HEAD",
    ]);
    const branch = stdout.trim();

    return branch === "HEAD" ? null : branch;
  } catch {
    return null;
  }
}

async function abortMerge(repo: string): Promise<void> {
  try {
    await runGit(repo, ["merge", "--abort"]);
  } catch {
    // No merge in progress, or abort itself failed. The original merge error
    // remains the actionable one for the caller.
  }
}

async function abortRebase(repo: string): Promise<void> {
  try {
    await runGit(repo, ["rebase", "--abort"]);
  } catch {
    // No rebase in progress, or abort itself failed. The original rebase error
    // remains the actionable one for the caller.
  }
}

export type RemoveWorktreeArgs = {
  projectRepoPath: string;
  worktreePath: string;
  force?: boolean;
};

// ADR-157: after removing a context mount from a SIBLING repo, prune that repo's
// stale worktree registrations. Best-effort by contract — the caller treats a
// failure as "the GC backstop will get it", so this never throws.
export async function pruneWorktrees(projectRepoPath: string): Promise<void> {
  const repo = validate(absolutePathSchema, projectRepoPath, "projectRepoPath");

  try {
    const { stdout, stderr } = await execFileAsync(
      "git",
      ["-C", repo, "worktree", "prune"],
      {
        signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
        maxBuffer: EXEC_MAX_BUFFER,
      },
    );

    log.debug({ projectRepoPath: repo, stdout, stderr }, "pruneWorktrees done");
  } catch (err) {
    log.warn(
      {
        projectRepoPath: repo,
        error: err instanceof Error ? err.message : String(err),
      },
      "pruneWorktrees failed",
    );
  }
}

export async function removeWorktree(args: RemoveWorktreeArgs): Promise<void> {
  const repo = validate(
    absolutePathSchema,
    args.projectRepoPath,
    "projectRepoPath",
  );
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");

  const cmdArgs = ["worktree", "remove"];

  if (args.force) cmdArgs.push("--force");
  cmdArgs.push(wt);

  log.info(
    { projectRepoPath: repo, worktreePath: wt, force: !!args.force },
    "removeWorktree",
  );

  try {
    const { stdout, stderr } = await tracePreparationOperation(
      "checkout.remove",
      () => runGit(repo, cmdArgs),
    );

    log.debug({ stdout, stderr }, "removeWorktree done");
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string };
    const stderrText = (e.stderr ?? e.message ?? "").toString();

    if (
      stderrText.includes("is not a working tree") ||
      stderrText.includes("not a valid path")
    ) {
      log.debug({ stderrText }, "removeWorktree: missing — no-op");

      return;
    }

    throw new MaisterError(
      "CONFLICT",
      `git worktree remove failed: ${stderrText.trim() || e.message}`,
      { cause: asError(err) },
    );
  }
}

export type RemoveOwnedWorktreeArgs = RemoveWorktreeArgs & {
  allowedRoot: string;
};

export async function removeOwnedWorktree(
  args: RemoveOwnedWorktreeArgs,
): Promise<void> {
  const allowedRoot = validate(
    absolutePathSchema,
    args.allowedRoot,
    "allowedRoot",
  );
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const relative = path.relative(allowedRoot, wt);

  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new MaisterError(
      "PRECONDITION",
      `worktreePath is outside allowed root: ${wt}`,
    );
  }

  await removeWorktree(args);
}

export type WorktreeInfo = {
  path: string;
  branch: string | null;
  head: string | null;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
};

function parsePorcelain(out: string): WorktreeInfo[] {
  const result: WorktreeInfo[] = [];
  let current: Partial<WorktreeInfo> = {};

  for (const rawLine of out.split("\n")) {
    const line = rawLine.trimEnd();

    if (line === "") {
      if (current.path) {
        result.push({
          path: current.path,
          branch: current.branch ?? null,
          head: current.head ?? null,
          bare: current.bare ?? false,
          locked: current.locked ?? false,
          prunable: current.prunable ?? false,
        });
      }
      current = {};
      continue;
    }
    if (line.startsWith("worktree ")) {
      current.path = line.slice("worktree ".length);
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length);
    } else if (line === "bare") {
      current.bare = true;
    } else if (line === "detached") {
      current.branch = null;
    } else if (line === "locked" || line.startsWith("locked ")) {
      current.locked = true;
    } else if (line === "prunable" || line.startsWith("prunable ")) {
      current.prunable = true;
    }
  }

  if (current.path) {
    result.push({
      path: current.path,
      branch: current.branch ?? null,
      head: current.head ?? null,
      bare: current.bare ?? false,
      locked: current.locked ?? false,
      prunable: current.prunable ?? false,
    });
  }

  return result;
}

export async function listWorktrees(
  projectRepoPath: string,
): Promise<WorktreeInfo[]> {
  const repo = validate(absolutePathSchema, projectRepoPath, "projectRepoPath");

  log.debug({ projectRepoPath: repo }, "listWorktrees");

  try {
    const { stdout } = await runGit(repo, ["worktree", "list", "--porcelain"]);

    return parsePorcelain(stdout);
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string };

    throw new MaisterError(
      "CONFLICT",
      `git worktree list failed: ${(e.stderr ?? e.message).toString().trim()}`,
      { cause: asError(err) },
    );
  }
}

export type LogRangeArgs = {
  worktreePath: string;
  baseRef: string;
  branch: string;
};

export async function logRange(args: LogRangeArgs): Promise<string> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const base = validate(gitRefSchema, args.baseRef, "baseRef");
  const br = validate(branchNameSchema, args.branch, "branch");

  log.debug({ worktreePath: wt, baseRef: base, branch: br }, "logRange");

  try {
    const { stdout } = await runGit(wt, [
      "log",
      "--oneline",
      "--no-color",
      "--end-of-options",
      `${base}..${br}`,
    ]);

    const commitCount = stdout.split("\n").filter((l) => l.length > 0).length;

    log.info({ worktreePath: wt, commitCount }, "logRange done");

    return stdout;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string };

    throw new MaisterError(
      "CONFLICT",
      `git log ${base}..${br} failed: ${(e.stderr ?? e.message).toString().trim()}`,
      { cause: asError(err) },
    );
  }
}

export type DiffRangeArgs = {
  worktreePath: string;
  baseRef: string;
  branch: string;
};

// A diff plus whether it was cut at EXEC_MAX_BUFFER. `truncated` is the
// structured signal a partial diff carries instead of an in-band marker, so a
// promotion/review surface can block on it rather than silently render a prefix.
export type DiffResult = { text: string; truncated: boolean };

function prepareDiffRange(args: DiffRangeArgs) {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const base = validate(gitRefSchema, args.baseRef, "baseRef");
  const br = validate(branchNameSchema, args.branch, "branch");
  const diffArgs = [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--end-of-options",
    `${base}..${br}`,
  ];

  return { wt, base, br, diffArgs };
}

export async function diffRange(args: DiffRangeArgs): Promise<DiffResult> {
  const { wt, base, br, diffArgs } = prepareDiffRange(args);
  const label = `git diff ${base}..${br}`;

  log.debug({ worktreePath: wt, baseRef: base, branch: br }, "diffRange");

  const result = await streamGitTruncatedTo(
    wt,
    diffArgs,
    EXEC_MAX_BUFFER,
    label,
    cLocaleGitEnv(),
  );

  if (result.truncated) {
    log.info(
      { worktreePath: wt, maxBuffer: EXEC_MAX_BUFFER, label },
      "diffRange truncated — diff exceeded EXEC_MAX_BUFFER",
    );
  }

  return result;
}

export async function diffRangeBounded(
  args: DiffRangeArgs,
  maxBytes: number,
): Promise<DiffResult> {
  const { wt, base, br, diffArgs } = prepareDiffRange(args);

  return streamGitTruncatedTo(
    wt,
    diffArgs,
    maxBytes,
    `git diff ${base}..${br}`,
    cLocaleGitEnv(),
  );
}

// Streams a git command's stdout, stopping (SIGKILL) once `maxBytes` is
// exceeded so an oversized output never buffers unbounded or re-spawns git.
// UTF-8-safe via a streaming TextDecoder. Returns `{ text, truncated }` without
// an in-band marker (the caller's `truncated` flag carries that signal). Shared
// by the diff readers (bound = EXEC_MAX_BUFFER) and bounded prompt-injection
// reads (ADR-120 Codex #2).
async function streamGitTruncatedTo(
  repo: string,
  args: readonly string[],
  maxBytes: number,
  label: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ text: string; truncated: boolean }> {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new MaisterError(
      "CONFIG",
      `${label}: maxBytes must be a non-negative finite number`,
    );
  }

  return await new Promise<{ text: string; truncated: boolean }>(
    (resolve, reject) => {
      const child = spawn("git", ["-C", repo, ...args], {
        env: env ?? process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let bytes = 0;
      let text = "";
      let stderr = "";
      const decoder = new TextDecoder();
      // We hit the byte bound and SIGKILLed the child ON PURPOSE — the resulting
      // non-zero/`SIGKILL` close is a truncation SUCCESS, not a git failure.
      let truncated = false;
      let timedOut = false;
      let exited = false;
      let settled = false;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
      let killGraceTimer: ReturnType<typeof setTimeout> | null = null;

      const clearTimers = () => {
        if (timeoutTimer !== null) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (killGraceTimer !== null) {
          clearTimeout(killGraceTimer);
          killGraceTimer = null;
        }
      };

      // Escalate SIGTERM → grace → SIGKILL and wait for `close` before
      // rejecting so temp-index cleanup never races a still-exiting git child.
      timeoutTimer = setTimeout(() => {
        if (exited || truncated) return;
        timedOut = true;
        child.kill("SIGTERM");
        killGraceTimer = setTimeout(() => {
          if (!exited) {
            child.kill("SIGKILL");
          }
        }, GIT_KILL_GRACE_MS);
      }, GIT_TIMEOUT_MS);

      child.stdout.on("data", (chunk: Buffer) => {
        if (truncated || timedOut) return;
        const remaining = maxBytes - bytes;

        if (chunk.length > remaining) {
          text += decoder.decode(chunk.subarray(0, remaining), {
            stream: true,
          });
          truncated = true;
          clearTimers();
          child.kill("SIGKILL");

          return;
        }
        text += decoder.decode(chunk, { stream: true });
        bytes += chunk.length;
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        // Bounded — enough to surface a git error message without unbounded growth.
        if (stderr.length < 8192) stderr += chunk.toString();
      });

      child.on("exit", () => {
        exited = true;
        clearTimers();
      });

      child.on("error", (err) => {
        exited = true;
        clearTimers();
        if (settled) return;
        settled = true;
        reject(
          new MaisterError("CONFLICT", `${label} failed: ${err.message}`, {
            cause: asError(err),
          }),
        );
      });

      // Resolve/reject only after the process fully closes, and branch on the
      // exit status — a genuine git failure (bad ref, corrupt repo) writes stderr
      // and exits non-zero WITHOUT us killing it, and MUST surface as CONFLICT
      // rather than a silent empty result (Codex finding).
      child.on("close", (code, signal) => {
        exited = true;
        clearTimers();
        if (settled) return;
        settled = true;

        if (timedOut) {
          reject(
            new MaisterError(
              "CONFLICT",
              `${label} timed out after ${GIT_TIMEOUT_MS}ms`,
            ),
          );

          return;
        }
        if (truncated) {
          resolve({ text, truncated: true });

          return;
        }
        if (code === 0) {
          resolve({ text: text + decoder.decode(), truncated: false });

          return;
        }
        reject(
          new MaisterError(
            "CONFLICT",
            `${label} failed: ${(
              stderr || `exited with ${code ?? signal ?? "unknown"}`
            ).trim()}`,
          ),
        );
      });
    },
  );
}

// ADR-120 (Codex #2): a git-log read bounded to `maxBytes` for prompt injection —
// streams `git log` and TRUNCATES at the bound instead of throwing on overflow
// (unlike `logRange`, which caps the child buffer at EXEC_MAX_BUFFER and throws
// `CONFLICT` when exceeded). The uncapped `logRange` stays for the payload route.
export async function logRangeBounded(
  args: LogRangeArgs,
  maxBytes: number,
): Promise<DiffResult> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const base = validate(gitRefSchema, args.baseRef, "baseRef");
  const br = validate(branchNameSchema, args.branch, "branch");

  log.debug(
    { worktreePath: wt, baseRef: base, branch: br, maxBytes },
    "logRangeBounded",
  );

  return streamGitTruncatedTo(
    wt,
    ["log", "--oneline", "--no-color", "--end-of-options", `${base}..${br}`],
    maxBytes,
    `git log ${base}..${br}`,
    cLocaleGitEnv(),
  );
}

// M30 (ADR-082, `uncommitted` diff scope): HEAD vs working tree, with
// untracked files rendered as additions, WITHOUT ever mutating the real
// index. Mechanism: copy the worktree's real index file to a temp
// GIT_INDEX_FILE, run `git add -N .` (intent-to-add for untracked; respects
// .gitignore) against the COPY, then `git diff HEAD` under the copy. A bare
// `git add -N` against the real index would flip untracked files to
// intent-to-add and corrupt `git status` for every other consumer.
export type WorkingTreeDiffResult = DiffResult & {
  nameStatus: DiffFileEntry[];
};

// A COPY of the worktree's real index, for commands that must stage without
// touching what the operator staged (the working-tree diff, the ADR-181 rescue).
async function withTempIndexCopy<T>(
  worktreePath: string,
  fn: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  const tmpDir = await fsMkdtemp(path.join(osTmpdir(), "maister-wtdiff-"));
  const tmpIndex = path.join(tmpDir, "index");

  try {
    let indexPathRaw: string;

    try {
      ({ stdout: indexPathRaw } = await executeRepositoryGit(
        worktreePath,
        ["rev-parse", "--git-path", "index"],
        {
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: EXEC_MAX_BUFFER,
          env: cLocaleGitEnv(),
        },
      ));
    } catch (err) {
      // Typed like every sibling git read: a vanished worktree (ADR-181's
      // `worktree-gone`) must not surface as a raw failure a page rethrows.
      throw new MaisterError(
        "CONFLICT",
        `git rev-parse --git-path index failed: ${errorText(err) || asError(err).message}`,
        { cause: asError(err) },
      );
    }
    const realIndex = path.isAbsolute(indexPathRaw.trim())
      ? indexPathRaw.trim()
      : path.join(worktreePath, indexPathRaw.trim());

    try {
      await fsCopyFile(realIndex, tmpIndex);
    } catch {
      // A repo with no index yet (fresh) — the temp index starts empty.
    }

    return await fn({ ...process.env, GIT_INDEX_FILE: tmpIndex });
  } finally {
    await fsRm(tmpDir, { recursive: true, force: true });
  }
}

async function withIntentToAddTempIndex<T>(
  worktreePath: string,
  fn: (env: NodeJS.ProcessEnv) => Promise<T>,
): Promise<T> {
  return withTempIndexCopy(worktreePath, async (env) => {
    const gitEnv = { ...env, LC_ALL: "C" };

    try {
      await execFileAsync("git", ["-C", worktreePath, "add", "-N", "."], {
        signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
        maxBuffer: EXEC_MAX_BUFFER,
        env: gitEnv,
      });
    } catch (err) {
      throw new MaisterError(
        "CONFLICT",
        `git add -N . failed: ${errorText(err) || asError(err).message}`,
        { cause: asError(err) },
      );
    }

    return await fn(gitEnv);
  });
}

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

export async function readLocalWorktreeChangePreview(input: LocalWorktreeSnapshot & {
  selection: WorkspaceChangeSelection;
}): Promise<WorkspaceChangePreview> {
  return readLocalWorktreeSnapshot(input, input.selection.includeIndexWitness === true,
    (source) => readGitChangePreview(source, input.selection));
}

export async function readLocalWorktreeMedia(input: LocalWorktreeSnapshot & {
  selection: Parameters<typeof readWitnessedGitSide>[1];
}): Promise<Buffer> {
  return readLocalWorktreeSnapshot(input, input.selection.side === "index",
    (source) => readWitnessedGitSide(source, input.selection));
}

async function readLocalWorktreeSnapshot<T>(
  input: LocalWorktreeSnapshot,
  includeIndex: boolean,
  read: (source: WorkspaceChangeSource) => Promise<T>,
): Promise<T> {
  return withLocalWorkspacePreview(input, async ({ wt, execute, output, fail }) => {
    const head = await output(wt, ["rev-parse", "--verify", "HEAD"]);
    const repositoryObjects = await output(wt, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
    const disabledFilters = disableGitPreviewFilters(
      await execute(wt, ["config", "--null", "--list", "--name-only"], 65536),
    );
    const result = await withTempIndexCopy(wt, async (env) => {
      const index = env.GIT_INDEX_FILE;

      if (!index) return fail("stale_source");
      const previewEnv = { ...env, ...await isolatedGitPreviewObjects(index, repositoryObjects) };
      const writeTree = async (): Promise<string> =>
        (await execute(wt, ["write-tree"], 8192, previewEnv)).toString("utf8").trim();
      await fsUtimes(index, 1, 1);
      const indexTree = includeIndex ? await writeTree() : undefined;
      await execute(wt, ["add", "-A", "--", "."], 8192, previewEnv, disabledFilters);
      const tree = await writeTree();

      return read({
        workspaceId: input.workspaceId,
        identity: [head],
        base: input.base,
        tree,
        indexTree,
        fail,
        git: (args, max) =>
          boundedGitPreviewOutput(() => execute(wt, args, max + 1, previewEnv), max),
      });
    });

    if ((await output(wt, ["rev-parse", "--verify", "HEAD"])) !== head)
      return fail("stale_source");

    return result;
  });
}

/** Read the committed side of a legacy Flow's Run diff, independent of its live checkout. */
export async function readLocalCommittedWorkspace<T>(
  input: LocalWorktreeSnapshot & { branch: string },
  read: (source: WorkspaceChangeSource) => Promise<T>,
): Promise<T> {
  const branch = validate(branchNameSchema, input.branch, "branch");

  return withLocalWorkspacePreview(input, async ({ wt, execute, output, fail }) => {
    const rev = ["rev-parse", "--verify", "--end-of-options", `refs/heads/${branch}^{commit}`];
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
  });
}

type LocalWorkspacePreview = {
  wt: string;
  execute: (
    repo: string, args: readonly string[], max: number,
    env?: NodeJS.ProcessEnv, config?: readonly string[],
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
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return fail("workspace_released");

    return fail("stale_source");
  }
}

export async function diffWorkingTree(
  worktreePath: string,
  baseRef: string = "HEAD",
): Promise<WorkingTreeDiffResult> {
  const wt = validate(absolutePathSchema, worktreePath, "worktreePath");
  const base =
    baseRef === "HEAD" ? "HEAD" : validate(gitRefSchema, baseRef, "baseRef");

  log.debug({ worktreePath: wt, baseRef: base }, "diffWorkingTree");

  return await withIntentToAddTempIndex(wt, async (env) => {
    const gitEnv = { ...env, LC_ALL: "C" };
    const diffArgs = [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--end-of-options",
      base,
    ];
    const label = `git diff ${base}`;
    const { text, truncated } = await streamGitTruncatedTo(
      wt,
      diffArgs,
      EXEC_MAX_BUFFER,
      label,
      gitEnv,
    );

    if (truncated) {
      log.info(
        { worktreePath: wt, maxBuffer: EXEC_MAX_BUFFER, label },
        "diffWorkingTree truncated — diff exceeded EXEC_MAX_BUFFER",
      );
    }

    let nameStatusRaw: string;

    try {
      ({ stdout: nameStatusRaw } = await execFileAsync(
        "git",
        [
          "-C",
          wt,
          "diff",
          "--name-status",
          "-z",
          "--find-renames",
          "--no-color",
          "--end-of-options",
          base,
        ],
        {
          signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
          maxBuffer: EXEC_MAX_BUFFER,
          env: gitEnv,
        },
      ));
    } catch (err) {
      if (err instanceof MaisterError) throw err;
      throw new MaisterError(
        "CONFLICT",
        `git diff --name-status ${base} failed: ${errorText(err) || asError(err).message}`,
        { cause: asError(err) },
      );
    }
    const nameStatus = parseNameStatusZOutput(nameStatusRaw);

    return { text, truncated, nameStatus };
  });
}

export interface DiffFileEntry {
  path: string;
  status: string;
  oldPath?: string;
}

export interface DiffChangeStatEntry extends DiffFileEntry {
  additions: number;
  deletions: number;
  binary: boolean;
}

export type DiffNameStatusArgs = {
  worktreePath: string;
  baseRef: string;
  branch: string;
};

function splitNulTerminated(stdout: string): string[] {
  if (stdout.length === 0) return [];

  const parts = stdout.split("\0");

  if (parts.length > 0 && parts[parts.length - 1] === "") {
    parts.pop();
  }

  return parts;
}

function parseNameStatusZOutput(stdout: string): DiffFileEntry[] {
  const parts = splitNulTerminated(stdout);
  const entries: DiffFileEntry[] = [];

  for (let index = 0; index < parts.length;) {
    const statusRaw = parts[index];

    if (statusRaw.length === 0) {
      index += 1;
      continue;
    }

    const status = statusRaw.charAt(0);

    if (status === "R" || status === "C") {
      const oldPath = parts[index + 1];
      const filePath = parts[index + 2];

      if (!oldPath || !filePath) {
        throw new MaisterError(
          "CONFLICT",
          `git diff --name-status -z returned an invalid rename row: ${JSON.stringify(statusRaw)}`,
        );
      }

      entries.push({ path: filePath, status, oldPath });
      index += 3;
      continue;
    }

    const filePath = parts[index + 1];

    if (!filePath) {
      throw new MaisterError(
        "CONFLICT",
        `git diff --name-status -z returned an invalid row: ${JSON.stringify(statusRaw)}`,
      );
    }

    entries.push({ path: filePath, status });
    index += 2;
  }

  return entries;
}

type ParsedNumstatEntry = {
  path: string;
  oldPath?: string;
  additions: number;
  deletions: number;
  binary: boolean;
};

function parseNumstatCount(raw: string, line: string): number {
  if (raw === "-") return 0;

  const parsed = Number.parseInt(raw, 10);

  if (Number.isNaN(parsed)) {
    throw new MaisterError(
      "CONFLICT",
      `git diff --numstat returned an invalid count: ${JSON.stringify(line)}`,
    );
  }

  return parsed;
}

function parseNumstatZOutput(stdout: string): Map<string, ParsedNumstatEntry> {
  const parts = splitNulTerminated(stdout);
  const entries = new Map<string, ParsedNumstatEntry>();

  for (let index = 0; index < parts.length; index += 1) {
    const record = parts[index];

    if (record.length === 0) continue;

    const fields = record.split("\t");
    const additionsRaw = fields[0];
    const deletionsRaw = fields[1];

    if (!additionsRaw || !deletionsRaw || fields.length < 3) {
      throw new MaisterError(
        "CONFLICT",
        `git diff --numstat -z returned an invalid row: ${JSON.stringify(record)}`,
      );
    }

    const binary = additionsRaw === "-" || deletionsRaw === "-";
    const additions = parseNumstatCount(additionsRaw, record);
    const deletions = parseNumstatCount(deletionsRaw, record);
    const pathTail = fields.slice(2).join("\t");

    if (pathTail.length > 0) {
      const entry: ParsedNumstatEntry = {
        path: pathTail,
        additions,
        deletions,
        binary,
      };

      entries.set(entry.path, entry);
      continue;
    }

    const oldPath = parts[index + 1];
    const filePath = parts[index + 2];

    if (!oldPath || !filePath) {
      throw new MaisterError(
        "CONFLICT",
        `git diff --numstat -z returned an invalid rename row: ${JSON.stringify(record)}`,
      );
    }

    const entry: ParsedNumstatEntry = {
      path: filePath,
      oldPath,
      additions,
      deletions,
      binary,
    };

    entries.set(entry.path, entry);
    entries.set(oldPath, entry);
    index += 2;
  }

  return entries;
}

function combineNameStatusWithNumstat(
  nameStatus: DiffFileEntry[],
  numstatByPath: Map<string, ParsedNumstatEntry>,
): DiffChangeStatEntry[] {
  return nameStatus.map((entry) => {
    const stats =
      numstatByPath.get(entry.path) ??
      (entry.oldPath ? numstatByPath.get(entry.oldPath) : undefined);

    return {
      ...entry,
      additions: stats?.additions ?? 0,
      deletions: stats?.deletions ?? 0,
      binary: stats?.binary ?? false,
    };
  });
}

// M22 Phase 5 (T5.1): the changed-files summary for the workbench diff. 2-dot
// (`base..branch`) to match diffRunWorkspace's literal stored-base -> branch tree
// delta so the file list lines up with the rendered diff (and with the M18
// review-panel `diffRange`). Uses `-z --find-renames` so git emits literal
// NUL-delimited UTF-8 paths without C-quoting or brace abbreviation.
export async function diffNameStatus(
  args: DiffNameStatusArgs,
): Promise<DiffFileEntry[]> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const base = validate(gitRefSchema, args.baseRef, "baseRef");
  const br = validate(branchNameSchema, args.branch, "branch");

  log.debug({ worktreePath: wt, baseRef: base, branch: br }, "diffNameStatus");

  try {
    const { stdout } = await runGit(wt, [
      "diff",
      "--name-status",
      "-z",
      "--find-renames",
      "--no-color",
      "--end-of-options",
      `${base}..${br}`,
    ]);

    return parseNameStatusZOutput(stdout);
  } catch (err) {
    if (err instanceof MaisterError) throw err;
    const e = err as NodeJS.ErrnoException & { stderr?: string };

    throw new MaisterError(
      "CONFLICT",
      `git diff --name-status ${base}..${br} failed: ${(e.stderr ?? e.message).toString().trim()}`,
      { cause: asError(err) },
    );
  }
}

export async function diffChangeStats(
  args: DiffNameStatusArgs,
): Promise<DiffChangeStatEntry[]> {
  const wt = validate(absolutePathSchema, args.worktreePath, "worktreePath");
  const base = validate(gitRefSchema, args.baseRef, "baseRef");
  const br = validate(branchNameSchema, args.branch, "branch");

  log.debug({ worktreePath: wt, baseRef: base, branch: br }, "diffChangeStats");

  try {
    const [nameStatus, { stdout: numstatRaw }] = await Promise.all([
      diffNameStatus({ worktreePath: wt, baseRef: base, branch: br }),
      runGit(wt, [
        "diff",
        "--numstat",
        "-z",
        "--find-renames",
        "--no-color",
        "--end-of-options",
        `${base}..${br}`,
      ]),
    ]);

    return combineNameStatusWithNumstat(
      nameStatus,
      parseNumstatZOutput(numstatRaw),
    );
  } catch (err) {
    if (err instanceof MaisterError) throw err;
    const e = err as NodeJS.ErrnoException & { stderr?: string };

    throw new MaisterError(
      "CONFLICT",
      `git diff --numstat ${base}..${br} failed: ${(e.stderr ?? e.message).toString().trim()}`,
      { cause: asError(err) },
    );
  }
}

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

// HEAD-vs-working-tree change stats (untracked rendered as additions). Pass
// `baseRef` to diff an arbitrary commit → working tree instead of HEAD — used
// by the scratch inspector to show base→worktree changes (committed +
// uncommitted + untracked) since a scratch agent edits files without
// committing, so the commit-range `base..branch` diff would be empty.
export async function diffWorkingTreeChangeStats(
  worktreePath: string,
  baseRef: string = "HEAD",
): Promise<DiffChangeStatEntry[]> {
  const wt = validate(absolutePathSchema, worktreePath, "worktreePath");
  const base =
    baseRef === "HEAD" ? "HEAD" : validate(gitRefSchema, baseRef, "baseRef");

  log.debug({ worktreePath: wt, baseRef: base }, "diffWorkingTreeChangeStats");

  return await withIntentToAddTempIndex(wt, async (env) => {
    const gitEnv = { ...env, LC_ALL: "C" };

    try {
      const [nameStatusResult, numstatResult] = await Promise.all([
        execFileAsync(
          "git",
          [
            "-C",
            wt,
            "diff",
            "--name-status",
            "-z",
            "--find-renames",
            "--no-color",
            "--end-of-options",
            base,
          ],
          {
            signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
            maxBuffer: EXEC_MAX_BUFFER,
            env: gitEnv,
          },
        ),
        execFileAsync(
          "git",
          [
            "-C",
            wt,
            "diff",
            "--numstat",
            "-z",
            "--find-renames",
            "--no-color",
            "--end-of-options",
            base,
          ],
          {
            signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
            maxBuffer: EXEC_MAX_BUFFER,
            env: gitEnv,
          },
        ),
      ]);

      return combineNameStatusWithNumstat(
        parseNameStatusZOutput(nameStatusResult.stdout),
        parseNumstatZOutput(numstatResult.stdout),
      );
    } catch (err) {
      if (err instanceof MaisterError) throw err;
      const e = err as NodeJS.ErrnoException & { stderr?: string };

      throw new MaisterError(
        "CONFLICT",
        `git diff --numstat ${base} failed: ${(e.stderr ?? e.message).toString().trim()}`,
        { cause: asError(err) },
      );
    }
  });
}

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
    const e = err as NodeJS.ErrnoException & { stderr?: string };

    throw new MaisterError(
      "CONFLICT",
      `git status failed: ${(e.stderr ?? e.message).toString().trim()}`,
      { cause: asError(err) },
    );
  }
}

export type SnapshotDirtyWorktreeArgs = {
  worktreePath: string;
  commitMessage: string;
};

const commitMessageSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((message) => !message.includes("\0"), "commit message has no NUL");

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

const baseShaSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{7,64}$/, "baseCommit must be a hex commit SHA");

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
  const base = validate(baseShaSchema, args.baseCommit, "baseCommit");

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

// ADR-181 D8: rescue refs live under the run's id in the shared ref namespace,
// so they outlive the worktree, the internal branch (`removeBranch` deletes
// `refs/heads/*` only) and the preserve path.
const RESCUE_REF_ROOT = "refs/maister/rescue";
const runIdSchema = z.string().guid();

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
    if ((err as { code?: unknown }).code === 1)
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
    const e = err as NodeJS.ErrnoException & { stderr?: string };

    throw new MaisterError(
      "CONFLICT",
      `git merge-base ${main} ${br} failed: ${(e.stderr ?? e.message).toString().trim()}`,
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
    const e = err as NodeJS.ErrnoException & { stderr?: string };

    throw new MaisterError(
      "CONFLICT",
      `git rev-parse ${r} failed: ${(e.stderr ?? e.message).toString().trim()}`,
      { cause: asError(err) },
    );
  }
}

export async function inspectSourceCommit(repo: string, ref: string): Promise<string> {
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
      "--literal-pathspecs", "ls-tree", "-z", "--full-tree", "--end-of-options", commit, "--", path,
    ]);
    return stdout === "" && stderr === "";
  } catch (cause) {
    throw inspectionFailure(cause);
  }
}

export interface RepoTreeEntry {
  name: string;
  type: "file" | "dir";
}

export type ListTreeArgs = {
  repo: string;
  ref: string;
  dir: string;
};

// M22 Phase 4a (ADR-053): list one level of the git-tracked tree at `ref:dir`.
// Returns null when `dir` is not a tracked tree (`.git`, gitignored, untracked,
// or unknown) — existence-hiding, never disclosing why. `ref` is server-state;
// `dir` is validated against repoRelPathSchema before git is shelled.
/** Read regular file names from a server-selected immutable Git tree. */
export async function listRegularRepositoryFiles(
  repoPath: string,
  commit: string,
): Promise<readonly string[]> {
  const repo = validate(absolutePathSchema, repoPath, "repo");
  const ref = validate(gitCommitSchema, commit, "commit");
  const { stdout } = await executeRepositoryGitBytes(
    repo,
    ["--no-optional-locks", "--no-replace-objects", ...repositoryTreeArgs(ref)],
    {
      env: cLocaleGitEnv(),
      timeout: 4000,
      maxBuffer: REPOSITORY_TREE_MAX_BYTES,
    },
  );

  return publicRepositoryTreePaths(stdout);
}

export async function listTree(
  args: ListTreeArgs,
): Promise<{ path: string; entries: RepoTreeEntry[] } | null> {
  const repo = validate(absolutePathSchema, args.repo, "repo");
  const { dir } = args;
  const ref = validate(gitRefSchema, args.ref, "ref");

  if (dir !== "") validate(repoRelPathSchema, dir, "dir");

  log.debug({ repo, ref, dir }, "listTree");

  if (dir !== "") {
    try {
      const t = (
        await runGit(repo, [
          "cat-file",
          "-t",
          "--end-of-options",
          `${ref}:${dir}`,
        ])
      ).stdout.trim();

      if (t !== "tree") return null;
    } catch {
      return null;
    }
  }

  let out: string;

  try {
    out = (
      await runGit(
        repo,
        // --full-tree lists from the repo root regardless of CWD, so a repo_path
        // that is itself a nested subdirectory of a larger repo can't silently
        // list that subdir's (often empty) subtree instead of the real root.
        dir === ""
          ? ["ls-tree", "-z", "--full-tree", "--end-of-options", ref]
          : [
              "ls-tree",
              "-z",
              "--full-tree",
              "--end-of-options",
              ref,
              "--",
              `${dir}/`,
            ],
      )
    ).stdout;
  } catch {
    return null;
  }

  const entries: RepoTreeEntry[] = out
    .split("\0")
    .filter((line) => line.length > 0)
    .map((line): RepoTreeEntry | null => {
      const tabIdx = line.indexOf("\t");
      const meta = line.slice(0, tabIdx);
      const entryPath = line.slice(tabIdx + 1);
      const typeToken = meta.split(/\s+/)[1];

      // Skip submodule (commit) entries — a submodule is a separate repo that
      // cannot be browsed through this tree; listing it as a dir misleads.
      if (typeToken !== "blob" && typeToken !== "tree") return null;
      const type: RepoTreeEntry["type"] = typeToken === "blob" ? "file" : "dir";
      const name = entryPath.split("/").filter(Boolean).pop()!;

      return { name, type };
    })
    .filter((e): e is RepoTreeEntry => e !== null);

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;

    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  return { path: dir, entries };
}

export type RepoBlobResult =
  | { kind: "text"; content: string }
  | { kind: "too-large"; size: number }
  | { kind: "binary" }
  | { kind: "not-found" };

export type ReadBlobArgs = {
  repo: string;
  ref: string;
  path: string;
  maxBytes: number;
};

// M22 Phase 4a (ADR-053): read a single git-tracked blob at `ref:path`. Anything
// not a tracked blob (`.git`, gitignored, untracked, dir, unknown) surfaces as
// not-found — uniform existence-hiding. Over-cap blobs report too-large without
// being read into memory; NUL-containing blobs are binary. `ref` is
// server-state; `path` is validated against repoRelPathSchema before git runs.
export async function readBlob(args: ReadBlobArgs): Promise<RepoBlobResult> {
  const repo = validate(absolutePathSchema, args.repo, "repo");
  const { maxBytes } = args;
  const ref = validate(gitRefSchema, args.ref, "ref");
  const blobPath = validate(repoRelPathSchema, args.path, "path");

  log.debug({ repo, ref, path: blobPath, maxBytes }, "readBlob");

  try {
    const t = (
      await runGit(repo, [
        "cat-file",
        "-t",
        "--end-of-options",
        `${ref}:${blobPath}`,
      ])
    ).stdout.trim();

    if (t !== "blob") return { kind: "not-found" };
  } catch {
    return { kind: "not-found" };
  }

  let size: number;

  try {
    size = Number(
      (
        await runGit(repo, [
          "cat-file",
          "-s",
          "--end-of-options",
          `${ref}:${blobPath}`,
        ])
      ).stdout.trim(),
    );
  } catch {
    return { kind: "not-found" };
  }

  if (size > maxBytes) return { kind: "too-large", size };

  let buf: Buffer;

  try {
    const { stdout } = await execFileAsync(
      "git",
      [
        "-C",
        repo,
        "cat-file",
        "blob",
        "--end-of-options",
        `${ref}:${blobPath}`,
      ],
      {
        signal: AbortSignal.timeout(GIT_TIMEOUT_MS),
        maxBuffer: EXEC_MAX_BUFFER,
        encoding: "buffer",
      },
    );

    buf = stdout as Buffer;
  } catch (err) {
    // A blob whose bytes exceed EXEC_MAX_BUFFER (e.g. maxBytes mis-set above the
    // buffer bound) reports too-large rather than crashing the route as a 500.
    if (
      (err as NodeJS.ErrnoException).code ===
      "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
    )
      return { kind: "too-large", size };

    return { kind: "not-found" };
  }

  if (buf.includes(0)) return { kind: "binary" };

  return { kind: "text", content: buf.toString("utf8") };
}

// ---------------------------------------------------------------------------
// Branch sync (ADR-141): rebase / merge / fast-forward helpers over the same
// git-exec seam. Sync ops act on a run's worktree and its local branch; a
// conflict is reported structurally and LEFT in place for the caller to resolve
// or abort — never silently aborted mid-flight.
// ---------------------------------------------------------------------------

export type SyncApplyResult =
  { ok: true } | { ok: false; conflict: true; conflictedFiles: string[] };

// `git merge-base --is-ancestor a b`: is `a` reachable from `b`? Exit 0 = yes,
// exit 1 = no; any other exit is a real git failure. Both inputs are resolved
// SHAs, so no option-terminator is needed.
async function isAncestor(
  repo: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  try {
    await runGit(repo, ["merge-base", "--is-ancestor", ancestor, descendant]);

    return true;
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return false;

    throw new MaisterError(
      "CONFLICT",
      `git merge-base --is-ancestor failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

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
    const [aheadBy, behindBy] = await revListLeftRightCounts(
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

// `git rev-list --left-right --count A...B` → [commits only in A, only in B].
async function revListLeftRightCounts(
  repo: string,
  left: string,
  right: string,
): Promise<[number, number]> {
  const { stdout } = await runGit(repo, [
    "rev-list",
    "--left-right",
    "--count",
    `${left}...${right}`,
  ]);
  const [a, b] = stdout
    .trim()
    .split(/\s+/)
    .map((n) => Number.parseInt(n, 10));

  return [Number.isFinite(a) ? a : 0, Number.isFinite(b) ? b : 0];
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

// The absolute per-worktree git dir. A linked worktree's `.git` is a FILE
// pointing into the main repo's `.git/worktrees/<name>`, and the rebase/merge
// state lives there — `--absolute-git-dir` resolves it regardless.
async function resolveGitDir(worktree: string): Promise<string> {
  const { stdout } = await runGit(worktree, [
    "rev-parse",
    "--absolute-git-dir",
  ]);

  return stdout.trim();
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fsAccess(target);

    return true;
  } catch {
    return false;
  }
}

// The unmerged (conflicted) paths in a worktree mid-rebase/merge. `--diff-filter=U`
// is language-independent, unlike git's localized conflict hints, so it is the
// reliable conflict signal.
async function unmergedFiles(worktree: string): Promise<string[]> {
  try {
    const { stdout } = await runGit(worktree, [
      "diff",
      "--name-only",
      "--diff-filter=U",
    ]);

    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  } catch (err) {
    throw new MaisterError(
      "CONFLICT",
      `git diff --diff-filter=U failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

async function promotionHasUnmergedFiles(
  worktreePath: string,
): Promise<boolean> {
  try {
    return (await unmergedFiles(worktreePath)).length > 0;
  } catch (err) {
    log.warn(
      { worktreePath, err },
      "could not classify the failed promotion Git operation",
    );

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

// True when a rebase or merge is mid-flight, detected via the per-worktree git
// dir's `rebase-merge` / `rebase-apply` directories or `MERGE_HEAD`.
export async function syncOperationInProgress(
  worktree: string,
): Promise<boolean> {
  const wt = validate(absolutePathSchema, worktree, "worktree");
  const gitDir = await resolveGitDir(wt);

  const [rebaseMerge, rebaseApply, mergeHead] = await Promise.all([
    pathExists(path.join(gitDir, "rebase-merge")),
    pathExists(path.join(gitDir, "rebase-apply")),
    pathExists(path.join(gitDir, "MERGE_HEAD")),
  ]);

  return rebaseMerge || rebaseApply || mergeHead;
}

// Abort whichever sync op is in progress (rebase or merge); a no-op when none is.
export async function abortSyncOperation(worktree: string): Promise<void> {
  const wt = validate(absolutePathSchema, worktree, "worktree");
  const gitDir = await resolveGitDir(wt);

  const [rebaseMerge, rebaseApply, mergeHead] = await Promise.all([
    pathExists(path.join(gitDir, "rebase-merge")),
    pathExists(path.join(gitDir, "rebase-apply")),
    pathExists(path.join(gitDir, "MERGE_HEAD")),
  ]);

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
      env: { ...process.env, LC_ALL: "C" },
    });

    return false;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
    };
    const report = `${e.stdout ?? ""}${e.stderr ?? ""}`;

    if (/leftover conflict marker/i.test(report)) return true;

    if (/^fatal:/im.test(e.stderr ?? "")) {
      throw new MaisterError(
        "CONFLICT",
        `git diff --check failed: ${(e.stderr ?? "").trim() || asError(err).message}`,
        { cause: asError(err) },
      );
    }

    return false;
  }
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

// Attach an EXISTING local branch in a new worktree (`git worktree add <path>
// <branch>`, no `-b`). The inverse of `addWorktree`, which always creates a new
// branch. Refuses (PRECONDITION) when the branch is missing (the caller decides
// whether to fetch + recreate — this never fetches) or already checked out in
// another worktree (git refuses; surfaced typed).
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

export async function addWorktreeForBranch(
  repo: string,
  worktreePath: string,
  branch: string,
): Promise<void> {
  const repoPath = validate(absolutePathSchema, repo, "repo");
  const wt = validate(absolutePathSchema, worktreePath, "worktreePath");
  const br = validate(branchNameSchema, branch, "branch");

  log.info(
    { projectRepoPath: repoPath, worktreePath: wt, branch: br },
    "addWorktreeForBranch",
  );

  const head = await localBranchHead({ projectRepoPath: repoPath, branch: br });

  if (head === null) {
    throw new MaisterError(
      "PRECONDITION",
      `local branch does not exist: ${br}`,
    );
  }

  try {
    const { stdout, stderr } = await runGit(repoPath, [
      "worktree",
      "add",
      "--",
      wt,
      br,
    ]);

    log.debug({ stdout, stderr }, "addWorktreeForBranch done");
  } catch (err) {
    const stderrText = errorText(err);

    if (
      stderrText.includes("already used by worktree") ||
      stderrText.includes("already checked out")
    ) {
      throw new MaisterError(
        "PRECONDITION",
        `branch ${br} is already checked out in another worktree: ${stderrText.trim()}`,
        { cause: asError(err) },
      );
    }

    if (stderrText.includes("already exists")) {
      throw new MaisterError(
        "PRECONDITION",
        `worktree path already exists: ${stderrText.trim()}`,
        { cause: asError(err) },
      );
    }

    throw new MaisterError(
      "CONFLICT",
      `git worktree add ${br} failed: ${stderrText || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}
