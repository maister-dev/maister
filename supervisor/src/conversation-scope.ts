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
import { mkdtemp, realpath, rm } from "node:fs/promises";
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
  const rawDirectory = await mkdtemp("/tmp/maister-acp-");
  const directory = await realpath(rawDirectory).catch(async (cause: unknown) => {
    await rm(rawDirectory, { recursive: true, force: true }).catch(() => {});
    throw cause;
  });

  return { runtime, verifier, directory };
}

function waitForStreamDrain(stream: Socket, timeoutMs: number): Promise<void> {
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

const DISPOSE_GRACE_MS = 5_000;
const SIGTERM_ESCALATION_MS = 500;
const SIGKILL_ESCALATION_MS = 4_500;
const IO_DRAIN_GRACE_MS = 1_500;

/** Only a clean monitor refusal before provider authorization proves no start. */
export function recordConversationMonitorExit({
  owner,
  scope,
  authorizationSent,
  code,
  signal,
}: Readonly<{
  owner: DarwinOwnedScopeOwner;
  scope: DarwinOwnedScopeRegistration | undefined;
  authorizationSent: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
}>): DarwinOwnedSessionRetirement {
  const { lifecycle } = owner;

  if (!lifecycle) return isolationUnavailable();
  try {
    if (signal != null) return isolationUnavailable();
    if (!authorizationSent && !scope && code === 137 && lifecycle.recordPreflightNoStart) {
      lifecycle.recordPreflightNoStart(owner);

      return { exitCode: 137, signal: null };
    }
    if ((code !== 0 && code !== 137) || !scope)
      return isolationUnavailable("Conversation retirement could not be verified");
    const terminal = { exitCode: code, signal: null } as const;

    lifecycle.recordVerifiedRetirement({ scope, terminal, authorizationSent });

    return terminal;
  } catch (cause) {
    lifecycle.holdUncertainRetirement();

    return isolationUnavailable("Conversation retirement unavailable", cause);
  }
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
  const spawnMonitor = () =>
    spawn(
      "/usr/bin/python3",
      ["-I", "-B", "-S", launcher, JSON.stringify(config)],
      {
        cwd: "/",
        env: { LC_ALL: "C" },
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      },
    );
  let child: ReturnType<typeof spawnMonitor>;

  try {
    child = spawnMonitor();
  } catch (cause) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    lifecycle.recordPreflightNoStart?.(owner);

    return isolationUnavailable("Conversation launcher failed to start", cause);
  }
  const io = child.stdio[3];
  const abort = new AbortController();
  const expiresMs = Date.parse(intent.expiresAt) - Date.now();
  const lifetimeMs = Math.min(
    300_000,
    intent.policy.limits.timeoutMs,
    Math.max(1, Number.isFinite(expiresMs) ? expiresMs : 1),
  );
  const lifetime = AbortSignal.any([
    abort.signal,
    signal,
    AbortSignal.timeout(lifetimeMs),
  ]);
  const startup = AbortSignal.any([lifetime, AbortSignal.timeout(15_000)]);
  let listener: HostUnixEgressListener | undefined;
  let scope: DarwinOwnedScopeRegistration | undefined;
  let bootstrapAuthorized = false;
  let authorizationSent = false;
  let stopping = false;
  let stoppedAt: number | null = null;
  let termTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let resourcesCleaned = false;

  async function cleanupMonitorResources(): Promise<void> {
    if (resourcesCleaned) return;
    resourcesCleaned = true;
    lifetime.removeEventListener("abort", stop);
    abort.abort();
    if (termTimer) {
      clearTimeout(termTimer);
      termTimer = undefined;
    }
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = undefined;
    }
    await listener?.close().catch(() => {});
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }

  function stop() {
    if (stopping || abort.signal.aborted) return;
    stopping = true;
    stoppedAt = Date.now();
    child.stdin.end();
    abort.abort();
    if (bootstrapAuthorized) {
      try {
        lifecycle?.requestRetirement();
      } catch {
        // A superseding fence must not interrupt escalation. Only the
        // monitor exit can prove retirement, otherwise the scope stays held.
      }
    }
    if (child.exitCode === null && child.signalCode === null) {
      termTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGTERM");
          } catch {
            /* already exited */
          }
        }
      }, SIGTERM_ESCALATION_MS);
      termTimer.unref();
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already exited */
          }
        }
      }, SIGKILL_ESCALATION_MS);
      killTimer.unref();
    }
  }
  lifetime.addEventListener("abort", stop, { once: true });
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  io?.on("error", stop);
  // The monitor's diagnostics can contain local paths. Drain them without forwarding.
  child.stderr.resume();
  const verifiedRetirement = once(child, "exit").then(
    ([code, reason]) => recordConversationMonitorExit({
      owner, scope, authorizationSent, code, signal: reason,
    }),
    (cause: unknown) => {
      lifecycle.holdUncertainRetirement();

      return isolationUnavailable("Conversation monitor unavailable", cause);
    },
  );
  const retired = verifiedRetirement.then(
    async (terminal) => {
      await cleanupMonitorResources();

      return terminal;
    },
    async (cause) => {
      await cleanupMonitorResources();
      throw cause;
    },
  );

  // Observe a termination during the asynchronous gate exchange immediately.
  void retired.catch(() => abort.abort());

  async function disposeInternal(forceDestroyIo: boolean): Promise<void> {
    stop();
    const elapsedMs = stoppedAt === null ? 0 : Date.now() - stoppedAt;
    const waitMs = Math.max(0, DISPOSE_GRACE_MS - elapsedMs);
    let retiredCleanly = false;
    let waitTimer: ReturnType<typeof setTimeout> | undefined;

    try {
      const outcome =
        waitMs === 0
          ? "timed_out"
          : await Promise.race([
              retired.then(
                () => "retired" as const,
                () => "failed" as const,
              ),
              new Promise<"timed_out">((resolve) => {
                waitTimer = setTimeout(() => resolve("timed_out"), waitMs);
                waitTimer.unref();
              }),
            ]);

      if (outcome === "timed_out") lifecycle?.holdUncertainRetirement();
      retiredCleanly = outcome === "retired";
    } finally {
      if (waitTimer) clearTimeout(waitTimer);
      if (
        !forceDestroyIo &&
        retiredCleanly &&
        io instanceof Socket &&
        !io.destroyed &&
        !io.readableEnded &&
        (io.listenerCount("readable") > 0 || io.listenerCount("data") > 0)
      ) {
        io.end();
        await waitForStreamDrain(io, IO_DRAIN_GRACE_MS);
      }
      if (io && !io.destroyed) io.destroy();
      if (!child.stderr.destroyed) child.stderr.destroy();
      if (!child.stdout.destroyed) child.stdout.destroy();
    }
  }

  function dispose(): Promise<void> {
    return disposeInternal(false);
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
    bootstrapAuthorized = true;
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
    await disposeInternal(true);

    return isolationUnavailable(
      "Conversation process authorization failed",
      cause,
    );
  }
}
