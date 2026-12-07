import "server-only";

import { realpath } from "node:fs/promises";
import path from "node:path";

import { ADAPTER_SUPPORT } from "@/lib/acp-runners/adapter-support";
import { MaisterError } from "@/lib/errors";
import { localPackagesRoot } from "@/lib/instance-config";

const ADAPTER_CWD_DIRS = [
  ...new Set(
    ADAPTER_SUPPORT.flatMap((adapter) =>
      adapter.materialization.mode === "cwd-dir"
        ? [adapter.materialization.dir]
        : [],
    ),
  ),
];

export const LOCAL_PACKAGE_RUNTIME_EXCLUDES: readonly string[] = [
  ".maister/",
  ...ADAPTER_CWD_DIRS.map((dir) => `${dir}/`),
];

export const LOCAL_PACKAGE_INTERNAL_EXCLUDES: readonly string[] = [
  ".git/",
  ...LOCAL_PACKAGE_RUNTIME_EXCLUDES,
];

const INTERNAL_WORKING_DIR_SEGMENTS = new Set([
  ".git",
  ".maister",
  ...ADAPTER_CWD_DIRS,
]);
const UUID_SEGMENT_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isLocalPackageInternalPath(relPath: string): boolean {
  return relPath
    .split(/[\\/]+/)
    .filter((part) => part.length > 0)
    .some((part) => INTERNAL_WORKING_DIR_SEGMENTS.has(part));
}

export function isLocalPackageInternalEntryName(name: string): boolean {
  return INTERNAL_WORKING_DIR_SEGMENTS.has(name);
}

// (ADR-096) Absolute working-dir for a local package, derived from its slug —
// symmetric with the flows/worktrees roots. NEVER projected to clients.
export function localPackageWorkingDir(slug: string): string {
  return path.join(localPackagesRoot(), slug);
}

// A fresh package is assembled outside its final working directory. The
// operation UUID is server-generated and is validated again before it becomes
// a filesystem path, so a corrupted persisted state cannot escape the staging
// root during recovery.
export function localPackageCreationStagingDir(
  workingDir: string,
  operationId: string,
): string {
  if (!UUID_SEGMENT_PATTERN.test(operationId)) {
    throw new MaisterError(
      "CONFIG",
      "invalid local package creation operation id",
    );
  }

  return path.join(path.dirname(workingDir), ".maister-creation", operationId);
}

// (ADR-096) kebab a display name into a working-dir-safe slug stem.
export function slugifyName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);

  return base.length > 0 ? base : "package";
}

// (ADR-096, D5) Confine an UNTRUSTED (url/body-controlled) artifact path to the
// package working dir. Rejects absolute, leading-dash, NUL, `..`, `.git/`, and
// MAIster runtime metadata segments lexically, then re-checks against the
// realpath of the working dir and of the resolved file's parent
// (symlink-escape guard). Throws PRECONDITION on escape; CONFIG when the working
// dir itself is gone. Returns the resolved path.
export async function resolveWithinWorkingDir(
  workingDir: string,
  relPath: string,
): Promise<string> {
  if (
    !relPath ||
    relPath.includes("\0") ||
    relPath.startsWith("-") ||
    path.isAbsolute(relPath)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `invalid artifact path: ${JSON.stringify(relPath)}`,
    );
  }

  const parts = relPath.split(/[\\/]+/).filter((p) => p.length > 0);

  if (
    parts.some(
      (p) => p === ".." || p === "." || INTERNAL_WORKING_DIR_SEGMENTS.has(p),
    )
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `artifact path escapes the working dir: ${relPath}`,
    );
  }

  let realRoot: string;

  try {
    realRoot = await realpath(workingDir);
  } catch {
    throw new MaisterError(
      "CONFIG",
      `local-package working dir is missing: ${workingDir}`,
    );
  }

  const resolved = path.join(realRoot, ...parts);

  if (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep)) {
    throw new MaisterError(
      "PRECONDITION",
      `artifact path escapes the working dir: ${relPath}`,
    );
  }

  // `mkdir(…, { recursive: true })` and the file/git write that follow will
  // FOLLOW a symlink in any ALREADY-EXISTING path segment, so realpath-ing only
  // the immediate parent (and lexically falling back when it does not exist yet)
  // is insufficient: a working dir containing `link -> /outside` lets
  // `link/newdir/file` escape — `newdir` is created UNDER the symlink target.
  // Walk up to the NEAREST EXISTING ancestor and realpath IT; the leaf segments
  // that do not exist yet are created fresh under a real dir, never followed.
  // realRoot itself exists (realpath'd above), so the walk terminates inside it.
  let ancestor = path.dirname(resolved);

  for (;;) {
    let realAncestor: string;

    try {
      realAncestor = await realpath(ancestor);
    } catch {
      const parent = path.dirname(ancestor);

      if (parent === ancestor) break; // fs root — unreachable (realRoot exists)
      ancestor = parent;
      continue;
    }

    if (
      realAncestor !== realRoot &&
      !realAncestor.startsWith(realRoot + path.sep)
    ) {
      throw new MaisterError(
        "PRECONDITION",
        `artifact path escapes the working dir (symlink): ${relPath}`,
      );
    }
    break;
  }

  // Leaf-symlink guard: if the FINAL path already exists, realpath it (follows
  // any symlink) and require the real target to stay within the root — closes
  // symlink-LEAF read/write/copy escapes that the ancestor walk above (which
  // only covers not-yet-created intermediates) misses. A not-yet-existing leaf
  // (a new file / import entry) realpath-throws → skipped, which is correct
  // (nothing to follow yet; the validated ancestor will hold it).
  const realLeaf = await realpath(resolved).catch(() => null);

  if (
    realLeaf !== null &&
    realLeaf !== realRoot &&
    !realLeaf.startsWith(realRoot + path.sep)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `artifact path escapes the working dir (symlink): ${relPath}`,
    );
  }

  return resolved;
}
