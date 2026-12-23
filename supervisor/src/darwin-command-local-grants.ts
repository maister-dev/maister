import type { IsolationIntent } from "../../runtime/execution-isolation";
import type { DarwinExecutableIdentity } from "./darwin-executable-identity";
import type { WorkspaceFileRoot } from "./workspace-file-root";

import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import { canonicalCommandJson } from "../../runtime/command-json";
import { parseIsolationIntent } from "../../runtime/execution-isolation";

import { verifyExecutableIdentity } from "./darwin-executable-identity";
import { SupervisorError } from "./types";
import {
  assertCanonicalDirectoryNoFollow,
  verifyWorkspaceFileRoot,
} from "./workspace-file-root";

export type DarwinCommandCacheScope = Readonly<{
  projectId: string;
  toolFamily: string;
  trustLevel: string;
}>;

export type DarwinCommandCacheMode = "shared" | "per_run";

export type DarwinCommandSharedCache = Readonly<{
  requested: boolean;
  proven: boolean;
  scope: DarwinCommandCacheScope;
  /** Optional host check confirming no unretired owner remains on the shared cache before removal. */
  isScopeEmpty?: () => Promise<boolean> | boolean;
}>;

export type DarwinCommandLocalOwner = Readonly<{
  executionId: string;
  projectId: string;
  toolFamily: string;
  trustLevel?: string;
  intent: IsolationIntent;
}>;

type PrivateGrants = Readonly<{
  cache: WorkspaceFileRoot;
  cacheMode: DarwinCommandCacheMode;
  cacheScope: DarwinCommandCacheScope | null;
  tools: readonly string[];
}>;

export type DarwinCommandLocalGrants = Readonly<{
  signal: AbortSignal;
  verify: (owner: DarwinCommandLocalOwner) => Promise<PrivateGrants>;
  /** Revoke immediately, then remove the private cache only on affirmative native retirement. */
  dispose: (verifyRetirement: () => Promise<void>) => Promise<void>;
}> &
  PrivateGrants;

type Prepare = Readonly<{
  parent: WorkspaceFileRoot;
  owner: DarwinCommandLocalOwner;
  tools: readonly DarwinExecutableIdentity[];
  ownerSignal: AbortSignal;
  isCurrent: (owner: DarwinCommandLocalOwner) => boolean;
  sharedCache?: DarwinCommandSharedCache;
}>;

const opaque = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

const activeSharedLeases = new Map<string, Set<string>>();
const sharedSetupLocks = new Map<string, Promise<void>>();

function unavailable(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "Cannot verify the private Darwin command grant ownership",
    {
      details: {
        reason: "isolation_unavailable",
        field: "local_command_grants",
      },
    },
  );
}

async function assertNotWritable(path: string): Promise<void> {
  try {
    await access(path, constants.W_OK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    if (code === "EACCES" || code === "EPERM" || code === "EROFS") return;
    throw error;
  }
  throw unavailable();
}

async function verifyTool(tool: DarwinExecutableIdentity): Promise<void> {
  await verifyExecutableIdentity(tool.path, tool);
  const file = await lstat(tool.path);

  if (
    !file.isFile() ||
    file.nlink !== 1 ||
    file.uid !== 0 ||
    (file.mode & 0o6022) !== 0
  )
    throw unavailable();
  await assertNotWritable(tool.path);
  let directory = dirname(tool.path);

  for (;;) {
    const info = await lstat(directory);

    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0)
      throw unavailable();
    await assertNotWritable(directory);
    const parent = dirname(directory);

    if (parent === directory) break;
    directory = parent;
  }
}

async function verifyPrivateRoot(root: WorkspaceFileRoot): Promise<void> {
  await verifyWorkspaceFileRoot(root);
  const metadata = await lstat(root.realPath);

  if (metadata.uid !== process.geteuid?.() || (metadata.mode & 0o777) !== 0o700)
    throw unavailable();
}

function canonicalOwnerKey(owner: DarwinCommandLocalOwner): string {
  try {
    const normalized =
      "trustLevel" in owner && owner.trustLevel === undefined
        ? Object.fromEntries(
            Object.entries(owner).filter(([k]) => k !== "trustLevel"),
          )
        : owner;

    return canonicalCommandJson(normalized);
  } catch {
    throw unavailable();
  }
}

