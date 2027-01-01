import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import { MaisterError } from "./maister-error";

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

function isWithinRoot(rootReal: string, candidate: string): boolean {
  const rel = path.relative(rootReal, candidate);

  return (
    rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

/** Hash exact working-tree content with a single budget across all nested checkouts.
 * Each owner runs Git through its own execution and environment policy. */
export async function digestWritableEntries(input: Readonly<{
  rootReal: string;
  paths: readonly string[];
  prefix: readonly string[];
  startedAt: number;
  limits?: LocalWorktreeDigestLimits;
  readNestedGit: (cwd: string, args: readonly string[]) => Promise<string>;
}>): Promise<string> {
  const { rootReal, limits, startedAt, readNestedGit } = input;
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

      const handle = await open(absPath, openFlags);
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

        // Submodules / linked worktrees store their gitdir outside the working
        // directory via a `.git` file; probe HEAD and index so HEAD/staging
        // mutations inside the submodule change statusDigest deterministically.
        if (dotGitStat.isFile()) {
          const nestedHead = (await readNestedGit(
            absPath,
            ["-c", "core.fsmonitor=false", "rev-parse", "--verify", "HEAD"],
          )).trim();
          const nestedIndex = await readNestedGit(
            absPath,
            ["-c", "core.fsmonitor=false", "ls-files", "-s", "-z"],
          );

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
  for (const relPath of input.paths) await hashEntry(relPath);

  return hash.digest("hex");
}
