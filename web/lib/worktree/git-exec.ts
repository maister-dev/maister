import "server-only";

import { execFile, spawn } from "node:child_process";
import {
  access as fsAccess,
  copyFile as fsCopyFile,
  mkdtemp as fsMkdtemp,
  rm as fsRm,
} from "node:fs/promises";
import { tmpdir as osTmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import pino from "pino";

import { MaisterError } from "@/lib/errors";
import { executeRepositoryGit } from "@/lib/project-config-persistence/git-process";
import { withRepositoryMutationFence } from "@/lib/project-config-persistence/repository-lock";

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
export const cLocaleGitEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  LC_ALL: "C",
});

// Hardened env mirroring repo-source's network git: a missing credential helper
// or unknown host key fails fast (no interactive prompt) instead of blocking
// until the 60s timeout. Applied ONLY to the network push, not local git.
export const NETWORK_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
  LC_ALL: "C",
};

export const log = pino({
  name: "worktree",
  level: process.env.LOG_LEVEL ?? "info",
});

export const GIT_TIMEOUT_MS = 60_000;
const GIT_KILL_GRACE_MS = 2_000;
export const EXEC_MAX_BUFFER = 4 * 1024 * 1024;
const repoPromotionLocks = new Map<string, Promise<unknown>>();

export function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export async function runGit(
  repo: string,
  args: readonly string[],
): Promise<{ stdout: string; stderr: string }> {
  return executeRepositoryGit(repo, args, {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: EXEC_MAX_BUFFER,
    env: cLocaleGitEnv(),
  });
}

export async function withRepoPromotionLock<T>(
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

export function gitErrorFields(err: unknown): {
  code?: unknown;
  signal?: unknown;
  killed?: unknown;
  stdout?: unknown;
  stderr?: unknown;
  message?: unknown;
} | null {
  return err !== null && typeof err === "object"
    ? (err as Record<string, unknown>)
    : null;
}

export function errorText(err: unknown): string {
  const fields = gitErrorFields(err);

  if (!fields) {
    return err === null || err === undefined ? "" : String(err).trim();
  }

  const stderr =
    fields.stderr !== null && fields.stderr !== undefined
      ? String(fields.stderr).trim()
      : "";

  if (stderr.length > 0) return stderr;

  return fields.message !== null && fields.message !== undefined
    ? String(fields.message).trim()
    : "";
}

export function isGitMissingRef(err: unknown): boolean {
  const code = gitErrorFields(err)?.code;

  return code === 1 || code === 2;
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
// Shared by snapshotDirtyWorktree and squashRunBranch.
export async function commitIdentityArgs(repo: string): Promise<string[]> {
  const [name, email] = await Promise.all([
    gitConfigValue(repo, "user.name"),
    gitConfigValue(repo, "user.email"),
  ]);
  const identityArgs: string[] = [];

  if (!name) identityArgs.push("-c", "user.name=maister");
  if (!email) identityArgs.push("-c", "user.email=noreply@maister.local");

  return identityArgs;
}

export async function currentBranch(repo: string): Promise<string | null> {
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

export async function abortMerge(repo: string): Promise<void> {
  try {
    await runGit(repo, ["merge", "--abort"]);
  } catch {
    // No merge in progress, or abort itself failed. The original merge error
    // remains the actionable one for the caller.
  }
}

export async function abortRebase(repo: string): Promise<void> {
  try {
    await runGit(repo, ["rebase", "--abort"]);
  } catch {
    // No rebase in progress, or abort itself failed. The original rebase error
    // remains the actionable one for the caller.
  }
}

// The unmerged (conflicted) paths in a worktree mid-rebase/merge. `--diff-filter=U`
// is language-independent, unlike git's localized conflict hints, so it is the
// reliable conflict signal.
export async function unmergedFiles(worktree: string): Promise<string[]> {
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

export async function promotionHasUnmergedFiles(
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

// `git merge-base --is-ancestor a b`: is `a` reachable from `b`? Exit 0 = yes,
// exit 1 = no; any other exit is a real git failure. Both inputs are resolved
// SHAs, so no option-terminator is needed.
export async function isAncestor(
  repo: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  try {
    await runGit(repo, ["merge-base", "--is-ancestor", ancestor, descendant]);

    return true;
  } catch (err) {
    if (gitErrorFields(err)?.code === 1) return false;

    throw new MaisterError(
      "CONFLICT",
      `git merge-base --is-ancestor failed: ${errorText(err) || asError(err).message}`,
      { cause: asError(err) },
    );
  }
}

// `git rev-list --left-right --count A...B` → [commits only in A, only in B].
export async function revListLeftRightCounts(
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

// The absolute per-worktree git dir. A linked worktree's `.git` is a FILE
// pointing into the main repo's `.git/worktrees/<name>`, and the rebase/merge
// state lives there — `--absolute-git-dir` resolves it regardless.
export async function resolveGitDir(worktree: string): Promise<string> {
  const { stdout } = await runGit(worktree, [
    "rev-parse",
    "--absolute-git-dir",
  ]);

  return stdout.trim();
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await fsAccess(target);

    return true;
  } catch {
    return false;
  }
}

// Streams a git command's stdout, stopping (SIGKILL) once `maxBytes` is
// exceeded so an oversized output never buffers unbounded or re-spawns git.
// UTF-8-safe via a streaming TextDecoder. Returns `{ text, truncated }` without
// an in-band marker (the caller's `truncated` flag carries that signal). Shared
// by the diff readers (bound = EXEC_MAX_BUFFER) and bounded prompt-injection
// reads (ADR-120 Codex #2).
export async function streamGitTruncatedTo(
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

// A COPY of the worktree's real index, for commands that must stage without
// touching what the operator staged (the working-tree diff, the ADR-181 rescue).
export async function withTempIndexCopy<T>(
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

export async function withIntentToAddTempIndex<T>(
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
