import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import { MaisterError } from "./maister-error.ts";
import {
  inspectConfinedNestedGit,
  isWithinRoot,
} from "./writable-checkpoint-git.ts";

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
    if (entry.startsWith("160000 ")) {
      const tab = entry.indexOf("\t");

      if (tab === -1) {
        throw new MaisterError(
          "PRECONDITION",
          "Writable checkpoint encountered a malformed gitlink entry",
          { details: { reason: "writable_resume_invalid_path" } },
        );
      }
      paths.add(normalizeAndValidateRelativePath(entry.slice(tab + 1)));
    }
  }

  return [...paths].sort();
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
        const nested = await inspectConfinedNestedGit({
          absPath,
          dotGitPath,
          dotGitStat,
          openFlags,
          allowedNestedGitRoots,
          allowedCommonGitDirs,
          checkBounds,
          readNestedGit,
        });

        hash.update("nested-git\0");
        hash.update(nested.head);
        hash.update("\0status\0");
        hash.update(nested.status);
        hash.update("\0index\0");
        hash.update(nested.index);
        hash.update("\0");

        // Hash only dirty/untracked entries and grandchild gitlinks inside the
        // nested checkout so clean tracked files, ignored trees (node_modules),
        // and internal `.git/` objects never blow snapshot limits.
        const nestedPaths = writableCheckpointPaths(
          nested.status,
          nested.index,
        );

        for (const nestedRel of nestedPaths) {
          if (nestedRel === ".git" || nestedRel.startsWith(".git/")) continue;
          await hashEntry(`${relPath}/${nestedRel}`);
        }

        return;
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
