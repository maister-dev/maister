import type { OfflineWorkspaceCommandDriver } from "../../workspace-workload-isolation";
import type { RuntimeLimits } from "../../runtime-limits";
// ADR-166 test harness: boot the supervisor routes in-process on a REAL
// execution-host state store (temp dir) with a fake ACP adapter fixture.
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { HostState } from "../../host-state";
import type { VerifiedIsolationSource } from "../../workload-profile";
import type { ProtectedProjectSetupDriver } from "../../protected-project-setup";
import type { OfflineIsolationDriver } from "../../offline-session-launch";
import type { IsolationCapability } from "../../../../runtime/execution-isolation";
import { registerProjectRunnerCheck } from "../../runner-smoke-engine";
import { registerWorkloadProjectBindings } from "../../workload-project-bindings";
import { registerWorkloadCompanyBindings } from "../../workload-company-bindings";
import type { CommandEnvelope, CommandKind } from "../../types";
import type { RuntimeEventSubscribers } from "../../runtime-event-subscribers";
import type { DispatchStandRestart } from "../../stand-operations/contracts";

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import Fastify from "fastify";
import pino, { type Logger } from "pino";

import { installPermissionCapTeardown } from "../../checkpoint-teardown";
import { startHeartbeatWatcher } from "../../heartbeat";
import { pendingPermissions } from "../../pending-permissions";
import { openHostState } from "../../host-state";
import { registerRoutes, type SpawnOverrides } from "../../http-api";
import { SessionRegistry } from "../../registry";
import { requestOwnedSessionTermination } from "../../execution-fence";
import { readSupervisorRelease, type SupervisorRelease } from "../../release-manifest";

export const FIXTURES_DIR = resolve(
  fileURLToPath(import.meta.url),
  "../../../../test/fixtures",
);

export const silentLogger = pino({ level: "silent" });

export async function fixtureSupervisorRelease(
  runtimeRoot: string,
  buildId = "fixture-build",
): Promise<SupervisorRelease> {
  const file = join(runtimeRoot, `release-${randomUUID()}.json`);
  await writeFile(file, JSON.stringify({
    schemaVersion: 1, release: "2.3.4", buildId, revision: "a".repeat(40),
    target: `${process.platform}-${process.arch}`, backend: { id: "host-process", version: "1" },
  }));
  return readSupervisorRelease(file);
}

/** Wire fixture only. No native driver is started or qualified by bootHost. */
export function fixtureIsolationCapability(
  { hostKey, storeId, bootId }: Pick<HostState, "hostKey" | "storeId" | "bootId">,
): IsolationCapability {
  return {
    hostKey, storeId, bootId, version: 1, build: "fixture-build", os: "darwin", osVersion: "26.2", arch: "arm64",
    driver: "darwin_seatbelt", driverVersion: "fixture-driver",
    profiles: [{ workloadClass: "acp_session", workspace: "worktree", network: "none", hardLimits: [] }],
  };
}

// `pendingPermissions` is a module singleton with ONE cap handler, and a test
// file may hold several hosts at once. The handler is installed once, over
// every booted registry, instead of being re-pointed at the last host booted.
const bootedRegistries = new Set<SessionRegistry>();
let capTeardownInstalled = false;

function owningRegistry(sessionId: string): SessionRegistry | undefined {
  for (const registry of bootedRegistries)
    if (registry.get(sessionId)) return registry;

  return undefined;
}

function installPermissionCapTeardownOnce(
  logger: Logger,
  killGraceMs: number,
): void {
  if (capTeardownInstalled) return;
  capTeardownInstalled = true;
  installPermissionCapTeardown({
    registry: {
      get: (sessionId) => owningRegistry(sessionId)?.get(sessionId),
      markIntentionalShutdown: (sessionId, reason, cause) =>
        owningRegistry(sessionId)?.markIntentionalShutdown(
          sessionId,
          reason,
          cause,
        ) ?? false,
    },
    permissions: pendingPermissions,
    logger,
    killGraceMs,
  });
}

