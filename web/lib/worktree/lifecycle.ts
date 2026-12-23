import "server-only";

import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import { localBranchHead } from "./branches";
import {
  asError,
  errorText,
  EXEC_MAX_BUFFER,
  GIT_TIMEOUT_MS,
  log,
  runGit,
} from "./git-exec";
import {
  absolutePathSchema,
  branchNameSchema,
  gitRefSchema,
  validate,
} from "./schemas";

import { tracePreparationOperation } from "@/lib/agents/preparation-trace";
import { MaisterError } from "@/lib/errors";
import {
  installWorktreeProvenance,
  type MaisterProvenance,
} from "@/lib/worktree-provenance";

const execFileAsync = promisify(execFile);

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
    const stderrText = errorText(err);

    if (
      stderrText.includes("is not a working tree") ||
      stderrText.includes("not a valid path")
    ) {
      log.debug({ stderrText }, "removeWorktree: missing — no-op");

      return;
    }

    throw new MaisterError(
      "CONFLICT",
      `git worktree remove failed: ${stderrText || asError(err).message}`,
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
    throw new MaisterError(
      "CONFLICT",
      `git worktree list failed: ${errorText(err)}`,
      { cause: asError(err) },
    );
  }
}

// Attach an EXISTING local branch in a new worktree (`git worktree add <path>
// <branch>`, no `-b`). The inverse of `addWorktree`, which always creates a new
// branch. Refuses (PRECONDITION) when the branch is missing (the caller decides
// whether to fetch + recreate — this never fetches) or already checked out in
// another worktree (git refuses; surfaced typed).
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
