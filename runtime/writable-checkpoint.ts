import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import { isMaisterError, MaisterError } from "./maister-error.ts";

export type LocalWorktreeDigestLimits = Readonly<{
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxEntries?: number;
  maxDurationMs?: number;
}>;

export const WRITABLE_RESUME_DEFAULT_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const WRITABLE_RESUME_DEFAULT_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
export const WRITABLE_RESUME_DEFAULT_MAX_ENTRIES = 20_000;
export const WRITABLE_RESUME_DEFAULT_MAX_DURATION_MS = 20_000;
const READ_CHUNK_BYTES = 64 * 1024;
const DOT_GIT_FILE_MAX_BYTES = 4096;

export function normalizeAndValidateRelativePath(rawRelPath: string): string {
  const trimmed = rawRelPath.replace(/\/+$/u, "");

  if (
    trimmed.length === 0 ||
    trimmed.includes("\0") ||
    trimmed.startsWith("/") ||
    path.isAbsolute(trimmed)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Writable checkpoint encountered an invalid relative path",
      { details: { reason: "writable_resume_invalid_path" } },
    );
  }

  const segments = trimmed.split("/");

  if (
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        segment.includes("\\"),
    )
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Writable checkpoint encountered a path traversal segment",
      { details: { reason: "writable_resume_invalid_path" } },
    );
  }

  return trimmed;
}

/** Dirty paths plus every Git link in the index or captured tree. */
export function writableCheckpointPaths(porcelain: string, listing: string): string[] {
  const tokens = porcelain.split("\0");
  const paths = new Set<string>();

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];

    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3);

    if (filePath.length > 0) {
      paths.add(normalizeAndValidateRelativePath(filePath));
    }
    // Rename or copy entries in `-z` porcelain emit an extra NUL-terminated original path.
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const origPath = tokens[i + 1];

      if (origPath && origPath.length > 0) {
        paths.add(normalizeAndValidateRelativePath(origPath));
      }
      i += 1;
    }
  }

  // Even --ignore-submodules=none can miss a grandchild hidden by the
  // child's Git settings. The first tab in ls-files -s -z or ls-tree -r -z starts the raw path.
  for (const entry of listing.split("\0")) {
    if (entry.startsWith("160000 "))
      paths.add(normalizeAndValidateRelativePath(entry.slice(entry.indexOf("\t") + 1)));
  }

  return [...paths].sort();
}

