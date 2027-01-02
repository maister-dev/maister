import type { ConversationSession } from "../../runtime/conversation-session";
import type {
  IsolationCapability,
  IsolationIntent,
} from "../../runtime/execution-isolation";
import type { DarwinOwnedScopeOwner } from "./darwin-owned-scope";
import type { HostState } from "./host-state";
import type { Socket } from "node:net";
import type { Readable } from "node:stream";

import { once } from "node:events";
import { accessSync, constants, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { release } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import {
  ConversationSessionSchema,
  isConversationIsolation,
} from "../../runtime/conversation-session";
import {
  parseIsolationCapability,
  parseIsolationIntent,
} from "../../runtime/execution-isolation";

import { captureConversationVerifier } from "./conversation-provider-egress";
import { assertOwnedSessionScope } from "./darwin-owned-scope";
import { isolationUnavailable } from "./protected-isolation-pipeline";
import { conversationAdapterEnvironment } from "./workspace-adapter-environment";

export type ConversationScopeInput = Readonly<{
  owner: DarwinOwnedScopeOwner;
  request: ConversationSession;
  signal: AbortSignal;
  intent: IsolationIntent;
  isCurrent: () => boolean;
}>;

export const CONVERSATION_LAUNCHER_PATH = fileURLToPath(
  new URL("../native/maister-conversation-launcher.py", import.meta.url),
);

const inode = z
  .string()
  .regex(/^[0-9]{1,20}$/u)
  .transform(BigInt);

export const monitorWitness = z.strictObject({
  boot: z.uuid(),
  device: inode,
  parent: inode,
  scope: inode,
});

function adapterManifest(): string {
  return realpathSync(
    fileURLToPath(
      import.meta.resolve("@agentclientprotocol/claude-agent-acp/package.json"),
    ),
  );
}

export function readConversationAdapterPackageVersion(): string {
  const manifest = adapterManifest();
  const sdk = createRequire(manifest).resolve("@anthropic-ai/claude-agent-sdk");

  z.object({
    name: z.literal("@anthropic-ai/claude-agent-sdk"),
    version: z.literal("0.3.330"),
  }).parse(
    JSON.parse(readFileSync(join(dirname(sdk), "package.json"), "utf8")),
  );

  return z
    .object({
      version: z.literal("0.109.1"),
      name: z.literal("@agentclientprotocol/claude-agent-acp"),
    })
    .parse(JSON.parse(readFileSync(manifest, "utf8"))).version;
}

export function buildConversationIsolationCapability(
  identity: Pick<HostState, "hostKey" | "storeId" | "bootId">,
  build: string,
): IsolationCapability {
  if (process.platform !== "linux") return isolationUnavailable();

  return parseIsolationCapability({
    version: 1,
    hostKey: identity.hostKey,
    storeId: identity.storeId,
    bootId: identity.bootId,
    build,
    os: "linux",
    osVersion: release(),
    arch: process.arch,
    driver: "linux_bwrap",
    driverVersion: "1",
    profiles: [
      {
        workloadClass: "acp_session",
        workspace: "none",
        network: "allowlist",
        hardLimits: [],
      },
    ],
  });
}

export function checkConversationScope(input: ConversationScopeInput): void {
  const { owner } = input;
  const { reservation, target } = owner;
  const accepted = reservation.owner;
  const intent = parseIsolationIntent(input.intent);
  const request = ConversationSessionSchema.parse(input.request);
  const assignment = intent.owner;

  assertOwnedSessionScope(owner, "linux_bwrap");
  input.signal.throwIfAborted();
  if (
    process.platform !== "linux" ||
    process.getuid?.() === 0 ||
    process.env.MAISTER_ADAPTER_BINARY_CLAUDE ||
    !owner.lifecycle ||
    !owner.hostSessionId ||
    !owner.assertReleaseAuthority ||
    !isConversationIsolation(intent) ||
    Date.parse(intent.expiresAt) <= Date.now() ||
    assignment.kind !== "acp_session" ||
    accepted.kind !== "acp_session" ||
    assignment.assignmentId !== accepted.assignmentId ||
    assignment.commandId !== accepted.commandId ||
    assignment.assignmentEpoch !== accepted.epoch ||
    assignment.runId !== accepted.runId ||
    assignment.slot !== accepted.slot ||
    intent.policyDigest !== reservation.policyDigest ||
    intent.authorityDigest !== reservation.authorityDigest ||
    intent.target.capabilityDigest !== reservation.capabilityDigest ||
    intent.target.hostKey !== target.hostKey ||
    intent.target.bootId !== target.bootId ||
    intent.target.storeId !== target.storeId ||
    !intent.target.workspace ||
    intent.target.workspace.id !== request.executionWorkspaceId ||
    intent.target.workspace.id !== reservation.workspace?.handle ||
    intent.target.workspace.generation !== reservation.workspace.generation
  ) {
    isolationUnavailable();
  }
}

export function resolveConversationRuntime() {
  if (
    process.platform !== "linux" ||
    !process.getuid?.() ||
    process.env.MAISTER_ADAPTER_BINARY_CLAUDE
  ) {
    return isolationUnavailable();
  }
  const membership = /^0::(\/[^\n]+)\n?$/u.exec(
    readFileSync("/proc/self/cgroup", "utf8"),
  )?.[1];

  if (!membership || membership.includes("..")) return isolationUnavailable();
  const parent = join("/sys/fs/cgroup", dirname(membership), "workloads");
  const native = dirname(CONVERSATION_LAUNCHER_PATH);
  const manifest = adapterManifest();
  const modules = join(dirname(native), "node_modules");
  const sdk = realpathSync(
    createRequire(manifest).resolve("@anthropic-ai/claude-agent-sdk"),
  );
  const cli = realpathSync(
    createRequire(sdk).resolve(
      "@anthropic-ai/claude-agent-sdk-linux-" + process.arch + "/claude",
    ),
  );

  // A checkout or a dependency symlink escaping the installed release is never mounted.
  if (
    realpathSync(modules) !== modules ||
    ![manifest, sdk, cli].every((path) => path.startsWith(modules + "/"))
  ) {
    return isolationUnavailable();
  }
  const adapter = join(
    "/run/maister/node_modules",
    relative(modules, dirname(manifest)),
    "dist/lib.js",
  );
  const executable = join("/run/maister/node_modules", relative(modules, cli));

  readConversationAdapterPackageVersion();
  conversationAdapterEnvironment("/tmp/home", process.env);
  for (const path of [
    cli,
    "/usr/bin/python3",
    "/usr/bin/bwrap",
    join(native, "maister-linux-egress-peer"),
  ]) {
    accessSync(path, constants.X_OK);
  }
  for (const path of [
    CONVERSATION_LAUNCHER_PATH,
    join(native, "maister-conversation-adapter.cjs"),
    join(native, "maister-conversation-proxy.cjs"),
    join(native, "maister_linux_scope.py"),
    join(dirname(manifest), "dist/lib.js"),
  ]) {
    accessSync(path, constants.R_OK);
  }
  accessSync(parent, constants.W_OK | constants.X_OK);

  return { parent, adapter, modules, executable, node: process.execPath };
}

/** A gate consumes exactly one bounded line and leaves all subsequent ACP bytes untouched. */
export async function readGate(
  stream: Readable,
  signal: AbortSignal,
): Promise<string> {
  const chunks: number[] = [];

  while (chunks.length <= 16384) {
    signal.throwIfAborted();
    const byte: Buffer | null = stream.read(1);

    if (byte) {
      if (byte[0] === 10) return Buffer.from(chunks).toString("utf8");
      chunks.push(byte[0]);
    } else {
      if (stream.destroyed || stream.readableEnded) {
        return isolationUnavailable();
      }
      await once(stream, "readable", { signal });
    }
  }

  return isolationUnavailable();
}

export async function prepareConversation(input: ConversationScopeInput) {
  checkConversationScope(input);
  const runtime = resolveConversationRuntime();
  const verifier = await captureConversationVerifier();

  input.signal.throwIfAborted();
  const rawDirectory = await mkdtemp("/tmp/maister-acp-");
  const directory = await realpath(rawDirectory).catch(
    async (cause: unknown) => {
      await rm(rawDirectory, { recursive: true, force: true }).catch(() => {});
      throw cause;
    },
  );

  return { runtime, verifier, directory };
}

export function waitForStreamDrain(
  stream: Socket,
  timeoutMs: number,
): Promise<void> {
  if (stream.destroyed || stream.readableEnded || timeoutMs <= 0) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off("end", finish);
      stream.off("close", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);

    timer.unref();
    stream.once("end", finish);
    stream.once("close", finish);
  });
}
