import { lstat, realpath } from "node:fs/promises";

import { SupervisorError } from "./types";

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