function isWithinRoot(rootReal: string, candidate: string): boolean {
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

/** Hash exact working-tree content with a single budget across all nested checkouts.
 * Each owner runs Git through its own execution and environment policy. */
export async function digestWritableEntries(input: Readonly<{
  rootReal: string;
  paths: readonly string[];
  prefix: readonly string[];
  startedAt: number;
  limits?: LocalWorktreeDigestLimits;
  allowedNestedGitRoots?: readonly string[];
  allowedCommonGitDirs?: readonly string[];
  readNestedGit: (cwd: string, args: readonly string[]) => Promise<string>;
}>): Promise<string> {
  const { rootReal, limits, startedAt, readNestedGit } = input;
  const allowedNestedGitRoots = input.allowedNestedGitRoots ?? [rootReal];
  const allowedCommonGitDirs =
    input.allowedCommonGitDirs ?? allowedNestedGitRoots;
  const maxFileBytes =
    limits?.maxFileBytes ?? WRITABLE_RESUME_DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes =
    limits?.maxTotalBytes ?? WRITABLE_RESUME_DEFAULT_MAX_TOTAL_BYTES;
  const maxEntries =
    limits?.maxEntries ?? WRITABLE_RESUME_DEFAULT_MAX_ENTRIES;
  const maxDurationMs =
    limits?.maxDurationMs ?? WRITABLE_RESUME_DEFAULT_MAX_DURATION_MS;
  const deadline = startedAt + maxDurationMs;

  const hash = createHash("sha256");

  for (const field of input.prefix) hash.update(field);

  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants;
  const openFlags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
  let totalBytes = 0;
  let entryCount = 0;
  let sharedBuffer: Buffer | null = null;

  const checkBounds = (entries = entryCount): void => {
    if (performance.now() >= deadline) {
      throw new MaisterError(
        "PRECONDITION",
        "Writable checkpoint snapshot exceeded time limit",
        {
          details: {
            reason: "writable_resume_snapshot_limit",
            limitAxis: "time",
          },
        },
      );
    }
    if (entries > maxEntries) {
      throw new MaisterError(
        "PRECONDITION",
        "Writable checkpoint snapshot exceeded entry limit",
        {
          details: {
            reason: "writable_resume_snapshot_limit",
            limitAxis: "entries",
          },
        },
      );
    }
    if (totalBytes > maxTotalBytes) {
      throw new MaisterError(
        "PRECONDITION",
        "Writable checkpoint snapshot exceeded byte limit",
        {
          details: {
            reason: "writable_resume_snapshot_limit",
            limitAxis: "total_bytes",
          },
        },
      );
    }
  };

  const hashEntry = async (relPath: string): Promise<void> => {
    entryCount += 1;
    checkBounds();

    const absPath = path.join(rootReal, ...relPath.split("/"));

    if (!isWithinRoot(rootReal, absPath)) {
      throw new MaisterError(
        "PRECONDITION",
        "Writable checkpoint path escaped worktree root",
        { details: { reason: "writable_resume_invalid_path" } },
      );
    }

    const parentDir = path.dirname(absPath);

    if (parentDir !== rootReal) {
      let parentReal: string | null = null;

      try {
        parentReal = await realpath(parentDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (
        parentReal !== null &&
        (parentReal !== parentDir || !isWithinRoot(rootReal, parentReal))
      ) {
        throw new MaisterError(
          "PRECONDITION",
          "Parent directory escaped writable checkpoint root via symlink race",
          { details: { reason: "writable_resume_symlink_race" } },
        );
      }
    }

    hash.update("\0path\0");
    hash.update(relPath);
    hash.update("\0");

    let st: Awaited<ReturnType<typeof lstat>>;

    try {
      st = await lstat(absPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        hash.update("missing\0");

        return;
      }
      throw error;
    }

    const mode = st.mode & 0o777;

    if (st.isSymbolicLink()) {
      const target = await readlink(absPath, { encoding: "buffer" });

      totalBytes += target.byteLength;
      checkBounds();
      hash.update("symlink\0");
      hash.update(String(mode));
      hash.update("\0");
      hash.update(target);

      return;
    }

    if (st.isFile()) {
      if (st.size > maxFileBytes) {
        throw new MaisterError(
          "PRECONDITION",
          "Dirty file exceeds writable checkpoint byte limit",
          {
            details: {
              reason: "writable_resume_snapshot_limit",
              limitAxis: "file_bytes",
            },
          },
        );
      }
      if (totalBytes + st.size > maxTotalBytes) {
        throw new MaisterError(
          "PRECONDITION",
          "Writable checkpoint snapshot exceeded total byte limit",
          {
            details: {
              reason: "writable_resume_snapshot_limit",
              limitAxis: "total_bytes",
            },
          },
        );
      }

      let handle: Awaited<ReturnType<typeof open>>;

      try {
        handle = await open(absPath, openFlags);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ELOOP") {
          throw new MaisterError(
            "PRECONDITION",
            "Dirty file became a symlink while snapshotting writable checkpoint",
            { cause: error, details: { reason: "writable_resume_symlink_race" } },
          );
        }
        throw error;
      }
      let primaryError: unknown;

      try {
        const opened = await handle.stat();

        if (
          !opened.isFile() ||
          opened.ino !== st.ino ||
          opened.dev !== st.dev ||
          opened.size !== st.size
        ) {
          throw new MaisterError(
            "PRECONDITION",
            "Dirty file changed while snapshotting writable checkpoint",
            { details: { reason: "writable_resume_snapshot_race" } },
          );
        }

        const fileHash = createHash("sha256");
        const buffer = (sharedBuffer ??= Buffer.alloc(READ_CHUNK_BYTES));
        let count = 0;

        for (;;) {
          checkBounds();
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);

          if (bytesRead === 0) break;
          count += bytesRead;
          totalBytes += bytesRead;
          if (count > st.size) {
            throw new MaisterError(
              "PRECONDITION",
              "Dirty file grew while snapshotting writable checkpoint",
              { details: { reason: "writable_resume_snapshot_race" } },
            );
          }
          if (count > maxFileBytes) {
            throw new MaisterError(
              "PRECONDITION",
              "Dirty file exceeds writable checkpoint byte limit",
              {
                details: {
                  reason: "writable_resume_snapshot_limit",
                  limitAxis: "file_bytes",
                },
              },
            );
          }
          checkBounds();
          fileHash.update(buffer.subarray(0, bytesRead));
        }

        const closed = await handle.stat();

        if (
          count !== st.size ||
          closed.size !== st.size ||
          closed.mtimeMs !== st.mtimeMs
        ) {
          throw new MaisterError(
            "PRECONDITION",
            "Dirty file changed before writable checkpoint snapshot finished",
            { details: { reason: "writable_resume_snapshot_race" } },
          );
        }

        hash.update("file\0");
        hash.update(String(mode));
        hash.update("\0");
        hash.update(String(count));
        hash.update("\0");
        hash.update(fileHash.digest("hex"));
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

      return;
    }

    if (st.isDirectory()) {
      const dirReal = await realpath(absPath);

      if (dirReal !== absPath || !isWithinRoot(rootReal, dirReal)) {
        throw new MaisterError(
          "PRECONDITION",
          "Directory escaped writable checkpoint root via symlink race",
          { details: { reason: "writable_resume_symlink_race" } },
        );
      }
      hash.update("dir\0");
      hash.update(String(mode));
      hash.update("\0");

      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      const children = (await readdir(absPath, { encoding: "buffer" })).map((name) => {
        try {
          return decoder.decode(name);
        } catch (cause) {
          throw new MaisterError("PRECONDITION", "Cannot represent nested writable checkout path", {
            cause, details: { reason: "unsupported_checkout" },
          });
        }
      }).sort();

      if (children.includes(".git")) {
        const dotGitPath = path.join(absPath, ".git");
        const dotGitStat = await lstat(dotGitPath);

        if (dotGitStat.isSymbolicLink()) {
          throw new MaisterError(
            "PRECONDITION",
            "Writable checkpoint does not support symlinked .git entries",
            { details: { reason: "unsupported_checkout" } },
          );
        }

        // Submodules / linked worktrees store their gitdir outside the working
        // directory via a `.git` file; validate confinement before probing HEAD
        // and index so nested mutations change statusDigest deterministically.
        if (dotGitStat.isFile()) {
          if (dotGitStat.size > DOT_GIT_FILE_MAX_BYTES) {
            throw new MaisterError(
              "PRECONDITION",
              "Nested .git pointer exceeds bounded size",
              { details: { reason: "unsupported_checkout" } },
            );
          }
          let dotGitHandle: Awaited<ReturnType<typeof open>>;

          try {
            dotGitHandle = await open(dotGitPath, openFlags);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            if (code === "ELOOP") {
              throw new MaisterError(
                "PRECONDITION",
                "Writable checkpoint does not support symlinked .git entries",
                { cause: error, details: { reason: "unsupported_checkout" } },
              );
            }
            if (code === "ENOENT") {
              throw new MaisterError(
                "PRECONDITION",
                "Nested .git pointer disappeared while snapshotting writable checkpoint",
                {
                  cause: error,
                  details: { reason: "writable_resume_snapshot_race" },
                },
              );
            }
            throw error;
          }

          let dotGitRaw: string;
          let dotGitPrimaryError: unknown;

          try {
            const opened = await dotGitHandle.stat();

            if (
              !opened.isFile() ||
              opened.ino !== dotGitStat.ino ||
              opened.dev !== dotGitStat.dev ||
              opened.size !== dotGitStat.size
            ) {
              throw new MaisterError(
                "PRECONDITION",
                "Nested .git pointer changed while snapshotting writable checkpoint",
                { details: { reason: "writable_resume_snapshot_race" } },
              );
            }
            const buf = Buffer.alloc(DOT_GIT_FILE_MAX_BYTES + 1);
            let offset = 0;

            while (offset < buf.length) {
              const { bytesRead } = await dotGitHandle.read(
                buf,
                offset,
                buf.length - offset,
                null,
              );

              if (bytesRead === 0) break;
              offset += bytesRead;
            }
            if (offset > DOT_GIT_FILE_MAX_BYTES) {
              throw new MaisterError(
                "PRECONDITION",
                "Nested .git pointer exceeds bounded size",
                { details: { reason: "unsupported_checkout" } },
              );
            }
            try {
              dotGitRaw = new TextDecoder("utf-8", { fatal: true }).decode(
                buf.subarray(0, offset),
              );
            } catch (cause) {
              throw new MaisterError(
                "PRECONDITION",
                "Nested .git pointer is not valid UTF-8",
                { cause, details: { reason: "unsupported_checkout" } },
              );
            }
          } catch (err) {
            dotGitPrimaryError = err;
            throw err;
          } finally {
            try {
              await dotGitHandle.close();
            } catch (closeErr) {
              if (dotGitPrimaryError === undefined) throw closeErr;
            }
          }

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
          let gitDirReal: string;

          try {
            gitDirReal = await realpath(resolvedGitDir);
          } catch (cause) {
            throw new MaisterError(
              "PRECONDITION",
              "Nested .git pointer target cannot be resolved",
              { cause, details: { reason: "unsupported_checkout" } },
            );
          }

          let gitDirStat: Awaited<ReturnType<typeof lstat>>;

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

          const commonDirFile = path.join(gitDirReal, "commondir");
          let commonDirStat: Awaited<ReturnType<typeof lstat>> | null = null;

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

          if (commonDirStat !== null) {
            if (
              commonDirStat.isSymbolicLink() ||
              !commonDirStat.isFile() ||
              commonDirStat.size > DOT_GIT_FILE_MAX_BYTES
            ) {
              throw new MaisterError(
                "PRECONDITION",
                "Nested .git commondir entry is unsupported",
                { details: { reason: "unsupported_checkout" } },
              );
            }
            let commonHandle: Awaited<ReturnType<typeof open>>;

            try {
              commonHandle = await open(commonDirFile, openFlags);
            } catch (error) {
              const code = (error as NodeJS.ErrnoException).code;

              if (code === "ELOOP") {
                throw new MaisterError(
                  "PRECONDITION",
                  "Nested .git commondir symlink is unsupported",
                  { cause: error, details: { reason: "unsupported_checkout" } },
                );
              }
              if (code === "ENOENT") {
                throw new MaisterError(
                  "PRECONDITION",
                  "Nested .git commondir disappeared while snapshotting writable checkpoint",
                  {
                    cause: error,
                    details: { reason: "writable_resume_snapshot_race" },
                  },
                );
              }
              throw error;
            }

            let commonRaw: string;
            let commonPrimaryError: unknown;

            try {
              const opened = await commonHandle.stat();

              if (
                !opened.isFile() ||
                opened.ino !== commonDirStat.ino ||
                opened.dev !== commonDirStat.dev ||
                opened.size !== commonDirStat.size
              ) {
                throw new MaisterError(
                  "PRECONDITION",
                  "Nested .git commondir changed while snapshotting writable checkpoint",
                  { details: { reason: "writable_resume_snapshot_race" } },
                );
              }
              const buf = Buffer.alloc(DOT_GIT_FILE_MAX_BYTES + 1);
              let offset = 0;

              while (offset < buf.length) {
                const { bytesRead } = await commonHandle.read(
                  buf,
                  offset,
                  buf.length - offset,
                  null,
                );

                if (bytesRead === 0) break;
                offset += bytesRead;
              }
              if (offset > DOT_GIT_FILE_MAX_BYTES) {
                throw new MaisterError(
                  "PRECONDITION",
                  "Nested .git commondir exceeds bounded size",
                  { details: { reason: "unsupported_checkout" } },
                );
              }
              try {
                commonRaw = new TextDecoder("utf-8", { fatal: true }).decode(
                  buf.subarray(0, offset),
                );
              } catch (cause) {
                throw new MaisterError(
                  "PRECONDITION",
                  "Nested .git commondir is not valid UTF-8",
                  { cause, details: { reason: "unsupported_checkout" } },
                );
              }
            } catch (err) {
              commonPrimaryError = err;
              throw err;
            } finally {
              try {
                await commonHandle.close();
              } catch (closeErr) {
                if (commonPrimaryError === undefined) throw closeErr;
              }
            }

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

            let commonDirTargetStat: Awaited<ReturnType<typeof lstat>>;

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

          checkBounds();
          let nestedHead: string;
          let nestedIndex: string;

          try {
            nestedHead = (
              await readNestedGit(absPath, [
                "-c",
                "core.fsmonitor=false",
                "rev-parse",
                "--verify",
                "HEAD",
              ])
            ).trim();
            nestedIndex = await readNestedGit(absPath, [
              "-c",
              "core.fsmonitor=false",
              "ls-files",
              "-s",
              "-z",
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

          hash.update("nested-git\0");
          hash.update(nestedHead);
          hash.update("\0");
          hash.update(nestedIndex);
          hash.update("\0");
        }
      }

      for (const child of children) {
        if (
          child.length === 0 ||
          child === "." ||
          child === ".." ||
          child.includes("/") ||
          child.includes("\0")
        ) {
          throw new MaisterError(
            "PRECONDITION",
            "Writable checkpoint encountered an invalid directory entry name",
            { details: { reason: "writable_resume_invalid_path" } },
          );
        }
        await hashEntry(`${relPath}/${child}`);
      }

      return;
    }

    throw new MaisterError(
      "PRECONDITION",
      "Special file cannot be snapshotted for writable checkpoint",
      { details: { reason: "writable_resume_special_file" } },
    );
  };

  checkBounds(input.paths.length);
  for (const rawRelPath of input.paths)
    await hashEntry(normalizeAndValidateRelativePath(rawRelPath));

  return hash.digest("hex");
}
