import type { IsolationCapability } from "../../runtime/execution-isolation";
import type { ConversationScopeInput } from "./conversation-scope-capability";
import type { DarwinOwnedScopeOwner } from "./darwin-owned-scope";
import type { HostUnixEgressListener } from "./host-egress-listener";
import type { HostState } from "./host-state";
import type {
  DarwinOwnedScopeRegistration,
  DarwinOwnedSessionRetirement,
  DarwinOwnedSessionTransport,
} from "./session-process-transport";

import { spawn } from "node:child_process";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { Socket } from "node:net";
import { join } from "node:path";

import { z } from "zod";

import { conversationClaudeSettings } from "./claude-tool-arbitration";
import { openConversationProviderEgress } from "./conversation-provider-egress";
import {
  buildConversationIsolationCapability,
  CONVERSATION_LAUNCHER_PATH,
  monitorWitness,
  prepareConversation,
  readConversationAdapterPackageVersion,
  readGate,
  resolveConversationRuntime,
  waitForStreamDrain,
} from "./conversation-scope-capability";
import {
  isolationOwnerProof,
  isolationUnavailable,
} from "./protected-isolation-pipeline";
import { conversationAdapterEnvironment } from "./workspace-adapter-environment";

const DISPOSE_GRACE_MS = 5_000;
const SIGTERM_ESCALATION_MS = 500;
const SIGKILL_ESCALATION_MS = 4_500;
const IO_DRAIN_GRACE_MS = 1_500;

// Keep direct function declarations on the facade so namespace `vi.spyOn` hooks
// in supervisor integration tests continue to patch these entry points cleanly.
export function conversationAdapterPackageVersion(): string {
  return readConversationAdapterPackageVersion();
}

export function conversationIsolationCapability(
  identity: Pick<HostState, "hostKey" | "storeId" | "bootId">,
  build: string,
): IsolationCapability {
  return buildConversationIsolationCapability(identity, build);
}

export function conversationRuntime() {
  return resolveConversationRuntime();
}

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
    if (
      !authorizationSent &&
      !scope &&
      code === 137 &&
      lifecycle.recordPreflightNoStart
    ) {
      lifecycle.recordPreflightNoStart(owner);

      return { exitCode: 137, signal: null };
    }
    if ((code !== 0 && code !== 137) || !scope) {
      return isolationUnavailable(
        "Conversation retirement could not be verified",
      );
    }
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
      ["-I", "-B", "-S", CONVERSATION_LAUNCHER_PATH, JSON.stringify(config)],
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
    ([code, reason]) =>
      recordConversationMonitorExit({
        owner,
        scope,
        authorizationSent,
        code,
        signal: reason,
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
    if (!(io instanceof Socket) || !(child.stderr instanceof Socket)) {
      return isolationUnavailable();
    }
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
    if ((await readGate(io, startup)) !== JSON.stringify(settings)) {
      return isolationUnavailable();
    }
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