export type BootedHost = {
  app: FastifyInstance;
  url: string;
  registry: SessionRegistry;
  hostState: HostState;
  runtimeRoot: string;
  stateDir: string;
  workspaceRoots: string[];
  stop: () => Promise<void>;
};

export type BootHostOptions = {
  dispatchStandRestart?: DispatchStandRestart;
  limits?: RuntimeLimits;
  now?: () => Date;
  fixture?: string;
  fixtureArgs?: string[];
  stateDir?: string;
  runtimeRoot?: string;
  workspaceRoots?: string[];
  pinnedKey?: string;
  killGraceMs?: number;
  steerTimeoutMs?: number;
  producerPauseMaxMs?: number;
  logger?: Logger;
  hostState?: HostState;
  enrolledWorkload?: true;
  verifiedIsolation?: VerifiedIsolationSource;
  protectedSetup?: ProtectedProjectSetupDriver;
  offlineIsolation?: OfflineIsolationDriver;
  offlineWorkspaceCommand?: OfflineWorkspaceCommandDriver;
  installedRelease?: SupervisorRelease | null;
  runtimeEventSubscribers?: RuntimeEventSubscribers;
  // Full override (a custom spawn function without a binary override); wins
  // over `fixture` / `fixtureArgs`.
  spawnOverrides?: SpawnOverrides;
};

export async function bootHost(
  opts: BootHostOptions = {},
): Promise<BootedHost> {
  const runtimeRoot =
    opts.runtimeRoot ?? (await mkdtemp(join(tmpdir(), "eh-rt-")));
  const stateDir =
    opts.stateDir ?? join(runtimeRoot, ".maister", "execution-host");
  const logger = opts.logger ?? silentLogger;
  const ownsHostState = !opts.hostState;
  const hostState =
    opts.hostState ??
    openHostState({
      stateDir,
      pinnedKey: opts.pinnedKey,
      logger,
      limits: opts.limits,
      now: opts.now,
    });
  const registry = new SessionRegistry(logger);
  const requestLogger: FastifyBaseLogger = logger;
  const app = Fastify({
    loggerInstance: requestLogger,
    logController: new Fastify.LogController({ disableRequestLogging: true }),
  });
  const workspaceRoots = opts.workspaceRoots ?? [await realpath(runtimeRoot)];
  const spawnOverrides: SpawnOverrides = opts.spawnOverrides ?? {
    binary: process.execPath,
    preArgs: [
      join(FIXTURES_DIR, opts.fixture ?? "mock-acp-lifecycle.mjs"),
      ...(opts.fixtureArgs ?? []),
    ],
  };

  const killGraceMs = opts.killGraceMs ?? 2_000;

  // ADR-180: without this, every bootHost() integration test silently has no
  // permission cap.
  bootedRegistries.add(registry);
  installPermissionCapTeardownOnce(logger, killGraceMs);
  const runnerChecks = opts.enrolledWorkload
    ? registerProjectRunnerCheck(app, hostState, runtimeRoot)
    : undefined;
  if (runnerChecks) {
    registerWorkloadCompanyBindings(app, hostState, runnerChecks, logger);
  }
  registerRoutes({
    app,
    registry,
    logger,
    runtimeRoot,
    killGraceMs,
    steerTimeoutMs: opts.steerTimeoutMs,
    producerPauseMaxMs: opts.producerPauseMaxMs,
    spawnOverrides,
    hostState,
    workspaceSources: runnerChecks
      ? registerWorkloadProjectBindings(
          app,
          hostState,
          runnerChecks.approved,
          runtimeRoot,
          opts.protectedSetup,
        )
      : undefined,
    companyWorkspaceEnabled: Boolean(runnerChecks),
    verifiedIsolation: opts.verifiedIsolation,
    offlineIsolation: opts.offlineIsolation,
    offlineWorkspaceCommand: opts.offlineWorkspaceCommand,
    installedRelease: opts.installedRelease,
    workspaceRoots,
    runtimeEventSubscribers: opts.runtimeEventSubscribers,
    dispatchStandRestart: opts.dispatchStandRestart,
  });

  const stopHeartbeat = startHeartbeatWatcher({
    registry,
    logger,
    intervalMs: 60_000,
  });
  const url = await app.listen({ port: 0, host: "127.0.0.1" });

  return {
    app,
    url,
    registry,
    hostState,
    runtimeRoot,
    stateDir,
    workspaceRoots,
    stop: async () => {
      stopHeartbeat();
      bootedRegistries.delete(registry);
      const exits: Promise<void>[] = [];

      for (const entry of registry.list()) {
        const live = registry.get(entry.sessionId);

        // Unit suites register fake children (bare EventEmitters) — nothing to
        // kill. Real children are owned by the host even after a protocol
        // terminal event changed the session record away from `live`.
        if (
          live &&
          typeof live.child.pid === "number" &&
          live.child.exitCode === null &&
          live.child.signalCode === null
        ) {
          exits.push(
            new Promise<void>((resolve) => {
              const timeout = setTimeout(() => resolve(), 5_000);

              live.child.once("exit", () => {
                clearTimeout(timeout);
                resolve();
              });
              requestOwnedSessionTermination(live, "SIGKILL", logger);
              if (
                live.child.exitCode !== null ||
                live.child.signalCode !== null
              ) {
                clearTimeout(timeout);
                resolve();
              }
            }),
          );
        }
      }
      await Promise.all(exits);
      const terminals = await Promise.allSettled(
        registry
          .list()
          .map((record) => record.outputTerminal ?? record.outputDrained),
      );
      const failed = terminals.find((result) => result.status === "rejected");
      const storageAvailable = hostState.runtimeStorageAvailable();
      // Production parity (main.ts): a keep-alive socket whose streamed
      // response finished a tick ago is not yet idle when close() sweeps, and
      // the client honours the 72 s keep-alive hint, so force it after a grace.
      const forceClose = setTimeout(
        () => app.server.closeAllConnections(),
        1_000,
      );

      try {
        await app.close();
      } finally {
        clearTimeout(forceClose);
      }
      registry.clear("test-shutdown");
      if (ownsHostState) hostState.close();
      if (failed?.status === "rejected" && storageAvailable)
        throw failed.reason;
    },
  };
}

