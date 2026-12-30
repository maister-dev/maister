import type { ConversationSession } from "../../runtime/conversation-session";
import type {
  IsolationCapability,
  IsolationIntent,
} from "../../runtime/execution-isolation";
import type { DarwinOwnedScopeOwner } from "./darwin-owned-scope";
import type { HostState } from "./host-state";
import type {
  DarwinOwnedScopeRegistration,
  DarwinOwnedSessionTransport,
  DarwinOwnedSessionRetirement,
} from "./session-process-transport";
import type { HostUnixEgressListener } from "./host-egress-listener";
import type { Readable } from "node:stream";

import { spawn } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { Socket } from "node:net";
import { dirname, join, relative } from "node:path";
import { release } from "node:os";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import {
  parseIsolationCapability,
  parseIsolationIntent,
} from "../../runtime/execution-isolation";
import {
  ConversationSessionSchema,
  isConversationIsolation,
} from "../../runtime/conversation-session";

import { assertOwnedSessionScope } from "./darwin-owned-scope";
import {
  isolationOwnerProof,
  isolationUnavailable,
} from "./protected-isolation-pipeline";
import { conversationClaudeSettings } from "./claude-tool-arbitration";
import { conversationAdapterEnvironment } from "./workspace-adapter-environment";
import {
  captureConversationVerifier,
  openConversationProviderEgress,
} from "./conversation-provider-egress";

type ConversationScopeInput = Readonly<{
  owner: DarwinOwnedScopeOwner;
  request: ConversationSession;
  signal: AbortSignal;
  intent: IsolationIntent;
  isCurrent: () => boolean;
}>;

function adapterManifest(): string {
  return realpathSync(
    fileURLToPath(
      import.meta.resolve("@agentclientprotocol/claude-agent-acp/package.json"),
    ),
  );
}

export function conversationAdapterPackageVersion(): string {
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

export function conversationIsolationCapability(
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

const launcher = fileURLToPath(
  new URL("../native/maister-conversation-launcher.py", import.meta.url),
);
const inode = z
  .string()
  .regex(/^[0-9]{1,20}$/u)
  .transform(BigInt);
const monitorWitness = z.strictObject({
  boot: z.uuid(),
  device: inode,
  parent: inode,
  scope: inode,
});

function checkScope(input: ConversationScopeInput): void {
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
  )
    isolationUnavailable();
}

export function conversationRuntime() {
  if (
    process.platform !== "linux" ||
    !process.getuid?.() ||
    process.env.MAISTER_ADAPTER_BINARY_CLAUDE
  )
    return isolationUnavailable();
  const membership = /^0::(\/[^\n]+)\n?$/u.exec(
    readFileSync("/proc/self/cgroup", "utf8"),
  )?.[1];

  if (!membership || membership.includes("..")) return isolationUnavailable();
  const parent = join("/sys/fs/cgroup", dirname(membership), "workloads");
  const native = dirname(launcher);
  const manifest = adapterManifest();
  const modules = join(dirname(native), "node_modules");
  const sdk = createRequire(manifest).resolve("@anthropic-ai/claude-agent-sdk");
  const cli = createRequire(sdk).resolve(
    "@anthropic-ai/claude-agent-sdk-linux-" + process.arch + "/claude",
  );

  // A checkout or a dependency symlink escaping the installed release is never mounted.
  if (
    realpathSync(modules) !== modules ||
    ![manifest, sdk, cli].every((path) => path.startsWith(modules + "/"))
  )
    return isolationUnavailable();
  const adapter = join(
    "/run/maister/node_modules",
    relative(modules, dirname(manifest)),
    "dist/lib.js",
  );
  const executable = join("/run/maister/node_modules", relative(modules, cli));

  conversationAdapterPackageVersion();
  conversationAdapterEnvironment("/tmp/home", process.env);
  for (const path of [
    cli,
    "/usr/bin/python3",
    "/usr/bin/bwrap",
    join(native, "maister-linux-egress-peer"),
  ])
    accessSync(path, constants.X_OK);
  for (const path of [
    launcher,
    join(native, "maister-conversation-adapter.cjs"),
    join(native, "maister-conversation-proxy.cjs"),
    join(native, "maister_linux_scope.py"),
    join(dirname(manifest), "dist/lib.js"),
  ])
    accessSync(path, constants.R_OK);
  accessSync(parent, constants.W_OK | constants.X_OK);

  return { parent, adapter, modules, executable, node: process.execPath };
}

/** A gate consumes exactly one bounded line and leaves all subsequent ACP bytes untouched. */
async function readGate(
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
      if (stream.destroyed || stream.readableEnded)
        return isolationUnavailable();
      await once(stream, "readable", { signal });
    }
  }

  return isolationUnavailable();
}

async function prepareConversation(input: ConversationScopeInput) {
  checkScope(input);
  const runtime = conversationRuntime();
  const verifier = await captureConversationVerifier();

  input.signal.throwIfAborted();
  const directory = await mkdtemp("/tmp/maister-acp-");

  return { runtime, verifier, directory };
}

