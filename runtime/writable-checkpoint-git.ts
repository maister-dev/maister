import type { Stats } from "node:fs";

import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

import { isMaisterError, MaisterError } from "./maister-error.ts";

const DOT_GIT_FILE_MAX_BYTES = 4096;

export type NestedGitInspection = Readonly<{
  head: string;
  index: string;
  status: string;
}>;

export function isWithinRoot(rootReal: string, candidate: string): boolean {
  const rel = path.relative(rootReal, candidate);

  return (
    rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

function isWithinAnyRoot(
  roots: readonly string[],
  candidate: string,
): boolean {
  return roots.some((root) => isWithinRoot(root, candidate));
}

function isPreservedNestedGitError(cause: unknown): boolean {
  if (isMaisterError(cause)) return true;
  if (typeof cause !== "object" || cause === null) return false;
  if ("name" in cause && cause.name === "GitExecutionTimeout") return true;
  if ("code" in cause) {
    const code = cause.code;

    if (
      code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
      code === "ETIMEDOUT" ||
      code === "ABORT_ERR"
    ) {
      return true;
    }
  }

  return false;
}

async function readBoundedSmallTextFile(input: Readonly<{
  filePath: string;
  fileStat: Stats;
  openFlags: number;
  label: string;
  maxBytes?: number;
}>): Promise<string> {
  const { filePath, fileStat, openFlags, label } = input;
  const maxBytes = input.maxBytes ?? DOT_GIT_FILE_MAX_BYTES;

  if (fileStat.size > maxBytes) {
    throw new MaisterError("PRECONDITION", `${label} exceeds bounded size`, {
      details: { reason: "unsupported_checkout" },
    });
  }

  let handle: Awaited<ReturnType<typeof open>>;

  try {
    handle = await open(filePath, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    if (code === "ELOOP") {
      throw new MaisterError("PRECONDITION", `${label} symlink is unsupported`, {
        cause: error,
        details: { reason: "unsupported_checkout" },
      });
    }
    if (code === "ENOENT") {
      throw new MaisterError(
        "PRECONDITION",
        `${label} disappeared while snapshotting writable checkpoint`,
        {
          cause: error,
          details: { reason: "writable_resume_snapshot_race" },
        },
      );
    }
    throw error;
  }

  let primaryError: unknown;

  try {
    const opened = await handle.stat();

    if (
      !opened.isFile() ||
      opened.ino !== fileStat.ino ||
      opened.dev !== fileStat.dev ||
      opened.size !== fileStat.size
    ) {
      throw new MaisterError(
        "PRECONDITION",
        `${label} changed while snapshotting writable checkpoint`,
        { details: { reason: "writable_resume_snapshot_race" } },
      );
    }

    const buf = Buffer.alloc(maxBytes + 1);
    let offset = 0;

    while (offset < buf.length) {
      const { bytesRead } = await handle.read(
        buf,
        offset,
        buf.length - offset,
        null,
      );

      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) {
      throw new MaisterError("PRECONDITION", `${label} exceeds bounded size`, {
        details: { reason: "unsupported_checkout" },
      });
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(
        buf.subarray(0, offset),
      );
    } catch (cause) {
      throw new MaisterError("PRECONDITION", `${label} is not valid UTF-8`, {
        cause,
        details: { reason: "unsupported_checkout" },
      });
    }
  } catch (err) {
    primaryError = err;
    throw err;
  } finally {
    try {
      await handle.close();
    } catch (closeErr) {
      if (primaryError === undefined) throw closeErr;
    }
  }
}

async function validateNestedCommonDir(input: Readonly<{
  gitDirReal: string;
  openFlags: number;
  allowedCommonGitDirs: readonly string[];
}>): Promise<void> {
  const { gitDirReal, openFlags, allowedCommonGitDirs } = input;
  const commonDirFile = path.join(gitDirReal, "commondir");
  let commonDirStat: Stats | null = null;

  try {
    commonDirStat = await lstat(commonDirFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new MaisterError(
        "PRECONDITION",
        "Nested .git commondir cannot be inspected",
        { cause: error, details: { reason: "unsupported_checkout" } },
      );
    }
  }

  if (commonDirStat === null) return;
  if (commonDirStat.isSymbolicLink() || !commonDirStat.isFile()) {
    throw new MaisterError(
      "PRECONDITION",
      "Nested .git commondir entry is unsupported",
      { details: { reason: "unsupported_checkout" } },
    );
  }

  const commonRaw = await readBoundedSmallTextFile({
    filePath: commonDirFile,
    fileStat: commonDirStat,
    openFlags,
    label: "Nested .git commondir",
  });
  const trimmedCommon = commonRaw.replace(/\r?\n$/u, "").trim();

  if (
    trimmedCommon.length === 0 ||
    trimmedCommon.includes("\n") ||
    trimmedCommon.includes("\r") ||
    trimmedCommon.includes("\0")
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Nested .git commondir is malformed",
      { details: { reason: "unsupported_checkout" } },
    );
  }

  const resolvedCommonDir = path.resolve(gitDirReal, trimmedCommon);
  let commonDirReal: string;

  try {
    commonDirReal = await realpath(resolvedCommonDir);
  } catch (cause) {
    throw new MaisterError(
      "PRECONDITION",
      "Nested .git commondir target cannot be resolved",
      { cause, details: { reason: "unsupported_checkout" } },
    );
  }

  let commonDirTargetStat: Stats;

  try {
    commonDirTargetStat = await lstat(commonDirReal);
  } catch (cause) {
    throw new MaisterError(
      "PRECONDITION",
      "Nested .git commondir target cannot be inspected",
      { cause, details: { reason: "unsupported_checkout" } },
    );
  }

  if (
    !commonDirTargetStat.isDirectory() ||
    !isWithinAnyRoot(allowedCommonGitDirs, commonDirReal)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Nested .git commondir escapes allowed Git directories",
      { details: { reason: "unsupported_checkout" } },
    );
  }
}

/** Validate a nested `.git` pointer or directory against allowed roots and inspect its Git state. */
export async function inspectConfinedNestedGit(input: Readonly<{
  absPath: string;
  dotGitPath: string;
  dotGitStat: Stats;
  openFlags: number;
  allowedNestedGitRoots: readonly string[];
  allowedCommonGitDirs: readonly string[];
  checkBounds: () => void;
  readNestedGit: (cwd: string, args: readonly string[]) => Promise<string>;
}>): Promise<NestedGitInspection> {
  const {
    absPath,
    dotGitPath,
    dotGitStat,
    openFlags,
    allowedNestedGitRoots,
    allowedCommonGitDirs,
    checkBounds,
    readNestedGit,
  } = input;

  if (dotGitStat.isSymbolicLink()) {
    throw new MaisterError(
      "PRECONDITION",
      "Writable checkpoint does not support symlinked .git entries",
      { details: { reason: "unsupported_checkout" } },
    );
  }

  let gitDirReal: string;

  if (dotGitStat.isFile()) {
    const dotGitRaw = await readBoundedSmallTextFile({
      filePath: dotGitPath,
      fileStat: dotGitStat,
      openFlags,
      label: "Nested .git pointer",
    });
    const trimmedDotGit = dotGitRaw.replace(/\r?\n$/u, "");
    const gitDirMatch =
      !trimmedDotGit.includes("\n") &&
      !trimmedDotGit.includes("\r") &&
      !trimmedDotGit.includes("\0")
        ? /^gitdir:\s*(.+)$/u.exec(trimmedDotGit)
        : null;
    const rawGitDirTarget = gitDirMatch?.[1]?.trim() ?? "";

    if (rawGitDirTarget.length === 0) {
      throw new MaisterError(
        "PRECONDITION",
        "Nested .git pointer is malformed",
        { details: { reason: "unsupported_checkout" } },
      );
    }

    const resolvedGitDir = path.resolve(absPath, rawGitDirTarget);

    try {
      gitDirReal = await realpath(resolvedGitDir);
    } catch (cause) {
      throw new MaisterError(
        "PRECONDITION",
        "Nested .git pointer target cannot be resolved",
        { cause, details: { reason: "unsupported_checkout" } },
      );
    }

    let gitDirStat: Stats;

    try {
      gitDirStat = await lstat(gitDirReal);
    } catch (cause) {
      throw new MaisterError(
        "PRECONDITION",
        "Nested .git pointer target cannot be inspected",
        { cause, details: { reason: "unsupported_checkout" } },
      );
    }

    if (
      !gitDirStat.isDirectory() ||
      !isWithinAnyRoot(allowedNestedGitRoots, gitDirReal)
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "Nested .git pointer escapes allowed Git directory roots",
        { details: { reason: "unsupported_checkout" } },
      );
    }
  } else if (dotGitStat.isDirectory()) {
    try {
      gitDirReal = await realpath(dotGitPath);
    } catch (cause) {
      throw new MaisterError(
        "PRECONDITION",
        "Nested .git directory cannot be resolved",
        { cause, details: { reason: "unsupported_checkout" } },
      );
    }
    if (
      gitDirReal !== dotGitPath ||
      !isWithinAnyRoot(allowedNestedGitRoots, gitDirReal)
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "Nested .git directory escapes allowed Git directory roots",
        { details: { reason: "unsupported_checkout" } },
      );
    }
  } else {
    throw new MaisterError(
      "PRECONDITION",
      "Writable checkpoint encountered an unsupported .git entry",
      { details: { reason: "unsupported_checkout" } },
    );
  }

  await validateNestedCommonDir({
    gitDirReal,
    openFlags,
    allowedCommonGitDirs,
  });

  checkBounds();
  let head: string;
  let index: string;
  let status: string;

  try {
    try {
      head = (
        await readNestedGit(absPath, [
          "-c",
          "core.fsmonitor=false",
          "rev-parse",
          "--verify",
          "HEAD",
        ])
      ).trim();
    } catch (headErr) {
      if (isPreservedNestedGitError(headErr) || !dotGitStat.isDirectory()) {
        throw headErr;
      }
      // A freshly initialized standalone nested Git directory may have an
      // unborn HEAD before its first commit; verify symbolic HEAD is readable
      // so corrupt repositories still fail closed as unsupported_checkout.
      const symref = (
        await readNestedGit(absPath, [
          "-c",
          "core.fsmonitor=false",
          "symbolic-ref",
          "--quiet",
          "HEAD",
        ])
      ).trim();

      if (!symref) throw headErr;
      head = `unborn:${symref}`;
    }
    index = await readNestedGit(absPath, [
      "-c",
      "core.fsmonitor=false",
      "ls-files",
      "-s",
      "-z",
    ]);
    status = await readNestedGit(absPath, [
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ]);
  } catch (cause) {
    if (isPreservedNestedGitError(cause)) throw cause;
    throw new MaisterError(
      "PRECONDITION",
      "Writable checkpoint cannot inspect nested Git checkout",
      { cause, details: { reason: "unsupported_checkout" } },
    );
  }
  checkBounds();

  return { head, index, status };
}