export async function cleanupRuntimeRoot(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
}

export function envelope(
  kind: CommandKind,
  fence: {
    hostKey: string;
    runId: string;
    assignmentId?: string;
    assignmentEpoch?: number;
  },
  payload: Record<string, unknown> = {},
  commandId: string = randomUUID(),
): CommandEnvelope {
  return {
    command: { id: commandId, kind, issuedAt: new Date().toISOString() },
    fence: {
      hostKey: fence.hostKey,
      assignmentId:
        fence.assignmentId ?? "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d",
      assignmentEpoch: fence.assignmentEpoch ?? 1,
      runId: fence.runId,
    },
    payload,
  };
}

export async function postJson(
  url: string,
  body: unknown,
  method: "POST" | "DELETE" = "POST",
): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();

  return {
    status: res.status,
    body: text ? JSON.parse(text) : null,
    headers: res.headers,
  };
}

// Tests that need a terminal prompt outcome intentionally perform two distinct
// protocol phases: a short admission request followed by receipt observation.
// This keeps legacy tests from accidentally restoring a long-lived HTTP API.
export async function completePrompt(
  host: BootedHost,
  sessionId: string,
  body: CommandEnvelope,
  timeoutMs = 5_000,
): Promise<{
  status: number;
  body: Record<string, unknown>;
  headers: Headers;
}> {
  const admitted = await postJson(
    `${host.url}/sessions/${sessionId}/prompts`,
    body,
  );

  if (admitted.status !== 202) {
    return admitted;
  }

  try {
    await waitFor(() => {
      const receipt = host.hostState.getReceipt(body.command.id);

      return receipt?.phase === "completed" || receipt?.phase === "rejected";
    }, timeoutMs);
  } catch (cause) {
    const record = host.registry.get(sessionId)?.record;

    throw new Error(
      `prompt ${body.command.id} receipt did not terminalize within ${timeoutMs}ms: ${JSON.stringify(
        {
          sessionId,
          phase: host.hostState.getReceipt(body.command.id)?.phase,
          outputPaused: record?.outputPaused,
          outputFailure: record?.outputFailure,
        },
      )}`,
      { cause },
    );
  }
  const receipt = host.hostState.getReceipt(body.command.id);

  if (!receipt) {
    throw new Error(`prompt ${body.command.id} completed without a receipt`);
  }
  if (
    !receipt.body ||
    typeof receipt.body !== "object" ||
    Array.isArray(receipt.body)
  ) {
    throw new Error(
      `prompt ${body.command.id} completed with a malformed receipt body`,
    );
  }

  return {
    status: receipt.httpStatus,
    body: receipt.body as Record<string, unknown>,
    headers: admitted.headers,
  };
}