function resolveRequestedScope(
  owner: DarwinCommandLocalOwner,
  sharedCache?: DarwinCommandSharedCache,
): DarwinCommandCacheScope | null {
  if (
    !sharedCache ||
    sharedCache.requested !== true ||
    sharedCache.proven !== true ||
    owner.trustLevel === undefined
  ) {
    return null;
  }
  const { scope } = sharedCache;

  if (
    !opaque.test(scope.projectId) ||
    !opaque.test(scope.toolFamily) ||
    !opaque.test(scope.trustLevel) ||
    scope.projectId !== owner.projectId ||
    scope.toolFamily !== owner.toolFamily ||
    scope.trustLevel !== owner.trustLevel
  ) {
    return null;
  }

  return Object.freeze({
    projectId: scope.projectId,
    toolFamily: scope.toolFamily,
    trustLevel: scope.trustLevel,
  });
}

async function assertPrivateSharedCacheContents(
  dirPath: string,
  expectedUid: number,
  depth = 0,
): Promise<void> {
  if (depth > 32) throw unavailable();
  const entries = await readdir(dirPath, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isSymbolicLink()) throw unavailable();
    const entryPath = join(dirPath, entry.name);
    const info = await lstat(entryPath);

    if (info.isSymbolicLink() || info.uid !== expectedUid) {
      throw unavailable();
    }
    if (info.isDirectory()) {
      await assertPrivateSharedCacheContents(entryPath, expectedUid, depth + 1);
    } else if (info.isFile()) {
      if (info.nlink !== 1) throw unavailable();
    } else {
      throw unavailable();
    }
  }
}

async function verifyScopeMetadata(
  metaPath: string,
  scope: DarwinCommandCacheScope,
): Promise<boolean> {
  try {
    const stat = await lstat(metaPath);

    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.geteuid?.() ||
      (stat.mode & 0o777) !== 0o600
    )
      return false;
    const raw = await readFile(metaPath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    return (
      parsed.version === 1 &&
      parsed.projectId === scope.projectId &&
      parsed.toolFamily === scope.toolFamily &&
      parsed.trustLevel === scope.trustLevel
    );
  } catch {
    return false;
  }
}

async function withSharedSetupLock<T>(
  lockKey: string,
  operation: () => Promise<T>,
): Promise<T> {
  const prior = sharedSetupLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  sharedSetupLocks.set(lockKey, gate);
  try {
    await prior;

    return await operation();
  } finally {
    release();
    if (sharedSetupLocks.get(lockKey) === gate) {
      sharedSetupLocks.delete(lockKey);
    }
  }
}

function sharedLeaseKey(
  parent: WorkspaceFileRoot,
  cache: WorkspaceFileRoot,
): string {
  return `${parent.dev}:${parent.ino}:${cache.dev}:${cache.ino}`;
}

