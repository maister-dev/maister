import type { IsolationIntent } from "../../runtime/execution-isolation";
import type { DarwinExecutableIdentity } from "./darwin-executable-identity";
import type { WorkspaceFileRoot } from "./workspace-file-root";

import { constants } from "node:fs";
import { access, lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { canonicalCommandJson } from "../../runtime/command-json";
import { parseIsolationIntent } from "../../runtime/execution-isolation";

import { verifyExecutableIdentity } from "./darwin-executable-identity";
import { SupervisorError } from "./types";
import {
  assertCanonicalDirectoryNoFollow,
  verifyWorkspaceFileRoot,
} from "./workspace-file-root";

export type DarwinCommandLocalOwner = Readonly<{
  executionId: string;
  projectId: string;
  toolFamily: string;
  intent: IsolationIntent;
}>;

type PrivateGrants = Readonly<{
  cache: WorkspaceFileRoot;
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
}>;

const opaque = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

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

/** Developer-only composition. Tool paths are supplied by the trusted host, never by the command. */
export async function prepareDarwinCommandLocalGrants(
  input: Prepare,
): Promise<DarwinCommandLocalGrants> {
  const intent = parseIsolationIntent(input.owner.intent);
  const owner = Object.freeze({ ...input.owner, intent });
  const parent = Object.freeze({ ...input.parent });
  const tools = input.tools.map((tool) => Object.freeze({ ...tool }));
  const toolPaths = Object.freeze(tools.map(({ path }) => path));
  const startedAt = Date.now();
  const duration = Math.min(
    Date.parse(intent.expiresAt) - startedAt,
    intent.policy.limits.timeoutMs,
  );

  if (
    process.platform !== "darwin" ||
    intent.owner.kind !== "workspace_command" ||
    intent.policy.network !== "none" ||
    !uuid.test(owner.executionId) ||
    !opaque.test(owner.projectId) ||
    !opaque.test(owner.toolFamily) ||
    !Number.isSafeInteger(duration) ||
    duration < 1 ||
    tools.length > 8 ||
    new Set(toolPaths).size !== tools.length
  )
    throw unavailable();

  const key = canonicalCommandJson(owner);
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
    if (canonicalCommandJson(claim) !== key) throw unavailable();
    if (!current()) {
      controller.abort();
      throw unavailable();
    }
  }

  assertCurrent(owner);
  await Promise.all([verifyPrivateRoot(parent), ...tools.map(verifyTool)]);
  assertCurrent(owner);

  const path = await mkdtemp(join(parent.realPath, "command-cache."));
  let cache: WorkspaceFileRoot | undefined;
  try {
    cache = Object.freeze(
      await assertCanonicalDirectoryNoFollow(path, parent.realPath),
    );
    if ((await readdir(path)).length !== 0) throw unavailable();
    await Promise.all([verifyPrivateRoot(parent), verifyPrivateRoot(cache)]);
    assertCurrent(owner);
  } catch (cause) {
    if (cache) {
      try {
        await Promise.all([
          verifyPrivateRoot(parent),
          verifyPrivateRoot(cache),
        ]);
        await rm(path, { recursive: true });
      } catch (cleanup) {
        throw new AggregateError(
          [cause, cleanup],
          "Private Darwin cache setup and cleanup failed",
        );
      }
    }
    throw cause;
  }

  const timer = setInterval(() => {
    if (!current()) controller.abort();
  }, 100).unref();

  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  let closing: Promise<void> | undefined;
  const grants = Object.freeze({ cache, tools: toolPaths });

  return Object.freeze({
    ...grants,
    signal,
    async verify(claim) {
      assertCurrent(claim);
      await Promise.all([
        verifyPrivateRoot(parent),
        verifyPrivateRoot(cache),
        ...tools.map(verifyTool),
      ]);
      assertCurrent(claim);

      return grants;
    },
    dispose(verifyRetirement) {
      controller.abort();
      closing ??= (async () => {
        await verifyRetirement();
        await verifyWorkspaceFileRoot(parent);
        await verifyWorkspaceFileRoot(cache);
        await rm(cache.realPath, { recursive: true });
      })().catch((error: unknown) => {
        closing = undefined;
        throw error;
      });

      return closing;
    },
  } satisfies DarwinCommandLocalGrants);
}