export type HostTarget = {
  url: string;
  runtimeRoot: string;
  hostState: Pick<HostState, "hostKey">;
};

export type FenceInput = {
  runId: string;
  hostKey?: string;
  assignmentId?: string;
  assignmentEpoch?: number;
};

export function fenceFor(
  host: HostTarget,
  runId: string,
  extra: Omit<FenceInput, "runId"> = {},
): FenceInput & { hostKey: string } {
  return { hostKey: host.hostState.hostKey, runId, ...extra };
}

// ADR-166 strict contract: every create is handle-form, so a test adopts a
// plain directory under the host's runtime root first. ONE handle per
// (host key, run): later creates for the same run reuse it, which keeps a
// test's fence choreography (epochs, assignment ids, foreign host keys) on the
// CREATE rather than on the adoption. Adoption itself always fences with the
// real host key and the first caller's assignment.
const adoptedHandles = new Map<string, string>();

export async function adoptDirectory(
  host: HostTarget,
  fence: FenceInput,
  opts: { projectSlug?: string; dir?: string } = {},
): Promise<string> {
  const key = `${host.hostState.hostKey}:${fence.runId}`;
  const cached = adoptedHandles.get(key);

  if (cached) return cached;

  const dir = opts.dir ?? join(host.runtimeRoot, "workspaces", fence.runId);

  await mkdir(dir, { recursive: true });
  const res = await postJson(
    `${host.url}/workspaces/adopt`,
    envelope(
      "workspace.adopt",
      { ...fence, hostKey: host.hostState.hostKey },
      {
        runId: fence.runId,
        projectSlug: opts.projectSlug ?? "demo",
        kind: "directory",
        path: dir,
      },
    ),
  );

  if (res.status !== 200) {
    throw new Error(
      `POST /workspaces/adopt failed: ${res.status} ${JSON.stringify(res.body)}`,
    );
  }

  const id = res.body.executionWorkspaceId as string;

  adoptedHandles.set(key, id);

  return id;
}

export function createBody(
  executionWorkspaceId: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    executionWorkspaceId,
    stepId: "step-1",
    executor: { agent: "claude", model: "claude-sonnet-4-6" },
    ...extra,
  };
}

export async function createEnvelope(
  host: HostTarget,
  fence: FenceInput,
  extra: Record<string, unknown> = {},
  commandId?: string,
): Promise<CommandEnvelope> {
  const executionWorkspaceId = await adoptDirectory(host, fence);

  return envelope(
    "session.create",
    { hostKey: host.hostState.hostKey, ...fence },
    createBody(executionWorkspaceId, extra),
    commandId,
  );
}

export async function createSession(
  host: HostTarget,
  fence: FenceInput,
  extra: Record<string, unknown> = {},
): Promise<{ sessionId: string; pid: number; acpSessionId: string }> {
  const res = await postJson(
    `${host.url}/sessions`,
    await createEnvelope(host, fence, extra),
  );

  if (res.status !== 201) {
    throw new Error(
      `POST /sessions failed: ${res.status} ${JSON.stringify(res.body)}`,
    );
  }

  return res.body as { sessionId: string; pid: number; acpSessionId: string };
}

export function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 25,
): Promise<void> {
  return new Promise((resolveP, rejectP) => {
    const startedAt = Date.now();
    const tick = () => {
      if (predicate()) {
        resolveP();

        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        rejectP(new Error("waitFor timed out"));

        return;
      }
      setTimeout(tick, intervalMs);
    };

    tick();
  });
}
