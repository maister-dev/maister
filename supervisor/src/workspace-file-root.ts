import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";

import { SupervisorError } from "./types";
import { isUnderRoot } from "./workspace-roots";

export type WorkspaceFileRoot = Readonly<{
  path: string;
  realPath: string;
  dev: string;
  ino: string;
  birthtimeNs: string;
}>;

export type WorkspaceFileRoots = Readonly<{
  workspace: WorkspaceFileRoot;
  repo?: WorkspaceFileRoot;
}>;

export function invalidFileRefError(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "Referenced workspace file is invalid or unavailable",
    { details: { reason: "invalid_file_reference" } },
  );
}

export function operationalPathUnsafeError(
  message = "Managed workspace path failed canonical directory safety checks",
  cause?: unknown,
): SupervisorError {
  const errnoCode =
    cause && typeof cause === "object" && "code" in cause
      ? String((cause as NodeJS.ErrnoException).code)
      : undefined;

  return new SupervisorError("PRECONDITION", message, {
    ...(cause !== undefined ? { cause } : {}),
    details: {
      reason: "operational_preparation_path_unsafe",
      ...(errnoCode ? { errnoCode } : {}),
    },
  });
}

/**
 * Verifies that `candidatePath` is an existing, non-symlink, canonical directory
 * using `lstat` + `O_NOFOLLOW` open + `fstat` inode/device equality and optional
 * parent containment. Rejects symlink leaves and replaced ancestors fail-closed.
 */
export async function assertCanonicalDirectoryNoFollow(
  candidatePath: string,
  expectedParent?: string,
): Promise<WorkspaceFileRoot> {
  if (expectedParent !== undefined) {
    if (!isUnderRoot(expectedParent, candidatePath)) {
      throw operationalPathUnsafeError(
        "Managed workspace directory escaped its approved parent root",
      );
    }
    try {
      if ((await realpath(expectedParent)) !== expectedParent) {
        throw operationalPathUnsafeError(
          "Managed workspace parent root is no longer canonical",
        );
      }
    } catch (error) {
      if (error instanceof SupervisorError) throw error;
      throw operationalPathUnsafeError(
        "Managed workspace parent root is unavailable",
        error,
      );
    }
  }

  let lstatInfo: BigIntStats;

  try {
    lstatInfo = await lstat(candidatePath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    throw operationalPathUnsafeError(
      "Managed workspace path could not be inspected",
      error,
    );
  }

  if (lstatInfo.isSymbolicLink() || !lstatInfo.isDirectory()) {
    throw operationalPathUnsafeError(
      "Managed workspace path is a symlink or non-directory",
    );
  }

  if (process.platform === "win32") {
    try {
      const resolved = await realpath(candidatePath);

      if (resolved !== candidatePath) {
        throw operationalPathUnsafeError(
          "Managed workspace path ancestor is not canonical",
        );
      }
      const second = await lstat(candidatePath, { bigint: true });

      if (
        second.isSymbolicLink() ||
        !second.isDirectory() ||
        second.dev !== lstatInfo.dev ||
        second.ino !== lstatInfo.ino
      ) {
        throw operationalPathUnsafeError(
          "Managed workspace directory changed during verification",
        );
      }

      return {
        path: candidatePath,
        realPath: resolved,
        dev: String(second.dev),
        ino: String(second.ino),
        birthtimeNs: String(second.birthtimeNs),
      };
    } catch (error) {
      if (error instanceof SupervisorError) throw error;
      throw operationalPathUnsafeError(
        "Managed workspace directory failed canonical verification",
        error,
      );
    }
  }

  const flags =
    constants.O_RDONLY |
    (constants.O_DIRECTORY ?? 0) |
    (constants.O_NOFOLLOW ?? 0);
  let handle: Awaited<ReturnType<typeof open>> | null = null;

  try {
    handle = await open(candidatePath, flags);
    const fstatInfo = await handle.stat({ bigint: true });

    if (
      !fstatInfo.isDirectory() ||
      fstatInfo.dev !== lstatInfo.dev ||
      fstatInfo.ino !== lstatInfo.ino
    ) {
      throw operationalPathUnsafeError(
        "Managed workspace directory changed during verification",
      );
    }
    const resolved = await realpath(candidatePath);

    if (resolved !== candidatePath) {
      throw operationalPathUnsafeError(
        "Managed workspace path ancestor is not canonical",
      );
    }

    return {
      path: candidatePath,
      realPath: resolved,
      dev: String(fstatInfo.dev),
      ino: String(fstatInfo.ino),
      birthtimeNs: String(fstatInfo.birthtimeNs),
    };
  } catch (error) {
    if (error instanceof SupervisorError) throw error;
    throw operationalPathUnsafeError(
      "Managed workspace directory failed O_NOFOLLOW verification",
      error,
    );
  } finally {
    await handle?.close().catch(() => {});
  }
}

// Keep the spelling authorized by the host as well as its canonical directory.
// A platform alias such as /var on macOS must keep resolving to that directory.
export async function captureWorkspaceFileRoot(
  path: string,
  expectedRealPath?: string,
): Promise<WorkspaceFileRoot> {
  try {
    const realPath = await realpath(path);

    if (expectedRealPath !== undefined && realPath !== expectedRealPath)
      throw invalidFileRefError();
    const stat = await lstat(realPath, { bigint: true });

    if (!stat.isDirectory() || (await realpath(realPath)) !== realPath)
      throw invalidFileRefError();

    return {
      path,
      realPath,
      dev: String(stat.dev),
      ino: String(stat.ino),
      birthtimeNs: String(stat.birthtimeNs),
    };
  } catch {
    throw invalidFileRefError();
  }
}

export async function verifyWorkspaceFileRoot(
  root: WorkspaceFileRoot,
): Promise<void> {
  const current = await captureWorkspaceFileRoot(root.path, root.realPath);

  if (
    current.dev !== root.dev ||
    current.ino !== root.ino ||
    current.birthtimeNs !== root.birthtimeNs
  )
    throw invalidFileRefError();
}