export async function startConversationScope(
  input: ConversationScopeInput,
): Promise<DarwinOwnedSessionTransport> {
  const { owner, intent, request, signal } = input;
  const { reservation, lifecycle } = owner;

  if (!lifecycle) return isolationUnavailable();
  const { runtime, verifier, directory } = await prepareConversation(
    input,
  ).catch((cause: unknown) => {
    lifecycle.recordPreflightNoStart?.(owner);

    return isolationUnavailable("Conversation runtime is unavailable", cause);
  });
  const executionId = reservation.executionId;
  const config = {
    ...runtime,
    supervisor: process.pid,
    executionId,
    limits: intent.policy.limits,
    socket: join(directory, "egress.sock"),
  };
  const child = spawn(
    "/usr/bin/python3",
    ["-I", "-B", "-S", launcher, JSON.stringify(config)],
    {
      cwd: "/",
      env: { LC_ALL: "C" },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    },
  );
  const io = child.stdio[3];
  const abort = new AbortController();
  const lifetime = AbortSignal.any([
    abort.signal,
    signal,
    AbortSignal.timeout(Math.max(1, Date.parse(intent.expiresAt) - Date.now())),
  ]);
  const startup = AbortSignal.any([lifetime, AbortSignal.timeout(15_000)]);
  let listener: HostUnixEgressListener | undefined;
  let scope: DarwinOwnedScopeRegistration | undefined;
  let authorizationSent = false;
  let stopping = false;

  function stop() {
    if (stopping || abort.signal.aborted) return;
    stopping = true;
    child.stdin.end();
    abort.abort();
    lifecycle?.requestRetirement();
  }
  lifetime.addEventListener("abort", stop, { once: true });
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  io?.on("error", stop);
  // The monitor's diagnostics can contain local paths. Drain them without forwarding.
  child.stderr.resume();
  const retired = once(child, "exit")
    .then(([code, reason]): DarwinOwnedSessionRetirement => {
      if (reason != null || (code !== 0 && code !== 137) || !scope)
        return isolationUnavailable(
          "Conversation retirement could not be verified",
        );
      const terminal = { exitCode: code, signal: null } as const;

      lifecycle.recordVerifiedRetirement({
        scope,
        terminal,
        authorizationSent,
      });

      return terminal;
    })
    .finally(async () => {
      lifetime.removeEventListener("abort", stop);
      abort.abort();
      await listener?.close();
      await rm(directory, { recursive: true, force: true });
    })
    .catch((cause: unknown) => {
      lifecycle.holdUncertainRetirement();

      return isolationUnavailable("Conversation retirement unavailable", cause);
    });

  // Observe a termination during the asynchronous gate exchange immediately.
  void retired.catch(() => abort.abort());
  async function dispose() {
    stop();
    try {
      await retired;
    } finally {
      io?.destroy();
      child.stderr.destroy();
      child.stdout.destroy();
    }
  }

  try {
    if (!(io instanceof Socket) || !(child.stderr instanceof Socket))
      return isolationUnavailable();
    const witness = monitorWitness.parse(
      JSON.parse(await readGate(child.stdout, startup)),
    );

    listener = await openConversationProviderEgress({
      owner: { executionId, intent },
      ownerSignal: lifetime,
      verifier,
      workloadUid: process.getuid!(),
      socketDirectory: directory,
      cgroupParent: runtime.parent,
      scope: {
        execution_id: executionId,
        boot_id: witness.boot,
        parent: { device: witness.device, inode: witness.parent },
        scope: { device: witness.device, inode: witness.scope },
      },
      isCurrent: (candidate) =>
        candidate.executionId === executionId &&
        !lifetime.aborted &&
        (!authorizationSent || input.isCurrent()),
    });
    startup.throwIfAborted();
    child.stdin.write("S");
    const { worker } = z
      .strictObject({ worker: z.number().int().positive() })
      .parse(JSON.parse(await readGate(child.stdout, startup)));

    const namespaceId = z
      .string()
      .regex(/^[1-9][0-9]{0,19}$/u)
      .parse(await readGate(io, startup));

    scope = {
      reservation,
      workerPid: worker,
      registration: {
        ...isolationOwnerProof(reservation),
        witness: {
          driver: "linux_bwrap",
          scopeKey: String(witness.scope),
          namespaceId,
        },
      },
    };
    await owner.registerScope(scope);
    await owner.assertCurrent();
    const settings = conversationClaudeSettings(
      request.executor.model,
    ).settings;
    const env = conversationAdapterEnvironment("/tmp/home", process.env);

    startup.throwIfAborted();
    owner.assertReleaseAuthority?.();
    authorizationSent = true;
    io.write(JSON.stringify({ env, settings }) + "\n");
    if ((await readGate(io, startup)) !== JSON.stringify(settings))
      return isolationUnavailable();
    await owner.assertCurrent();
    startup.throwIfAborted();

    return {
      registration: scope,
      io,
      stderr: child.stderr,
      stop,
      waitForRetirement: () => retired,
      dispose,
    };
  } catch (cause) {
    await dispose();

    return isolationUnavailable(
      "Conversation process authorization failed",
      cause,
    );
  }
}
