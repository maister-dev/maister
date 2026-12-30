import type { Logger } from "pino";
import type {
  PreparedWorkspace,
  WorkspacePrepareRequest,
} from "../../runtime/workspace-prepare";
import type { HostState, WorkspaceRow } from "./host-state";
import type { WorkspaceFileRoot } from "./workspace-file-root";
import type { WorkspaceRegistry } from "./workspace-registry";

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstat, mkdir, open, readdir, readlink, realpath, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import pino from "pino";

import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import { parseRetainedArchiveRef, workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import {
  SqliteFileLockTimeoutError,
  withSqliteFileLock,
} from "./sqlite-file-lock";
import { SupervisorError } from "./types";
import {
  assertCanonicalDirectoryNoFollow,
  operationalPathUnsafeError,
  verifyWorkspaceFileRoot,
} from "./workspace-file-root";
import { isUnderRoot } from "./workspace-roots";
import {
  executeWorkspaceGit,
  nativeGitPath,
  repositoryGitPolicy,
} from "./workspace-source";
import { privateDirectory } from "./workspace-paths";
import { supportsProtectedWorkspaceInputs } from "./workspace-platform";

export { privateDirectory };

const defaultFenceLogger = pino({
  name: "supervisor.workspace-fence",
  level: process.env.LOG_LEVEL ?? "info",
});

function workspaceRefused(message: string): SupervisorError {
  return new SupervisorError("PRECONDITION", message, {
    details: { reason: "workspace_rejected" },
  });
}

export function operationalWorkspaceLockKey(
  storeId: string,
  canonicalPath: string,
): string {
  return workspaceEvidenceDigest(["operational-lock.v1", storeId, canonicalPath]);
}

export type OperationalResourceLockRequest = Readonly<{
  managedRoot: string;
  storeId: string;
  repositoryCacheSources?: readonly string[];
  repositoryCacheLockPaths?: readonly string[];
  primaryPath?: string;
  contextPaths?: readonly string[];
  runtimePath?: string;
  waitMs?: number;
  logger?: Logger;
}>;

export type OperationalResourceLocksHeld = Readonly<{
  orderedLockPaths: readonly string[];
}>;

/**
 * Acquires workspace locks in strict canonical order to prevent cross-process deadlocks:
 * 1. Deduplicated, lexicographically sorted repository cache locks
 * 2. Primary workspace lock keyed by sha256(storeId + canonicalPath)
 * 3. Deduplicated, lexicographically sorted context workspace locks
 * 4. Runtime directory lock
 */
export async function withOperationalResourceLocks<T>(
  request: OperationalResourceLockRequest,
  effect: (locks: OperationalResourceLocksHeld) => Promise<T>,
): Promise<T> {
  const logger = request.logger ?? defaultFenceLogger;
  const canonicalManagedRoot = await assertCanonicalDirectoryNoFollow(
    request.managedRoot,
  );
  const repositoryRoot = await privateDirectory(
    canonicalManagedRoot.realPath,
    "repositories",
  );
  const lockDirectory = await privateDirectory(
    canonicalManagedRoot.realPath,
    "locks",
  );

  const orderedLockPaths: string[] = [];
  const seen = new Set<string>();
  const addUnique = (lockPath: string): void => {
    if (seen.has(lockPath)) return;
    seen.add(lockPath);
    orderedLockPaths.push(lockPath);
  };

  // Tier 1: Deduplicated sorted repository cache locks (same mutex file as withRepositoryCache)
  const cacheLockPaths = [
    ...new Set([
      ...(request.repositoryCacheSources ?? []).map((source) =>
        join(repositoryRoot, workspaceEvidenceDigest(source)),
      ),
      ...(request.repositoryCacheLockPaths ?? []),
    ]),
  ].sort();
  for (const lockPath of cacheLockPaths) addUnique(lockPath);

  // Tier 2: Primary workspace lock keyed by storeId + canonicalPath
  if (request.primaryPath !== undefined) {
    addUnique(
      join(
        lockDirectory,
        operationalWorkspaceLockKey(request.storeId, request.primaryPath),
      ),
    );
  }

  // Tier 3: Deduplicated sorted context workspace locks
  const contextLockPaths = [
    ...new Set(
      (request.contextPaths ?? []).map((ctxPath) =>
        join(
          lockDirectory,
          operationalWorkspaceLockKey(request.storeId, ctxPath),
        ),
      ),
    ),
  ].sort();
  for (const lockPath of contextLockPaths) addUnique(lockPath);

  // Tier 4: Runtime directory lock
  if (request.runtimePath !== undefined) {
    addUnique(
      join(
        lockDirectory,
        operationalWorkspaceLockKey(
          request.storeId,
          `runtime:${request.runtimePath}`,
        ),
      ),
    );
  }

  logger.debug(
    {
      lockCount: orderedLockPaths.length,
      cacheCount: cacheLockPaths.length,
      contextCount: contextLockPaths.length,
      hasPrimary: request.primaryPath !== undefined,
      hasRuntime: request.runtimePath !== undefined,
    },
    "acquiring operational resource locks in canonical order",
  );

  const acquireAt = async (index: number): Promise<T> => {
    if (index >= orderedLockPaths.length) {
      return effect({ orderedLockPaths });
    }
    try {
      return await withSqliteFileLock(
        orderedLockPaths[index],
        () => acquireAt(index + 1),
        request.waitMs,
      );
    } catch (error) {
      if (error instanceof SqliteFileLockTimeoutError) {
        logger.warn(
          {
            reason: "operation_busy",
            lockIndex: index,
            lockCount: orderedLockPaths.length,
          },
          "operational resource lock acquisition timed out",
        );
        throw new SupervisorError(
          "CONFLICT",
          "The workspace resource is currently busy with another operation",
          { details: { reason: "operation_busy" } },
        );
      }
      throw error;
    }
  };

  return acquireAt(0);
}

export async function realDirectory(path: string): Promise<string | null> {
  try {
    const verified = await assertCanonicalDirectoryNoFollow(path);
    return verified.realPath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Git creates the checkout using the host umask. Seal the private ancestor fence
 * and enforce platform-appropriate worktree permissions without breaking Linux
 * read-only Live Preview containers (UID 65532) when isolation is disabled. */
async function secureNewWorktree(
  path: string,
  parent: string,
): Promise<WorkspaceFileRoot> {
  const parentRoot = await assertCanonicalDirectoryNoFollow(parent);
  const parentHandle = await open(
    parentRoot.realPath,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const parentInfo = await parentHandle.stat({ bigint: true });
    if (
      !parentInfo.isDirectory() ||
      Number(parentInfo.uid) !== process.geteuid?.() ||
      (Number(parentInfo.mode) & 0o7777) !== 0o700
    )
      throw operationalPathUnsafeError("Managed workspaces parent is not private");
  } finally {
    await parentHandle.close();
  }

  const root = await assertCanonicalDirectoryNoFollow(path, parent);
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );

  try {
    const info = await handle.stat({ bigint: true });

    if (
      !info.isDirectory() ||
      Number(info.uid) !== process.geteuid?.() ||
      String(info.dev) !== root.dev ||
      String(info.ino) !== root.ino ||
      String(info.birthtimeNs) !== root.birthtimeNs
    )
      throw operationalPathUnsafeError(
        "New worktree owner or identity changed",
      );
    if (process.platform === "darwin") {
      // Darwin's Seatbelt coalition gate requires 0700 on the worktree root.
      await handle.chmod(0o700);
      if (((await handle.stat()).mode & 0o7777) !== 0o700)
        throw operationalPathUnsafeError("New worktree is not private");
    } else {
      // On Linux, the 0700 `runs/` ancestor blocks other local host users,
      // while normalizing the worktree tree under UMask=0077 keeps owner-only
      // write (no group/other write) and allows unprivileged read-only Live
      // Preview containers (UID 65532) to traverse and read nested files.
      const grant = await grantLinuxPreviewReadAccess(root.realPath, {
        expectedParent: parentRoot.realPath,
        expectedRoot: root,
      });
      if (!grant.granted)
        throw operationalPathUnsafeError(
          grant.rejectedReason === "multiply_linked_file"
            ? "New worktree contains a multiply linked file"
            : "New worktree failed preview permission confinement",
        );
      if (((await handle.stat()).mode & 0o022) !== 0)
        throw operationalPathUnsafeError("New worktree is group or world writable");
    }
    await verifyWorkspaceFileRoot(root);

    return root;
  } finally {
    await handle.close();
  }
}

const MAX_PREVIEW_PERMISSION_WALK_ENTRIES = 100_000;
const MAX_PREVIEW_PERMISSION_WALK_DEPTH = 128;

export type LinuxPreviewPermissionGrantResult = Readonly<{
  granted: boolean;
  truncated: boolean;
  rejectedReason?: "multiply_linked_file" | "ancestor_changed" | "permission_io";
}>;

/**
 * Ensures a supervisor-owned worktree tree (living under a verified private
 * 0700 managed parent directory) is readable and traversable by read-only
 * Live Preview containers running as UID 65532 even when the installed systemd
 * service uses UMask=0077. Pins the verified parent and root descriptors across
 * the entire traversal, steps directory-by-directory using descriptor-relative
 * `/proc/self/fd` opens on Linux (with non-Linux ancestor-inode verification
 * for unit tests), rejects multiply linked files (`nlink !== 1`), strips
 * SUID/SGID/sticky and group/world write bits, leaves `.git` private, and never
 * crosses filesystem devices.
 */
export async function grantLinuxPreviewReadAccess(
  worktreePath: string,
  opts?: Readonly<{
    force?: boolean;
    maxEntries?: number;
    expectedParent?: string;
    expectedRoot?: WorkspaceFileRoot;
    onBeforeDirectoryStep?: (relativePath: string) => Promise<void> | void;
  }>,
): Promise<LinuxPreviewPermissionGrantResult> {
  if (!opts?.force && process.platform !== "linux")
    return { granted: false, truncated: false };
  const euid = process.geteuid?.();
  const ioFailure = { granted: false, truncated: false, rejectedReason: "permission_io" } as const;
  const maxEntries = opts?.maxEntries ?? MAX_PREVIEW_PERMISSION_WALK_ENTRIES;
  const useProcSelfFd = process.platform === "linux";
  const dirFlags =
    constants.O_RDONLY |
    constants.O_DIRECTORY |
    constants.O_NOFOLLOW |
    constants.O_NONBLOCK;
  const openFlags =
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

  // Require a private 0700 supervisor-owned parent directory (e.g. managed
  // `runs/`) so host-referenced `mode: "directory"` paths outside managed
  // roots are never broadened to world-readable.
  const parentPath = dirname(worktreePath);
  const worktreeLeaf = basename(worktreePath);

  if (
    !worktreeLeaf ||
    worktreeLeaf === "." ||
    worktreeLeaf === ".." ||
    worktreeLeaf.includes("/") ||
    join(parentPath, worktreeLeaf) !== worktreePath ||
    (opts?.expectedParent !== undefined && parentPath !== opts.expectedParent)
  )
    return { granted: false, truncated: false };

  let parentHandle;
  try {
    parentHandle = await open(parentPath, dirFlags);
  } catch {
    return { granted: false, truncated: false };
  }

  let rootHandle;
  try {
    const parentInfo = await parentHandle.stat({ bigint: true });

    if (
      !parentInfo.isDirectory() ||
      (euid !== undefined && Number(parentInfo.uid) !== euid) ||
      (Number(parentInfo.mode) & 0o7777) !== 0o700
    )
      return { granted: false, truncated: false };

    const parentRealPath = useProcSelfFd
      ? await readlink(`/proc/self/fd/${parentHandle.fd}`).catch(() => null)
      : await realpath(parentPath).catch(() => null);

    if (!parentRealPath) return { granted: false, truncated: false };
    if (
      (useProcSelfFd || opts?.expectedParent !== undefined) &&
      parentRealPath !== parentPath
    )
      return { granted: false, truncated: false };

    const expectedRootRealPath = join(parentRealPath, worktreeLeaf);

    if (useProcSelfFd) {
      try {
        rootHandle = await open(
          `/proc/self/fd/${parentHandle.fd}/${worktreeLeaf}`,
          dirFlags,
        );
      } catch {
        return { granted: false, truncated: false };
      }
    } else {
      const linkInfo = await lstat(worktreePath, { bigint: true }).catch(
        () => null,
      );

      if (!linkInfo || linkInfo.isSymbolicLink() || !linkInfo.isDirectory())
        return { granted: false, truncated: false };
      try {
        rootHandle = await open(worktreePath, dirFlags);
      } catch {
        return { granted: false, truncated: false };
      }
      const openedRootInfo = await rootHandle.stat({ bigint: true });

      if (
        openedRootInfo.dev !== linkInfo.dev ||
        openedRootInfo.ino !== linkInfo.ino
      )
        return {
          granted: false,
          truncated: false,
          rejectedReason: "ancestor_changed",
        };
      const rootReal = await realpath(worktreePath).catch(() => null);

      if (rootReal !== expectedRootRealPath)
        return {
          granted: false,
          truncated: false,
          rejectedReason: "ancestor_changed",
        };
    }

    const rootInfo = await rootHandle.stat({ bigint: true });

    if (
      !rootInfo.isDirectory() ||
      rootInfo.dev !== parentInfo.dev ||
      (euid !== undefined && Number(rootInfo.uid) !== euid)
    )
      return { granted: false, truncated: false };
    if (
      opts?.expectedRoot &&
      (String(rootInfo.dev) !== opts.expectedRoot.dev ||
        String(rootInfo.ino) !== opts.expectedRoot.ino ||
        String(rootInfo.birthtimeNs) !== opts.expectedRoot.birthtimeNs)
    )
      return {
        granted: false,
        truncated: false,
        rejectedReason: "ancestor_changed",
      };

    const rootDev = rootInfo.dev;
    const rootIno = rootInfo.ino;
    const rootCurrent = Number(rootInfo.mode) & 0o7777;
    const rootTarget = ((rootCurrent & 0o0777) & ~0o022) | 0o055;

    if (rootCurrent !== rootTarget) await rootHandle.chmod(rootTarget);

    // BFS prioritizes shallow application roots before deep dependency trees
    // while keeping both parentHandle and rootHandle pinned and opening every
    // descendant relative to verified directory descriptors/inodes.
    type QueueEntry = Readonly<{
      segments: readonly string[];
      inos: readonly bigint[];
    }>;
    const queue: QueueEntry[] = [{ segments: [], inos: [] }];
    let head = 0;
    let visited = 0;
    let truncated = false;

    while (head < queue.length) {
      const dir = queue[head++]!;

      if (dir.segments.length > 0 && opts?.onBeforeDirectoryStep) {
        await opts.onBeforeDirectoryStep(dir.segments.join("/"));
      }

      let dirHandle: FileHandle = rootHandle;
      let ownsDirHandle = false;
      const expectedDirIno =
        dir.inos.length > 0 ? dir.inos[dir.inos.length - 1]! : rootIno;
      const dirPath =
        dir.segments.length > 0
          ? join(worktreePath, ...dir.segments)
          : worktreePath;
      const expectedDirRealPath =
        dir.segments.length > 0
          ? join(expectedRootRealPath, ...dir.segments)
          : expectedRootRealPath;

      try {
        if (dir.segments.length > 0) {
          let curHandle: FileHandle = rootHandle;
          let curPath = worktreePath;

          for (let i = 0; i < dir.segments.length; i++) {
            const seg = dir.segments[i]!;
            const expectedStepIno = dir.inos[i]!;

            curPath = join(curPath, seg);
            let nextHandle: FileHandle | null;

            try {
              if (useProcSelfFd) {
                nextHandle = await open(
                  `/proc/self/fd/${curHandle.fd}/${seg}`,
                  dirFlags,
                );
              } else {
                const segLink = await lstat(curPath, { bigint: true });

                if (segLink.isSymbolicLink() || !segLink.isDirectory()) {
                  return {
                    granted: false,
                    truncated: false,
                    rejectedReason: "ancestor_changed",
                  };
                }
                nextHandle = await open(curPath, dirFlags);
                const openedStep = await nextHandle.stat({ bigint: true });

                if (
                  openedStep.dev !== segLink.dev ||
                  openedStep.ino !== segLink.ino
                ) {
                  await nextHandle.close();

                  return {
                    granted: false,
                    truncated: false,
                    rejectedReason: "ancestor_changed",
                  };
                }
              }
            } catch (error) {
              const code = (error as NodeJS.ErrnoException).code;

              if (curHandle !== rootHandle) await curHandle.close();
              if (code === "ENOENT") {
                curHandle = rootHandle;
                ownsDirHandle = false;
                dirHandle = rootHandle;
                // Directory vanished between enqueue and dequeue; skip safely.
                nextHandle = null;
                break;
              }

              return {
                granted: false,
                truncated: false,
                rejectedReason: "ancestor_changed",
              };
            }

            if (curHandle !== rootHandle) await curHandle.close();
            const stepInfo = await nextHandle.stat({ bigint: true });

            if (
              !stepInfo.isDirectory() ||
              stepInfo.dev !== rootDev ||
              stepInfo.ino !== expectedStepIno ||
              (euid !== undefined && Number(stepInfo.uid) !== euid)
            ) {
              await nextHandle.close();

              return {
                granted: false,
                truncated: false,
                rejectedReason: "ancestor_changed",
              };
            }
            curHandle = nextHandle;
          }
          if (curHandle === rootHandle) continue;
          dirHandle = curHandle;
          ownsDirHandle = true;
        }

        let entries: string[];

        try {
          if (useProcSelfFd) {
            entries = await readdir(`/proc/self/fd/${dirHandle.fd}`);
          } else {
            const liveReal = await realpath(dirPath);
            const liveLink = await lstat(dirPath, { bigint: true });

            if (
              liveReal !== expectedDirRealPath ||
              liveLink.isSymbolicLink() ||
              liveLink.dev !== rootDev ||
              liveLink.ino !== expectedDirIno
            ) {
              return {
                granted: false,
                truncated: false,
                rejectedReason: "ancestor_changed",
              };
            }
            entries = await readdir(dirPath);
          }
        } catch {
          return ioFailure;
        }

        for (const name of entries) {
          if (
            name === "." ||
            name === ".." ||
            name.includes("/") ||
            name.toLowerCase() === ".git"
          )
            continue;
          if (visited >= maxEntries) {
            truncated = true;
            break;
          }
          visited++;

          const childPath = useProcSelfFd
            ? `/proc/self/fd/${dirHandle.fd}/${name}`
            : join(dirPath, name);
          const childLink = await lstat(childPath, { bigint: true });

          // Never open special nodes. Keep O_NOFOLLOW and compare the pinned
          // inode as the entry can change between lstat and open.
          if (!childLink.isDirectory() && !childLink.isFile()) continue;
          if (!useProcSelfFd && await realpath(dirPath) !== expectedDirRealPath)
            return { granted: false, truncated: false, rejectedReason: "ancestor_changed" };
          const entryHandle = await open(childPath, openFlags);

          try {
            const info = await entryHandle.stat({ bigint: true });

            if (info.dev !== childLink.dev || info.ino !== childLink.ino)
              return { granted: false, truncated: false, rejectedReason: "ancestor_changed" };
            if (info.dev !== rootDev || info.isSymbolicLink()) continue;
            if (euid !== undefined && Number(info.uid) !== euid) continue;
            const mode = Number(info.mode) & 0o7777;

            if (info.isDirectory()) {
              const target = ((mode & 0o0777) & ~0o022) | 0o055;

              if (mode !== target) await entryHandle.chmod(target);
              if (dir.segments.length >= MAX_PREVIEW_PERMISSION_WALK_DEPTH)
                return { granted: true, truncated: true };
              queue.push({
                segments: [...dir.segments, name],
                inos: [...dir.inos, info.ino],
              });
            } else if (info.isFile()) {
              if (info.nlink !== 1n) {
                return {
                  granted: false,
                  truncated: false,
                  rejectedReason: "multiply_linked_file",
                };
              }
              const execBits = (mode & 0o100) !== 0 ? 0o011 : 0;
              const target =
                ((mode & 0o0777) & ~0o022) | 0o044 | execBits;

              if (mode !== target) await entryHandle.chmod(target);
            }
          } finally {
            await entryHandle.close();
          }
        }
      } finally {
        if (ownsDirHandle && dirHandle !== rootHandle) await dirHandle.close();
      }
      if (truncated) break;
    }

    return { granted: true, truncated };
  } catch (error) {
    if (error instanceof Error && "code" in error) return ioFailure;
    throw error;
  } finally {
    if (rootHandle) await rootHandle.close().catch(() => {});
    await parentHandle.close().catch(() => {});
  }
}

async function assertUnrewrittenSourceAddress(
  source: string,
  repositoryPath: string,
  logger: Logger,
): Promise<void> {
  const policy = repositoryGitPolicy();
  const cacheKey = workspaceEvidenceDigest(source);
  // Check the saved repository-local cache binding and reject repo-local
  // insteadOf/pushInsteadOf/pushurl/[include] tampering while allowing
  // operator-configured host-account HOME/.gitconfig URL rewrites.
  const localOnly = { ignoreGlobalConfig: true } as const;

  const [localOrigin, fetchUrls, pushUrls, lsRemoteUrl] = await Promise.all([
    executeWorkspaceGit(
      [
        ...policy,
        "-C",
        repositoryPath,
        "config",
        "--local",
        "--get-all",
        "remote.origin.url",
      ],
      localOnly,
    ),
    executeWorkspaceGit(
      [...policy, "-C", repositoryPath, "remote", "get-url", "--all", "origin"],
      localOnly,
    ),
    executeWorkspaceGit(
      [
        ...policy,
        "-C",
        repositoryPath,
        "remote",
        "get-url",
        "--push",
        "--all",
        "origin",
      ],
      localOnly,
    ),
    executeWorkspaceGit(
      [...policy, "-C", repositoryPath, "ls-remote", "--get-url", "--", source],
      localOnly,
    ),
  ]);

  if (
    localOrigin !== source ||
    fetchUrls !== source ||
    pushUrls !== source ||
    lsRemoteUrl !== source
  ) {
    logger.error(
      {
        reason: "operational_preparation_path_unsafe",
        check:
          localOrigin !== source
            ? "local-origin"
            : fetchUrls !== source
              ? "remote-get-url"
              : pushUrls !== source
                ? "remote-get-url-push"
                : "ls-remote-get-url",
        cacheKey,
      },
      "rejected mismatched or rewritten private Git cache remote",
    );
    throw operationalPathUnsafeError(
      "the private Git cache no longer matches its approved source",
    );
  }
}

async function ensureRepositoryCacheLocked(
  source: string,
  repositoryPath: string,
  assertOwner?: () => void,
  logger: Logger = defaultFenceLogger,
): Promise<string> {
  assertOwner?.();
  const policy = repositoryGitPolicy();
  let createdCache = false;
  try {
    if (!(await realDirectory(repositoryPath))) {
      await mkdir(repositoryPath, { mode: 0o700 });
      createdCache = true;
      await executeWorkspaceGit([...policy, "-C", repositoryPath, "init", "-q"]);
      await executeWorkspaceGit([
        ...policy,
        "-C",
        repositoryPath,
        "remote",
        "add",
        "origin",
        source,
      ]);
    }
    await assertUnrewrittenSourceAddress(source, repositoryPath, logger);

    return repositoryPath;
  } catch (error) {
    if (createdCache) {
      await rm(repositoryPath, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

export async function withRepositoryCache<T>(
  source: string,
  managedRoot: string,
  use: (repositoryPath: string) => Promise<T>,
  assertOwner?: () => void,
  logger: Logger = defaultFenceLogger,
): Promise<T> {
  const cacheKey = workspaceEvidenceDigest(source);
  const repositoryRoot = await privateDirectory(managedRoot, "repositories");
  const repositoryPath = join(repositoryRoot, cacheKey);

  return withSqliteFileLock(repositoryPath, async () => {
    await ensureRepositoryCacheLocked(source, repositoryPath, assertOwner, logger);
    return use(repositoryPath);
  });
}

type RetainedArchiveSource = Readonly<{
  state: HostState;
  repositoryId: string;
  ref: string;
}>;

async function assertRetainedArchiveLocked(
  archive: RetainedArchiveSource,
  repositoryPath: string,
  commit: string,
): Promise<void> {
  const identity = parseRetainedArchiveRef(archive.ref);
  const workspace = identity && archive.state.getWorkspace(identity.handle);
  const unavailable = new SupervisorError(
    "PRECONDITION",
    "The retained archive does not match the released workspace or its pinned revision",
    { details: { reason: "source_commit_unavailable" } },
  );
  if (
    !identity || !workspace?.releasedAt ||
    workspace.projectSlug !== archive.repositoryId ||
    workspace.repoPath !== repositoryPath ||
    archive.state.getWorkspaceExecutionState(identity.handle)?.generation !== identity.generation ||
    !GIT_OBJECT_ID.test(commit)
  ) throw unavailable;

  const observed = await executeWorkspaceGit([
    ...repositoryGitPolicy(), "--no-replace-objects", "-C", repositoryPath,
    "for-each-ref", "--format=%(refname) %(objectname) %(objecttype) %(symref)", archive.ref,
  ]);
  if (observed !== `${archive.ref} ${commit} commit`) throw unavailable;
}

/** Only the owning host can prove a released snapshot in its private repository cache. */
export async function verifyRetainedArchiveSource(
  input: RetainedArchiveSource & Readonly<{ runtimeRoot: string; source: string; commit: string }>,
): Promise<void> {
  const managedRoot = await privateDirectory(
    await privateDirectory(await realpath(input.runtimeRoot), ".maister"),
    "managed-workspaces",
  );

  return withRepositoryCache(input.source, managedRoot, (repositoryPath) =>
    assertRetainedArchiveLocked(input, repositoryPath, input.commit),
  );
}

async function fetchWorkspaceCommit(
  repositoryPath: string,
  source: string,
  commit: string,
): Promise<void> {
  const policy = repositoryGitPolicy();
  try {
    await executeWorkspaceGit([
      ...policy,
      "-C",
      repositoryPath,
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "--",
      "origin",
      commit,
    ]);
  } catch {
    throw new SupervisorError(
      "PRECONDITION",
      "The pinned commit could not be fetched from the approved Git source",
      { details: { reason: "source_commit_unavailable" } },
    );
  }
}

export async function verifyWorkspaceSourcePin(
  input: Readonly<{
    runtimeRoot: string;
    source: string;
    commit: string;
    pin: string;
  }>,
): Promise<string> {
  const { runtimeRoot, source, commit, pin } = input;
  if (pin.toLowerCase() === commit) return commit;
  const managedRoot = await privateDirectory(
    await realpath(runtimeRoot),
    "managed-workspaces",
  );
  const policy = repositoryGitPolicy();

  return withRepositoryCache(source, managedRoot, async (repositoryPath) => {
    await fetchWorkspaceCommit(repositoryPath, source, commit);
    try {
      const resolved = await executeWorkspaceGit([
        ...policy,
        "-C",
        repositoryPath,
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${pin}^{commit}`,
      ]);
      if (!GIT_OBJECT_ID.test(resolved))
        throw workspaceRefused("The pin is not a Git commit");
      await executeWorkspaceGit([
        ...policy,
        "-C",
        repositoryPath,
        "merge-base",
        "--is-ancestor",
        resolved,
        commit,
      ]);

      return resolved;
    } catch {
      throw new SupervisorError(
        "PRECONDITION",
        "The pinned commit is unresolved or outside the approved branch history",
        { details: { reason: "source_commit_unavailable" } },
      );
    }
  });
}

async function rollbackCreatedWorktree(args: {
  repositoryPath: string;
  source: string;
  workspacePath: string;
  branchRef?: string | null;
  branchSha?: string | null;
  logger: Logger;
}): Promise<void> {
  const { repositoryPath, source, workspacePath, branchRef, branchSha, logger } =
    args;
  const policy = repositoryGitPolicy();
  logger.warn(
    {
      hasBranch: Boolean(branchRef),
    },
    "rolling back uncommitted worktree preparation after failure",
  );
  try {
    await executeWorkspaceGit([
      ...policy,
      "-C",
      repositoryPath,
      "worktree",
      "remove",
      "--force",
      "--",
      workspacePath,
    ]);
  } catch {
    await rm(workspacePath, { recursive: true, force: true }).catch(() => {});
  }
  await executeWorkspaceGit([
    ...policy,
    "-C",
    repositoryPath,
    "worktree",
    "prune",
  ]).catch(() => {});
  if (branchRef) {
    const deleteArgs = branchSha
      ? ["update-ref", "-d", branchRef, branchSha]
      : ["update-ref", "-d", branchRef];
    await executeWorkspaceGit([...policy, "-C", repositoryPath, ...deleteArgs]).catch(
      () => {},
    );
  }
}

async function prepareGitWorktreeLocked(args: {
  source: string;
  repositoryPath: string;
  workspacePath: string;
  commit: string;
  archive?: RetainedArchiveSource;
  branchName?: string;
  assertOwner: () => void;
  assertMayCreate?: () => void;
  logger?: Logger;
}): Promise<{
  path: string;
  repositoryPath: string;
  observedCommit: string;
  createdCheckout: boolean;
  createdBranchRef: string | null;
}> {
  const { source, repositoryPath, workspacePath, commit, branchName, assertOwner } =
    args;
  const logger = args.logger ?? defaultFenceLogger;
  const policy = repositoryGitPolicy();

  await ensureRepositoryCacheLocked(source, repositoryPath, assertOwner, logger);
  assertOwner();
  if (args.archive) await assertRetainedArchiveLocked(args.archive, repositoryPath, commit);

  let createdCheckout = false;
  let createdBranchRef: string | null = null;

  try {
    if (!(await realDirectory(workspacePath))) {
      args.assertMayCreate?.();
      if (!args.archive) await fetchWorkspaceCommit(repositoryPath, source, commit);
      const kind = await executeWorkspaceGit([
        ...policy,
        "-C",
        repositoryPath,
        "cat-file",
        "-t",
        commit,
      ]);
      if (kind !== "commit")
        throw workspaceRefused("the pinned Git object is not a commit");
      assertOwner();
      args.assertMayCreate?.();
      if (branchName !== undefined) {
        const ref = `refs/heads/${branchName}`;
        const existingRef = await executeWorkspaceGit([
          ...policy,
          "-C",
          repositoryPath,
          "for-each-ref",
          "--format=%(refname)",
          ref,
        ]);
        if (existingRef === ref) {
          throw new SupervisorError(
            "CONFLICT",
            "The operational branch ref already exists in the repository cache",
            { details: { reason: "workspace_rejected" } },
          );
        }
        await executeWorkspaceGit([
          ...policy,
          "-C",
          repositoryPath,
          "worktree",
          "add",
          "-b",
          branchName,
          "--",
          workspacePath,
          commit,
        ]);
        createdBranchRef = ref;
      } else {
        await executeWorkspaceGit([
          ...policy,
          "-C",
          repositoryPath,
          "worktree",
          "add",
          "--detach",
          "--",
          workspacePath,
          commit,
        ]);
      }
      createdCheckout = true;
    }

    const [observedCommit, commonDirectory, symbolicHead] = await Promise.all([
      executeWorkspaceGit([
        ...policy,
        "-C",
        workspacePath,
        "rev-parse",
        "--verify",
        "HEAD^{commit}",
      ]),
      executeWorkspaceGit([
        ...policy,
        "-C",
        workspacePath,
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
      ]),
      branchName !== undefined
        ? executeWorkspaceGit([
            ...policy,
            "-C",
            workspacePath,
            "rev-parse",
            "--symbolic-full-name",
            "HEAD",
          ])
        : Promise.resolve("HEAD"),
    ]);
    if (
      observedCommit !== commit ||
      nativeGitPath(commonDirectory) !== join(repositoryPath, ".git") ||
      (branchName !== undefined && symbolicHead !== `refs/heads/${branchName}`)
    )
      throw workspaceRefused(
        "the retained worktree differs from the pinned Git source",
      );

    return {
      path: workspacePath,
      repositoryPath,
      observedCommit,
      createdCheckout,
      createdBranchRef,
    };
  } catch (error) {
    if (createdCheckout) {
      await rollbackCreatedWorktree({
        repositoryPath,
        source,
        workspacePath,
        branchRef: createdBranchRef,
        branchSha: commit,
        logger,
      });
    }
    throw error;
  }
}

export async function prepareGitWorktree(args: {
  source: string;
  managedRoot: string;
  workspacePath: string;
  commit: string;
  branchName?: string;
  assertOwner: () => void;
  assertMayCreate?: () => void;
  logger?: Logger;
}): Promise<{ path: string; repositoryPath: string; observedCommit: string }> {
  const { source, managedRoot, workspacePath, commit, branchName, assertOwner } =
    args;
  const cacheKey = workspaceEvidenceDigest(source);
  const repositoryRoot = await privateDirectory(managedRoot, "repositories");
  const repositoryPath = join(repositoryRoot, cacheKey);

  return withSqliteFileLock(repositoryPath, async () => {
    const result = await prepareGitWorktreeLocked({
      source,
      repositoryPath,
      workspacePath,
      commit,
      branchName,
      assertOwner,
      assertMayCreate: args.assertMayCreate,
      logger: args.logger,
    });

    return {
      path: result.path,
      repositoryPath: result.repositoryPath,
      observedCommit: result.observedCommit,
    };
  });
}

async function reuseSharedRoot(
  state: HostState,
  parentHandle: string,
  parentGeneration: number,
): Promise<WorkspaceRow> {
  const workspace = state.getWorkspace(parentHandle);
  const execution = state.getWorkspaceExecutionState(parentHandle);
  if (
    !workspace?.repoPath ||
    workspace.kind !== "git_worktree" ||
    workspace.releasedAt ||
    !execution?.inputDigest ||
    execution.generation !== parentGeneration ||
    !(await realDirectory(workspace.realPath))
  )
    throw workspaceRefused(
      "the shared root no longer matches its retained generation",
    );
  if (!workspace.fileRoots)
    throw workspaceRefused(
      "the shared root lacks a retained file identity witness",
    );
  try {
    await verifyWorkspaceFileRoot(workspace.fileRoots.workspace);
    if (workspace.fileRoots.repo) {
      await verifyWorkspaceFileRoot(workspace.fileRoots.repo);
    }
  } catch {
    throw workspaceRefused(
      "the shared root no longer matches its retained file identity",
    );
  }

  return workspace;
}

export async function prepareOwnedWorkspace(args: {
  request: WorkspacePrepareRequest;
  source: string | null;
  state: HostState;
  registry: WorkspaceRegistry;
  runtimeRoot: string;
  assertOwner: () => void;
  assertMayCreate: () => void;
  logger?: Logger;
}): Promise<PreparedWorkspace> {
  const { request, source, state, registry, runtimeRoot, assertOwner } = args;
  const logger = args.logger ?? defaultFenceLogger;
  const { payload, owner } = request;
  const canonicalRuntimeRoot = await realpath(runtimeRoot);
  const managedPath = join(
    canonicalRuntimeRoot,
    ".maister",
    "managed-workspaces",
  );
  if (!registry.roots.some((root) => isUnderRoot(root, managedPath)))
    throw workspaceRefused(
      "managed workspace root is outside the configured host roots",
    );
  const managedRoot = await privateDirectory(
    await privateDirectory(canonicalRuntimeRoot, ".maister"),
    "managed-workspaces",
  );
  const directory = await privateDirectory(managedRoot, "runs");
  const managedRootIdentity =
    await assertCanonicalDirectoryNoFollow(managedRoot);
  const runsDirIdentity = await assertCanonicalDirectoryNoFollow(
    directory,
    managedRoot,
  );
  const workspacePath = join(
    directory,
    workspaceEvidenceDigest([owner.runId, request.command.id]),
  );
  const companyEmptyWorkspacePath =
    payload.mode === "emptyDirectory" && payload.companyId !== undefined
      ? join(
          directory,
          ".company",
          createHash("sha256")
            .update(JSON.stringify([payload.companyId, owner.runId]))
            .digest("hex"),
        )
      : workspacePath;

  assertOwner();
  // Once the physical checkout exists, registration must finish even during Stop.
  // A replay can only recover this command's own private path.
  if (
    payload.mode === "sharedWorktree" ||
    payload.mode === "directory" ||
    !(await realDirectory(companyEmptyWorkspacePath))
  )
    args.assertMayCreate();

  const verifyAncestors = async (): Promise<void> => {
    try {
      await verifyWorkspaceFileRoot(managedRootIdentity);
      await verifyWorkspaceFileRoot(runsDirIdentity);
    } catch {
      logger.error(
        { reason: "operational_preparation_path_unsafe" },
        "managed workspace ancestor changed between prepare and lock",
      );
      throw operationalPathUnsafeError(
        "managed workspace root changed during preparation",
      );
    }
  };

  if (payload.mode === "ownWorktree" || payload.mode === "readOnlyCheckout") {
    if (
      payload.mode === "readOnlyCheckout" &&
      !supportsProtectedWorkspaceInputs()
    ) {
      logger.warn(
        {
          mode: payload.mode,
          platform: process.platform,
          reason: "read_only_process_unavailable",
        },
        "readOnlyCheckout refused: native read-only process driver unavailable",
      );
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        "The selected supervisor cannot enforce read-only checkout writes. Configure its native read-only process driver.",
        { details: { reason: "read_only_process_unavailable" } },
      );
    }
    if (!source)
      throw workspaceRefused(
        "the repository is not approved on this supervisor",
      );
    const requestedBranchRef =
      payload.mode === "ownWorktree" ? payload.branch?.ref : undefined;
    if (requestedBranchRef !== undefined) {
      const expectedRef = `refs/heads/maister-op/${owner.runId}`;
      if (requestedBranchRef !== expectedRef) {
        logger.warn(
          {
            runId: owner.runId,
            requestedBranchRef,
            reason: "workspace_rejected",
          },
          "rejected operational branch ref that does not match owning run",
        );
        throw workspaceRefused(
          "The operational branch ref must match the owning Run",
        );
      }
    }
    const branchName =
      requestedBranchRef !== undefined
        ? requestedBranchRef.slice("refs/heads/".length)
        : undefined;
    const repositoryRoot = await privateDirectory(managedRoot, "repositories");
    const repositoryPath = join(repositoryRoot, workspaceEvidenceDigest(source));

    return withOperationalResourceLocks(
      {
        managedRoot,
        storeId: state.storeId,
        repositoryCacheSources: [source],
        primaryPath: workspacePath,
        logger,
      },
      async () => {
        await verifyAncestors();
        const prepared = await prepareGitWorktreeLocked({
          source,
          repositoryPath,
          workspacePath,
          commit: payload.commit,
          ...(payload.mode === "ownWorktree" && payload.retainedRef ? {
            archive: { state, repositoryId: payload.repositoryId, ref: payload.retainedRef },
          } : {}),
          branchName,
          assertOwner,
          assertMayCreate: args.assertMayCreate,
          logger,
        });
        let newlyAdoptedHandleId: string | null = null;
        try {
          assertOwner();
          const newRoot =
            prepared.createdCheckout && process.platform !== "win32"
              ? await secureNewWorktree(prepared.path, directory)
              : null;
          const { handle, replayed } = await registry.adopt({
            runId: owner.runId,
            projectSlug: payload.repositoryId,
            kind: "git_worktree",
            path: prepared.path,
            repoPath: prepared.repositoryPath,
          });

          if (!replayed) newlyAdoptedHandleId = handle.id;
          if (newRoot) {
            if (!isDeepStrictEqual(newRoot, handle.fileRoots?.workspace))
              throw operationalPathUnsafeError(
                "New worktree changed during adoption",
              );
            await verifyWorkspaceFileRoot(newRoot);
          }
          assertOwner();
          state.recordWorkspaceInput(
            handle.id,
            1,
            payload.inputDigest,
            payload.mode,
          );
          if (requestedBranchRef !== undefined) {
            const existingBranch =
              state.operationalIntegrity.getWorktreeBranch(handle.id);
            if (existingBranch) {
              if (
                existingBranch.branchRef !== requestedBranchRef ||
                existingBranch.baseCommit !== prepared.observedCommit ||
                existingBranch.deletedAt !== null
              ) {
                throw workspaceRefused(
                  "Recorded operational branch conflicts with requested worktree branch",
                );
              }
            } else {
              state.operationalIntegrity.registerWorktreeBranch({
                workspaceId: handle.id,
                branchRef: requestedBranchRef,
                baseCommit: prepared.observedCommit,
              });
              logger.info(
                {
                  workspaceHandle: handle.id,
                  ownedBranchRef: requestedBranchRef,
                },
                "registered exclusive host-private operational worktree branch",
              );
            }
          }

          return {
            workspace: {
              handle: handle.id,
              generation: 1,
              mode: payload.mode,
              observedCommit: prepared.observedCommit,
            },
            inputDigest: payload.inputDigest,
          };
        } catch (error) {
          if (newlyAdoptedHandleId) {
            state.releaseWorkspace(
              newlyAdoptedHandleId,
              new Date().toISOString(),
            );
          }
          if (prepared.createdCheckout) {
            await rollbackCreatedWorktree({
              repositoryPath: prepared.repositoryPath,
              source,
              workspacePath: prepared.path,
              branchRef: prepared.createdBranchRef,
              branchSha: payload.commit,
              logger,
            });
          }
          throw error;
        }
      },
    );
  }

  if (payload.mode === "emptyDirectory") {
    const companyId = payload.companyId;
    if (companyId !== undefined && !state.getActiveCompanyBinding(companyId)) {
      logger.warn(
        {
          runId: owner.runId,
          companyId,
          reason: "company_binding_required",
        },
        "refused company emptyDirectory preparation without applied company binding",
      );
      throw new SupervisorError(
        "PRECONDITION",
        "An applied company binding is required",
        { details: { reason: "company_binding_required" } },
      );
    }
    const targetParent =
      companyId !== undefined
        ? await privateDirectory(directory, ".company")
        : directory;
    const targetLeaf =
      companyId !== undefined
        ? createHash("sha256")
            .update(JSON.stringify([companyId, owner.runId]))
            .digest("hex")
        : workspacePath.slice(directory.length + 1);
    const targetWorkspacePath = join(targetParent, targetLeaf);

    return withOperationalResourceLocks(
      {
        managedRoot,
        storeId: state.storeId,
        primaryPath: targetWorkspacePath,
        logger,
      },
      async () => {
        await verifyAncestors();
        if (companyId !== undefined && !state.getActiveCompanyBinding(companyId)) {
          throw new SupervisorError(
            "PRECONDITION",
            "An applied company binding is required",
            { details: { reason: "company_binding_required" } },
          );
        }
        let createdCheckout = false;
        let newlyAdoptedHandleId: string | null = null;
        try {
          if (!(await realDirectory(targetWorkspacePath))) {
            args.assertMayCreate();
            await privateDirectory(targetParent, targetLeaf);
            createdCheckout = true;
          }
          assertOwner();
          const { handle, replayed } = await registry.adopt(
            companyId !== undefined
              ? {
                  runId: owner.runId,
                  projectSlug: "_company",
                  kind: "directory",
                  path: targetWorkspacePath,
                  owner: { kind: "company", companyId },
                }
              : {
                  runId: owner.runId,
                  projectSlug: "addressed",
                  kind: "directory",
                  path: targetWorkspacePath,
                },
          );
          if (!replayed) newlyAdoptedHandleId = handle.id;
          assertOwner();
          if (companyId !== undefined && !state.getActiveCompanyBinding(companyId)) {
            throw new SupervisorError(
              "PRECONDITION",
              "An applied company binding is required",
              { details: { reason: "company_binding_required" } },
            );
          }
          state.recordWorkspaceInput(
            handle.id,
            1,
            payload.inputDigest,
            payload.mode,
          );

          return {
            workspace: {
              handle: handle.id,
              generation: 1,
              mode: payload.mode,
              observedCommit: null,
            },
            inputDigest: payload.inputDigest,
          };
        } catch (error) {
          if (newlyAdoptedHandleId) {
            state.releaseWorkspace(
              newlyAdoptedHandleId,
              new Date().toISOString(),
            );
          }
          if (createdCheckout) {
            logger.warn(
              { mode: "emptyDirectory", companyScoped: companyId !== undefined },
              "rolling back uncommitted emptyDirectory preparation after failure",
            );
            await rm(targetWorkspacePath, {
              recursive: true,
              force: true,
            }).catch(() => {});
          }
          throw error;
        }
      },
    );
  }

  let path = workspacePath;
  let repositoryPath: string | undefined;
  let observedCommit: string | null = null;
  let kind: "directory" | "git_worktree" = "directory";
  let projectSlug = "addressed";

  if (payload.mode === "sharedWorktree") {
    const parent = await reuseSharedRoot(
      state,
      payload.parentHandle,
      payload.parentGeneration,
    );
    path = parent.realPath;
    repositoryPath = parent.repoPath ?? undefined;
    projectSlug = parent.projectSlug;
    kind = "git_worktree";
    observedCommit = await executeWorkspaceGit([
      "-C",
      path,
      "rev-parse",
      "--verify",
      "HEAD^{commit}",
    ]);
    if (!GIT_OBJECT_ID.test(observedCommit))
      throw workspaceRefused("the shared root has no verified Git HEAD");
  } else if (payload.mode === "directory") {
    if (!source)
      throw workspaceRefused("the directory profile is not approved");
    path = await realpath(source);
  }

  return withOperationalResourceLocks(
    {
      managedRoot,
      storeId: state.storeId,
      primaryPath: path,
      logger,
    },
    async () => {
      await verifyAncestors();
      assertOwner();
      if (payload.mode === "directory") {
        const existing = state.activeWorkspacePathOwner(path);
        if (existing && existing.runId !== owner.runId)
          throw workspaceRefused(
            "the directory already has an active workspace owner",
          );
      }
      let newlyAdoptedHandleId: string | null = null;
      try {
        const { handle, replayed } = await registry.adopt({
          runId: owner.runId,
          projectSlug,
          kind,
          path,
          ...(repositoryPath === undefined ? {} : { repoPath: repositoryPath }),
        });
        if (!replayed) newlyAdoptedHandleId = handle.id;
        assertOwner();
        state.recordWorkspaceInput(
          handle.id,
          1,
          payload.inputDigest,
          payload.mode,
        );

        return {
          workspace: {
            handle: handle.id,
            generation: 1,
            mode: payload.mode,
            observedCommit,
          },
          inputDigest: payload.inputDigest,
        };
      } catch (error) {
        if (newlyAdoptedHandleId) {
          state.releaseWorkspace(
            newlyAdoptedHandleId,
            new Date().toISOString(),
          );
        }
        throw error;
      }
    },
  );
}