async function tryPrepareSharedCache(
  parent: WorkspaceFileRoot,
  scope: DarwinCommandCacheScope,
  executionId: string,
): Promise<{
  cache: WorkspaceFileRoot;
  metaPath: string;
  leaseKey: string;
} | null> {
  const digest = createHash("sha256")
    .update(canonicalCommandJson(scope))
    .digest("hex")
    .slice(0, 32);
  const dirName = `scoped-${digest}`;
  const path = join(parent.realPath, dirName);
  const metaPath = join(parent.realPath, `${dirName}.scope.json`);

  return withSharedSetupLock(path, async () => {
    let created = false;

    try {
      await mkdir(path, { mode: 0o700 });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    let cache: WorkspaceFileRoot;

    try {
      cache = Object.freeze(
        await assertCanonicalDirectoryNoFollow(path, parent.realPath),
      );
      await Promise.all([verifyPrivateRoot(parent), verifyPrivateRoot(cache)]);
    } catch {
      if (created) {
        await rm(path, { recursive: true, force: true }).catch(() => {});
      }

      return null;
    }

    if (created) {
      if ((await readdir(path)).length !== 0) {
        await rm(path, { recursive: true, force: true }).catch(() => {});

        return null;
      }
      const tmpMeta = join(
        parent.realPath,
        `.${dirName}.${randomUUID()}.scope.tmp`,
      );

      try {
        await writeFile(
          tmpMeta,
          canonicalCommandJson({ version: 1, ...scope }),
          { mode: 0o600, flag: "wx" },
        );
        await rename(tmpMeta, metaPath);
      } catch (error) {
        await rm(tmpMeta, { force: true }).catch(() => {});
        await rm(path, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    } else {
      const expectedUid = process.geteuid?.();

      if (
        expectedUid === undefined ||
        !(await verifyScopeMetadata(metaPath, scope))
      ) {
        return null;
      }
      try {
        await assertPrivateSharedCacheContents(cache.realPath, expectedUid);
      } catch {
        return null;
      }
    }

    const leaseKey = sharedLeaseKey(parent, cache);
    let holders = activeSharedLeases.get(leaseKey);

    if (!holders) {
      holders = new Set();
      activeSharedLeases.set(leaseKey, holders);
    }
    holders.add(executionId);

    return { cache, metaPath, leaseKey };
  });
}

/** Developer-only composition. Tool paths are supplied by the trusted host, never by the command. */
export async function prepareDarwinCommandLocalGrants(
  input: Prepare,
): Promise<DarwinCommandLocalGrants> {
  const intent = parseIsolationIntent(input.owner.intent);
  const owner: DarwinCommandLocalOwner = Object.freeze({
    executionId: input.owner.executionId,
    projectId: input.owner.projectId,
    toolFamily: input.owner.toolFamily,
    ...(input.owner.trustLevel !== undefined
      ? { trustLevel: input.owner.trustLevel }
      : {}),
    intent,
  });
  const parent = Object.freeze({ ...input.parent });
  const tools = input.tools.map((tool) => Object.freeze({ ...tool }));
  const toolPaths = Object.freeze(tools.map(({ path }) => path));
  const startedAt = Date.now();
  const duration = Math.min(
    Date.parse(intent.expiresAt) - startedAt,
    intent.policy.limits.timeoutMs,
  );
  const { network, destinationIds, serviceIds } = intent.policy;
  const allowedNetwork =
    network === "none" ||
    (network === "allowlist" &&
      destinationIds.length === 0 &&
      serviceIds.length > 0);

  if (
    process.platform !== "darwin" ||
    intent.owner.kind !== "workspace_command" ||
    !allowedNetwork ||
    !uuid.test(owner.executionId) ||
    !opaque.test(owner.projectId) ||
    !opaque.test(owner.toolFamily) ||
    (owner.trustLevel !== undefined && !opaque.test(owner.trustLevel)) ||
    !Number.isSafeInteger(duration) ||
    duration < 1 ||
    tools.length > 8 ||
    new Set(toolPaths).size !== tools.length
  )
    throw unavailable();

  const key = canonicalOwnerKey(owner);
  const monotonicDeadline = performance.now() + duration;
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    input.ownerSignal,
    AbortSignal.timeout(duration),
  ]);

  function current(): boolean {
    try {
      return (
        !signal.aborted &&
        Date.now() < startedAt + duration &&
        performance.now() < monotonicDeadline &&
        input.isCurrent(owner)
      );
    } catch {
      return false;
    }
  }

  function assertCurrent(claim: DarwinCommandLocalOwner): void {
    if (canonicalOwnerKey(claim) !== key) throw unavailable();
    if (!current()) {
      controller.abort();
      throw unavailable();
    }
  }

  assertCurrent(owner);
  await Promise.all([verifyPrivateRoot(parent), ...tools.map(verifyTool)]);
  assertCurrent(owner);

  const requestedScope = resolveRequestedScope(owner, input.sharedCache);
  let cache: WorkspaceFileRoot | undefined;
  let cacheMode: DarwinCommandCacheMode = "per_run";
  let cacheScope: DarwinCommandCacheScope | null = null;
  let sharedMetaPath: string | undefined;
  let sharedLease: string | undefined;

  if (requestedScope) {
    const shared = await tryPrepareSharedCache(
      parent,
      requestedScope,
      owner.executionId,
    );

    if (shared) {
      cache = shared.cache;
      cacheMode = "shared";
      cacheScope = requestedScope;
      sharedMetaPath = shared.metaPath;
      sharedLease = shared.leaseKey;
    }
  }

  if (!cache) {
    const path = await mkdtemp(join(parent.realPath, "command-cache."));

    try {
      cache = Object.freeze(
        await assertCanonicalDirectoryNoFollow(path, parent.realPath),
      );
      if ((await readdir(path)).length !== 0) throw unavailable();
      await Promise.all([verifyPrivateRoot(parent), verifyPrivateRoot(cache)]);
    } catch (cause) {
      try {
        await verifyPrivateRoot(parent);
        await rm(path, { recursive: true, force: true });
      } catch (cleanup) {
        throw new AggregateError(
          [cause, cleanup],
          "Private Darwin cache setup and cleanup failed",
        );
      }
      throw cause;
    }
  }

  const activeCache = cache;

  try {
    assertCurrent(owner);
  } catch (cause) {
    if (cacheMode === "per_run") {
      try {
        await Promise.all([
          verifyPrivateRoot(parent),
          verifyPrivateRoot(activeCache),
        ]);
        await rm(activeCache.realPath, { recursive: true });
      } catch (cleanup) {
        throw new AggregateError(
          [cause, cleanup],
          "Private Darwin cache setup and cleanup failed",
        );
      }
    } else if (sharedLease) {
      await withSharedSetupLock(activeCache.realPath, async () => {
        const holders = activeSharedLeases.get(sharedLease);

        holders?.delete(owner.executionId);
        if (holders && holders.size === 0) {
          activeSharedLeases.delete(sharedLease);
        }
      });
    }
    throw cause;
  }

  const timer = setInterval(() => {
    if (!current()) controller.abort();
  }, 100).unref();

  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  let closing: Promise<void> | undefined;
  const grants: PrivateGrants = Object.freeze({
    cache: activeCache,
    cacheMode,
    cacheScope,
    tools: toolPaths,
  });

  return Object.freeze({
    ...grants,
    signal,
    async verify(claim) {
      assertCurrent(claim);
      await Promise.all([
        verifyPrivateRoot(parent),
        verifyPrivateRoot(activeCache),
        ...tools.map(verifyTool),
      ]);
      if (cacheMode === "shared") {
        const expectedUid = process.geteuid?.();

        if (
          expectedUid === undefined ||
          !cacheScope ||
          !sharedMetaPath ||
          !(await verifyScopeMetadata(sharedMetaPath, cacheScope))
        ) {
          throw unavailable();
        }
        await assertPrivateSharedCacheContents(
          activeCache.realPath,
          expectedUid,
        );
      }
      assertCurrent(claim);

      return grants;
    },
    dispose(verifyRetirement) {
      controller.abort();
      closing ??= (async () => {
        await verifyRetirement();
        await verifyWorkspaceFileRoot(parent);
        await verifyWorkspaceFileRoot(activeCache);
        if (cacheMode === "per_run") {
          await rm(activeCache.realPath, { recursive: true });

          return;
        }
        await withSharedSetupLock(activeCache.realPath, async () => {
          const holders = sharedLease
            ? activeSharedLeases.get(sharedLease)
            : undefined;
          const otherHolders = holders
            ? [...holders].some((id) => id !== owner.executionId)
            : false;

          if (otherHolders) {
            holders?.delete(owner.executionId);

            return;
          }
          if (
            input.sharedCache?.isScopeEmpty &&
            (await input.sharedCache.isScopeEmpty()) !== true
          ) {
            throw unavailable();
          }
          const currentHolders = sharedLease
            ? activeSharedLeases.get(sharedLease)
            : undefined;

          currentHolders?.delete(owner.executionId);
          if (currentHolders && currentHolders.size > 0) {
            return;
          }
          if (sharedLease && currentHolders && currentHolders.size === 0) {
            activeSharedLeases.delete(sharedLease);
          }
          await rm(activeCache.realPath, { recursive: true, force: true });
          if (sharedMetaPath) {
            await rm(sharedMetaPath, { force: true });
          }
        });
      })().catch((error: unknown) => {
        closing = undefined;
        throw error;
      });

      return closing;
    },
  } satisfies DarwinCommandLocalGrants);
}
