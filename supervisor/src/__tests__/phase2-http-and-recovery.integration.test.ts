import type {
  IsolationApplied,
  IsolationCapability,
} from "../../../runtime/execution-isolation";
import type { ProjectMcpProbe } from "../../../runtime/execution-host-project-operation";
import type { EffectiveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import type { CommandReceiptRow, HostState, OpenHostStateOptions } from "../host-state";
import type { OfflineIsolationDriver } from "../offline-session-launch";
import type { ProtectedMcpProbeDriver } from "../protected-mcp-probe";
import type { ProtectedProjectSetupDriver } from "../protected-project-setup";
import type { DarwinOwnedScopeRegistration } from "../session-process-transport";
import type { CommandEnvelope, SessionRecord } from "../types";

import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import {
  access,
  mkdir,
  readFile,
  realpath,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { Socket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import Fastify, { type FastifyInstance } from "fastify";
import pino from "pino";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import {
  EXECUTION_HOST_KEY_HEADER,
} from "../../../runtime/execution-host-address";
import {
  isolationCapabilityDigest,
  parseIsolationIntent,
} from "../../../runtime/execution-isolation";
import {
  projectMcpProbeDigest,
  setupMaterialKey,
  setupOperationDigest,
  setupResourceKey,
} from "../../../runtime/execution-host-project-operation";
import { isolationPolicyDigest } from "../../../runtime/isolation-access-policy";
import {
  WORKSPACE_COMMAND_SCHEMA,
  WORKSPACE_RUN_OPERATION,
  workspaceEvidenceDigest,
} from "../../../runtime/workspace-prepare";
import { CommandReceipts } from "../command-receipts";
import {
  HOST_STATE_FILE,
  openHostState,
} from "../host-state";
import { registerRoutes } from "../http-api";
import { workspaceIsolationKey } from "../isolation-store";
import { stageProjectInput } from "../managed-project-input";
import * as offlineSession from "../offline-session-launch";
import { applyProtectedProjectSetup } from "../project-dependency-setup";
import { SessionRegistry } from "../registry";
import { registerProjectRunnerCheck } from "../runner-smoke-engine";
import {
  DEFAULT_RUNTIME_LIMITS,
  validateRuntimeLimits,
} from "../runtime-limits";
import { createOwnedDarwinSessionProcess } from "../session-process";
import { UnsettledSessionCreateError } from "../session-create-outcome";
import { registerWorkloadProjectBindings } from "../workload-project-bindings";
import { assertCanonicalDirectoryNoFollow } from "../workspace-file-root";

import {
  envelope,
  fixtureSupervisorRelease,
  waitFor,
} from "./_fixtures/boot-host";
import { createRuntimeRoot } from "./_fixtures/owned-runtime";

const silentLogger = pino({ level: "silent" });

async function makeTempDir(prefix: string): Promise<string> {
  return realpath(await createRuntimeRoot(prefix));
}

function openTestState(options: OpenHostStateOptions): Readonly<{
  state: HostState;
  close: () => void;
}> {
  const state = openHostState(options);
  let closed = false;

  function close(): void {
    if (closed) return;
    state.close();
    closed = true;
  }

  onTestFinished(close);

  return { state, close };
}

function openTestApp(): FastifyInstance {
  const app = Fastify({ logger: false });

  onTestFinished(() => app.close());

  return app;
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeCapability(
  state: HostState,
  buildId: string,
  profiles: IsolationCapability["profiles"],
): IsolationCapability {
  return {
    version: 1,
    hostKey: state.hostKey,
    storeId: state.storeId,
    bootId: state.bootId,
    build: buildId,
    os: "darwin",
    osVersion: "26.2",
    arch: "arm64",
    driver: "darwin_seatbelt",
    driverVersion: "fixture",
    profiles,
  };
}

function createProtectedApp(opts: {
  state: HostState;
  runtimeRoot: string;
  logger?: pino.Logger;
  registry?: SessionRegistry;
  capability?: IsolationCapability;
  installedRelease?: Awaited<ReturnType<typeof fixtureSupervisorRelease>>;
  offlineIsolation?: OfflineIsolationDriver;
  protectedSetup?: ProtectedProjectSetupDriver;
  protectedMcpProbe?: ProtectedMcpProbeDriver;
}) {
  const log = opts.logger ?? silentLogger;
  const app = openTestApp();
  const registry = opts.registry ?? new SessionRegistry(log);
  const runnerChecks = registerProjectRunnerCheck(
    app,
    opts.state,
    opts.runtimeRoot,
  );
  const workspaceSources = registerWorkloadProjectBindings(
    app,
    opts.state,
    runnerChecks.approved,
    opts.runtimeRoot,
    opts.protectedSetup,
    opts.protectedMcpProbe,
  );

  registerRoutes({
    app,
    registry,
    logger: log,
    runtimeRoot: opts.runtimeRoot,
    killGraceMs: 250,
    hostState: opts.state,
    workspaceRoots: [opts.runtimeRoot],
    workspaceSources,
    companyWorkspaceEnabled: true,
    installedRelease: opts.installedRelease ?? null,
    verifiedIsolation: opts.capability ? () => opts.capability! : undefined,
    offlineIsolation: opts.offlineIsolation,
  });

  return { app, registry, runnerChecks };
}

let nextFixturePid = 4242;

function seedProtectedLiveSession(input: {
  state: HostState;
  registry: SessionRegistry;
  workspaceDir: string;
  runId: string;
  assignmentId: string;
  epoch: number;
  status?: SessionRecord["status"];
  intentionalShutdown?: boolean;
  expiresAt?: string;
}) {
  const at = new Date().toISOString();
  const commandId = randomUUID();
  const executionId = randomUUID();
  const hostSessionId = randomUUID();
  const workspaceId = `ws_${randomUUID().replaceAll("-", "")}`;
  const policyDigest = "a".repeat(64);
  const authorityDigest = "b".repeat(64);
  const capabilityDigest = "c".repeat(64);
  const requestDigest = "d".repeat(64);
  const acpSessionId = `acp-${randomUUID().slice(0, 8)}`;

  input.state.setFence(input.runId, input.assignmentId, input.epoch);
  input.state.insertWorkspace({
    id: workspaceId,
    runId: input.runId,
    projectSlug: "fixture",
    kind: "directory",
    path: input.workspaceDir,
    realPath: input.workspaceDir,
    repoPath: null,
    runDir: input.workspaceDir,
    adoptedAt: at,
    releasedAt: null,
    contextMounts: null,
  });

  const workerPid = nextFixturePid++;
  const record: SessionRecord = {
    sessionId: hostSessionId,
    runId: input.runId,
    assignmentId: input.assignmentId,
    assignmentEpoch: input.epoch,
    createdByCommandId: commandId,
    executionWorkspaceId: workspaceId,
    workspaceGeneration: 1,
    isolationExpiresAt:
      input.expiresAt ?? new Date(Date.now() + 60_000).toISOString(),
    adapter: "codex",
    sessionName: "default",
    projectSlug: "fixture",
    stepId: "step-1",
    status: input.status ?? "live",
    pid: workerPid,
    startedAt: at,
    logPath: join(input.workspaceDir, "session.log"),
    worktreePath: input.workspaceDir,
    monotonicId: 5,
    acpSessionId,
    capabilities: { steering: { supported: true } },
  };
  const proof = { executionId, capabilityDigest, policyDigest, requestDigest };
  const binding = {
    version: 1 as const,
    createCommandId: commandId,
    executionId,
    policyDigest,
  };
  const application: IsolationApplied = {
    version: 1,
    owner: {
      kind: "acp_session",
      commandId,
      runId: input.runId,
      assignmentId: input.assignmentId,
      assignmentEpoch: input.epoch,
      slot: "default",
    },
    target: {
      hostKey: input.state.hostKey,
      storeId: input.state.storeId,
      bootId: input.state.bootId,
      capabilityDigest,
      workspace: { id: workspaceId, generation: 1 },
    },
    executionId,
    policyDigest,
    authorityDigest,
    hostSessionId,
    driver: "darwin_seatbelt",
    class: "isolated",
    appliedAt: at,
  };
  const registered: DarwinOwnedScopeRegistration = {
    reservation: {
      ...proof,
      owner: {
        kind: "acp_session",
        commandId,
        runId: input.runId,
        assignmentId: input.assignmentId,
        epoch: input.epoch,
      },
      driver: "darwin_seatbelt",
      authorityDigest,
      workspace: { handle: workspaceId, generation: 1 },
      physical: {
        key: workspaceIsolationKey(input.workspaceDir),
        generation: 1,
      },
      nextRetryAt: at,
    },
    registration: {
      ...proof,
      witness: {
        driver: "darwin_seatbelt",
        scopeKey: String(workerPid),
        monitorPid: workerPid,
      },
    },
    workerPid,
  };

  const receipt: CommandReceiptRow = {
    commandId,
    runId: input.runId,
    assignmentId: input.assignmentId,
    epoch: input.epoch,
    kind: "session.create",
    hostKey: input.state.hostKey,
    requestDigest,
    hostSessionId: null,
    eventId: null,
    phase: "accepted",
    httpStatus: 202,
    body: { commandId, state: "accepted" },
    receivedAt: at,
    completedAt: null,
  };

  input.state.putReceipt(
    receipt,
    { kind: "producer", outputBindingCount: 0 },
    registered.reservation,
  );
  input.state.registerSessionProcess({
    commandId,
    runId: input.runId,
    assignmentId: input.assignmentId,
    epoch: input.epoch,
    hostSessionId,
    processGroup: registered.workerPid,
    isolation: registered.registration,
  });

  const retireFixtureScope = () => {
    input.state.isolation.retire({
      executionId,
      capabilityDigest,
      policyDigest,
      requestDigest,
      kind: "scope_empty",
      nativeScopeKey: String(workerPid),
      retirementDigest: workspaceEvidenceDigest({
        protocol: "darwin-scope-retired.v1",
        executionId,
        kind: "scope_empty",
      }),
    });
    input.state.releaseSessionProcess(commandId, new Date().toISOString());
  };
  let resolveRetirement: (res: {
    exitCode: number;
    signal: null;
    workerExit: true;
  }) => void = () => {};
  const retiredPromise = new Promise<{
    exitCode: number;
    signal: null;
    workerExit: true;
  }>((resolve) => {
    resolveRetirement = resolve;
  });
  const io = new Socket();
  const stderr = new Socket();
  const child = createOwnedDarwinSessionProcess(
    {
      registration: registered,
      io,
      stderr,
      stop() {
        retireFixtureScope();
        resolveRetirement({ exitCode: 137, signal: null, workerExit: true });
      },
      waitForRetirement: () => retiredPromise,
      async dispose() {
        io.destroy();
        stderr.destroy();
      },
    },
    hostSessionId,
    silentLogger,
  );

  child.once("exit", () => {
    record.status = "exited";
    record.terminalPublished = true;
  });

  if (input.status === "exited") {
    resolveRetirement({ exitCode: 0, signal: null, workerExit: true });
  }
  input.state.putReceiptWithRuntimeEvent(
    {
      ...receipt,
      phase: "completed",
      httpStatus: 201,
      completedAt: at,
      body: {
        sessionId: hostSessionId,
        acpSessionId,
        steeringSupported: true,
        isolationApplied: application,
      },
    },
    {
      draft: {
        runId: input.runId,
        assignmentId: input.assignmentId,
        assignmentEpoch: input.epoch,
        hostSessionId,
        occurredAt: at,
        eventType: "session.created",
        payload: {
          createdByCommandId: commandId,
          adapter: "codex",
          sessionName: "default",
          acpSessionId,
          steeringSupported: true,
          isolationApplied: application,
        },
      },
    },
    undefined,
    { ...proof, appliedDigest: workspaceEvidenceDigest(application) },
  );
  if (input.status === "exited") {
    input.state.isolation.retire({
      executionId,
      capabilityDigest,
      policyDigest,
      requestDigest,
      kind: "scope_empty",
      nativeScopeKey: String(workerPid),
      retirementDigest: workspaceEvidenceDigest({
        protocol: "darwin-scope-retired.v1",
        executionId,
        kind: "scope_empty",
      }),
    });
    input.state.releaseSessionProcess(commandId, at);
  }

  input.registry.register(record, child, new EventEmitter(), { acpSessionId });
  if (input.intentionalShutdown) {
    input.registry.markIntentionalShutdown(hostSessionId, "intentional");
  }

  return {
    commandId,
    executionId,
    hostSessionId,
    workspaceId,
    binding,
    child,
  };
}

describe("Phase 2 Milestone 2E supervisor HTTP & recovery integration", () => {
  it("POST /sessions/:id/checkpoint enforces isolationBinding on live sessions while preserving teardown, idempotency, and higher-epoch successor checkpoints", async () => {
    const root = await makeTempDir("p2-checkpoint-");
    const { state } = openTestState({ stateDir: join(root, "db") });

    const wsDir = join(root, "ws");

    await mkdir(wsDir, { mode: 0o700 });
    const { app, registry } = createProtectedApp({ state, runtimeRoot: root });

    // 1. Live session: missing or mismatched binding returns 409 isolation_unavailable
    const liveWs = join(root, "ws-live");

    await mkdir(liveWs, { mode: 0o700 });
    const liveRun = `run-live-${randomUUID().slice(0, 8)}`;
    const liveAssignment = randomUUID();
    const live = seedProtectedLiveSession({
      state,
      registry,
      workspaceDir: liveWs,
      runId: liveRun,
      assignmentId: liveAssignment,
      epoch: 1,
    });

    const missingRes = await app.inject({
      method: "POST",
      url: `/sessions/${live.hostSessionId}/checkpoint`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: envelope("session.checkpoint", {
        hostKey: state.hostKey,
        runId: liveRun,
        assignmentId: liveAssignment,
        assignmentEpoch: 1,
      }),
    });

    expect(missingRes.statusCode).toBe(409);
    expect(missingRes.json().details?.reason).toBe("isolation_unavailable");
    expect(registry.get(live.hostSessionId)?.record.status).toBe("live");

    const mismatchRes = await app.inject({
      method: "POST",
      url: `/sessions/${live.hostSessionId}/checkpoint`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: envelope(
        "session.checkpoint",
        {
          hostKey: state.hostKey,
          runId: liveRun,
          assignmentId: liveAssignment,
          assignmentEpoch: 1,
        },
        {
          isolationBinding: {
            ...live.binding,
            executionId: randomUUID(),
          },
        },
      ),
    });

    expect(mismatchRes.statusCode).toBe(409);
    expect(mismatchRes.json().details?.reason).toBe("isolation_unavailable");

    // Matching isolationBinding on live session proceeds past authority check and parks session
    const validCmd = envelope(
      "session.checkpoint",
      {
        hostKey: state.hostKey,
        runId: liveRun,
        assignmentId: liveAssignment,
        assignmentEpoch: 1,
      },
      { isolationBinding: live.binding },
    );
    const liveOk = await app.inject({
      method: "POST",
      url: `/sessions/${live.hostSessionId}/checkpoint`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: validCmd,
    });

    expect(liveOk.statusCode).toBe(200);
    expect(liveOk.json()).toMatchObject({
      alreadyCheckpointed: false,
      sessionId: live.hostSessionId,
    });

    // Replay of terminal checkpoint succeeds even without re-evaluating live state
    const replayOk = await app.inject({
      method: "POST",
      url: `/sessions/${live.hostSessionId}/checkpoint`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: validCmd,
    });

    expect(replayOk.statusCode).toBe(200);
    expect(replayOk.headers["x-maister-command-replayed"]).toBe("true");

    // 2. Retained-teardown session (intentionalShutdown + expired lease): checkpoint without binding succeeds, mismatched fails
    const tdWs = join(root, "ws-td");

    await mkdir(tdWs, { mode: 0o700 });
    const tdRun = `run-td-${randomUUID().slice(0, 8)}`;
    const tdAssignment = randomUUID();
    const td = seedProtectedLiveSession({
      state,
      registry,
      workspaceDir: tdWs,
      runId: tdRun,
      assignmentId: tdAssignment,
      epoch: 1,
      intentionalShutdown: true,
      expiresAt: new Date(Date.now() - 5_000).toISOString(),
    });

    const tdMismatch = await app.inject({
      method: "POST",
      url: `/sessions/${td.hostSessionId}/checkpoint`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: envelope(
        "session.checkpoint",
        {
          hostKey: state.hostKey,
          runId: tdRun,
          assignmentId: tdAssignment,
          assignmentEpoch: 1,
        },
        {
          isolationBinding: {
            ...td.binding,
            executionId: randomUUID(),
          },
        },
      ),
    });

    expect(tdMismatch.statusCode).toBe(409);

    const tdOk = await app.inject({
      method: "POST",
      url: `/sessions/${td.hostSessionId}/checkpoint`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: envelope("session.checkpoint", {
        hostKey: state.hostKey,
        runId: tdRun,
        assignmentId: tdAssignment,
        assignmentEpoch: 1,
      }),
    });

    expect(tdOk.statusCode).toBe(200);
    expect(tdOk.json().alreadyCheckpointed).toBe(false);

    // 3. Already-exited protected session returns alreadyCheckpointed: true
    const exitedWs = join(root, "ws-exited");

    await mkdir(exitedWs, { mode: 0o700 });
    const exitedRun = `run-exited-${randomUUID().slice(0, 8)}`;
    const exitedAssignment = randomUUID();
    const exited = seedProtectedLiveSession({
      state,
      registry,
      workspaceDir: exitedWs,
      runId: exitedRun,
      assignmentId: exitedAssignment,
      epoch: 1,
      status: "exited",
    });

    const exitedRes = await app.inject({
      method: "POST",
      url: `/sessions/${exited.hostSessionId}/checkpoint`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: envelope("session.checkpoint", {
        hostKey: state.hostKey,
        runId: exitedRun,
        assignmentId: exitedAssignment,
        assignmentEpoch: 1,
      }),
    });

    expect(exitedRes.statusCode, exitedRes.body).toBe(200);
    expect(exitedRes.json().alreadyCheckpointed).toBe(true);

    // 4. Higher-epoch successor.checkpoint on LIVE protected session evicts epoch 1 and returns alreadyCheckpointed: true
    const succWs = join(root, "ws-succ");

    await mkdir(succWs, { mode: 0o700 });
    const succRun = `run-succ-${randomUUID().slice(0, 8)}`;
    const succAssignment1 = randomUUID();
    const succAssignment2 = randomUUID();
    const succ = seedProtectedLiveSession({
      state,
      registry,
      workspaceDir: succWs,
      runId: succRun,
      assignmentId: succAssignment1,
      epoch: 1,
    });

    const succRes = await app.inject({
      method: "POST",
      url: `/sessions/${succ.hostSessionId}/checkpoint`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: envelope("session.checkpoint", {
        hostKey: state.hostKey,
        runId: succRun,
        assignmentId: succAssignment2,
        assignmentEpoch: 2,
      }),
    });

    expect(succRes.statusCode).toBe(200);
    expect(succRes.json().alreadyCheckpointed).toBe(true);
    expect(state.getFence(succRun)).toMatchObject({
      assignmentId: succAssignment2,
      epoch: 2,
    });
  });

  it("DELETE /sessions/:id on pending protected creates supports higher-epoch Stop, outbox events, replay after cleanup, and evictLowerEpochSessions", async () => {
    const root = await makeTempDir("p2-pending-del-");
    const { state } = openTestState({ stateDir: join(root, "db") });

    const homeDir = join(root, "homes");
    const wsDir = join(root, "ws");

    await mkdir(homeDir, { mode: 0o700 });
    await mkdir(wsDir, { mode: 0o700 });
    const homeParent = await assertCanonicalDirectoryNoFollow(homeDir);
    const wsRoot = await assertCanonicalDirectoryNoFollow(wsDir);
    const release = await fixtureSupervisorRelease(root);
    const capability = makeCapability(state, release.buildId, [
      {
        workloadClass: "acp_session",
        workspace: "worktree",
        network: "none",
        hardLimits: [],
      },
    ]);
    const capDigest = isolationCapabilityDigest(capability);
    const policy: EffectiveIsolationPolicy = {
      version: 1,
      workspace: "worktree",
      network: "none",
      destinationIds: [],
      serviceIds: [],
      toolIds: [],
      mcpIds: [],
      readOnlyRootIds: [],
      writableRootIds: [],
      hardLimits: [],
      limits: {
        timeoutMs: 30_000,
        memoryBytes: 1_073_741_824,
        cpuMillicores: 1_000,
        processes: 16,
      },
    };
    const policyDigest = isolationPolicyDigest(policy);

    let enteredLaunch = () => {};
    let currentLaunchSignal: AbortSignal | undefined;
    let currentExecutionId = "";
    let currentCommandId = "";
    let currentHostSessionId = "";
    let blockStart = true;
    const waitForEnteredLaunch = () =>
      new Promise<void>((resolve) => {
        enteredLaunch = resolve;
      });

    const { app, registry } = createProtectedApp({
      state,
      runtimeRoot: root,
      installedRelease: release,
      capability,
      offlineIsolation: {
        homeParent,
        assertRunnerReady() {},
        async start(input) {
          currentExecutionId = input.owner.reservation.executionId;
          currentCommandId =
            input.intent.owner.kind === "acp_session"
              ? input.intent.owner.commandId
              : "";
          currentHostSessionId = input.owner.hostSessionId ?? "";
          currentLaunchSignal = input.signal;
          enteredLaunch();
          if (blockStart) {
            await new Promise<void>((resolve) => {
              if (input.signal.aborted) {
                resolve();

                return;
              }
              input.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
          }
          // Simulate clean scope retirement on abort
          state.isolation.retire({
            executionId: currentExecutionId,
            capabilityDigest: capDigest,
            policyDigest,
            requestDigest: input.owner.reservation.requestDigest,
            kind: "no_start",
            retirementDigest: sha256Hex("retired-" + currentCommandId),
          });
          const { UnstartedSessionProcessError } =
            await import("../session-create-outcome");
          const { SupervisorError } = await import("../types");

          throw new UnstartedSessionProcessError(
            new SupervisorError("PRECONDITION", "stopped-while-pending"),
          );
        },
      },
    });

    const buildCreate = (
      runId: string,
      assignmentId: string,
      epoch: number,
      handle: string,
      commandId: string,
    ) => {
      const intent = parseIsolationIntent({
        version: 1,
        owner: {
          kind: "acp_session",
          commandId,
          runId,
          assignmentId,
          assignmentEpoch: epoch,
          slot: "default",
        },
        target: {
          hostKey: state.hostKey,
          storeId: state.storeId,
          bootId: state.bootId,
          capabilityDigest: capDigest,
          workspace: { id: handle, generation: 1 },
        },
        policy,
        policyDigest,
        authorityDigest: "b".repeat(64),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      });

      return envelope(
        "session.create",
        {
          hostKey: state.hostKey,
          runId,
          assignmentId,
          assignmentEpoch: epoch,
        },
        {
          executionWorkspaceId: handle,
          stepId: "step-1",
          executor: { agent: "codex", model: "fixture" },
          runner: {
            version: 1,
            runnerId: "codex-default",
            adapter: "codex",
            capabilityAgent: "codex",
            model: "fixture",
            provider: { kind: "openai" },
            permissionPolicy: "default",
          },
          isolationIntent: intent,
        },
        commandId,
      );
    };

    // Part A: Higher-epoch DELETE stops pending create, emits session.command outbox event, and replays 204 after cleanup
    const run1 = `run-del-${randomUUID().slice(0, 8)}`;
    const a1 = randomUUID();
    const a2 = randomUUID();
    const h1 = `ws_${randomUUID().replaceAll("-", "")}`;
    const c1 = randomUUID();

    const materializeEmpty = async (
      owner: {
        kind: "assignment";
        hostKey: string;
        runId: string;
        assignmentId: string;
        assignmentEpoch: number;
      },
      handle: string,
    ) => {
      const inputDigest = "a".repeat(64);
      const content = JSON.stringify({
        version: 1,
        workspaceInputDigest: inputDigest,
        files: [],
      });
      const sha256 = sha256Hex(content);
      const objectId = randomUUID();

      state.recordWorkspaceInput(handle, 1, inputDigest, "ownWorktree");
      await app.inject({
        method: "POST",
        url: "/runtime-objects",
        headers: { [EXECUTION_HOST_KEY_HEADER]: owner.hostKey },
        payload: envelope("runtime_object.reserve", owner, {
          objectId,
          kind: "capability_profile",
          logicalName: "workspace-inputs.json",
          mimeType: "application/json",
          sizeBytes: Buffer.byteLength(content),
          sha256,
          generation: 1,
          retentionClass: "run",
        }),
      });
      await app.inject({
        method: "PUT",
        url: `/runtime-objects/${objectId}/content`,
        headers: {
          [EXECUTION_HOST_KEY_HEADER]: owner.hostKey,
          "content-type": "application/octet-stream",
          "content-length": String(Buffer.byteLength(content)),
          "content-digest": `sha-256=:${Buffer.from(sha256, "hex").toString("base64")}:`,
          "x-maister-command-id": randomUUID(),
          "x-maister-command-issued-at": new Date().toISOString(),
          "x-maister-assignment-id": owner.assignmentId,
          "x-maister-assignment-epoch": String(owner.assignmentEpoch),
          "x-maister-object-generation": "1",
          "x-maister-sha256": sha256,
        },
        payload: Buffer.from(content, "utf8"),
      });
      const matCommandId = randomUUID();
      const mat = await app.inject({
        method: "POST",
        url: `/v1/workspaces/${handle}/materialization`,
        headers: { [EXECUTION_HOST_KEY_HEADER]: owner.hostKey },
        payload: {
          workspaceProtocol: 1,
          command: {
            id: matCommandId,
            kind: "workspace.materialize",
            issuedAt: new Date().toISOString(),
          },
          owner,
          payload: {
            generation: 1,
            manifestDigest: sha256,
            objects: [{ objectId, sha256 }],
          },
        },
      });

      expect(mat.statusCode).toBe(202);
      await waitFor(() => {
        const r = state.getReceipt(matCommandId);

        return r?.phase === "completed" || r?.phase === "rejected";
      });
      expect(state.getReceipt(matCommandId)?.phase).toBe("completed");
    };

    state.setFence(run1, a1, 2);
    state.insertWorkspace({
      id: h1,
      runId: run1,
      projectSlug: "fixture",
      kind: "git_worktree",
      path: wsRoot.realPath,
      realPath: wsRoot.realPath,
      fileRoots: { workspace: wsRoot },
      repoPath: wsRoot.realPath,
      runDir: root,
      adoptedAt: new Date().toISOString(),
      releasedAt: null,
      contextMounts: null,
    });
    await materializeEmpty(
      {
        kind: "assignment",
        hostKey: state.hostKey,
        runId: run1,
        assignmentId: a1,
        assignmentEpoch: 2,
      },
      h1,
    );

    // Only the synchronous driver check sees the fixture's Darwin platform.
    // Stop, fencing and recovery still read the actual host process identity.
    const { assertOfflineReady } = offlineSession;
    using readiness = vi.spyOn(offlineSession, "assertOfflineReady");

    readiness.mockImplementation((...args) => {
      using platform = vi.spyOn(process, "platform", "get");

      platform.mockReturnValue("darwin");
      assertOfflineReady(...args);
    });
    const launchEntered1 = waitForEnteredLaunch();
    const createPromise1 = app.inject({
      method: "POST",
      url: "/sessions",
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: buildCreate(run1, a1, 2, h1, c1),
    });

    await Promise.race([
      launchEntered1,
      createPromise1.then((res) => {
        throw new Error(
          `create1 exited before launch: ${res.statusCode} ${res.body}`,
        );
      }),
    ]);
    const pendingSessionId = currentHostSessionId;

    // Empty-body DELETE on unknown session returns 404; on known session requires envelope (409)
    const unknownEmptyDelete = await app.inject({
      method: "DELETE",
      url: `/sessions/${randomUUID()}`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
    });

    expect(unknownEmptyDelete.statusCode).toBe(404);
    const pendingEmptyDelete = await app.inject({
      method: "DELETE",
      url: `/sessions/${pendingSessionId}`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
    });

    expect(pendingEmptyDelete.statusCode).toBe(409);

    // Strictly lower epoch (1 < 2) is fenced
    const lowerStop = await app.inject({
      method: "DELETE",
      url: `/sessions/${pendingSessionId}`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: envelope("session.delete", {
        hostKey: state.hostKey,
        runId: run1,
        assignmentId: randomUUID(),
        assignmentEpoch: 1,
      }),
    });

    expect(lowerStop.statusCode).toBe(409);
    expect(lowerStop.json().code).toBe("FENCED");

    // Seed a live sibling session on the same run under epoch 2 (separate worktree)
    // to verify P1-04: higher-epoch DELETE on a pending protected create must also
    // evict lower-epoch live sibling sessions before returning 204.
    const siblingWs = join(root, "ws-sibling");

    await mkdir(siblingWs, { mode: 0o700 });
    const sibling = seedProtectedLiveSession({
      state,
      registry,
      workspaceDir: siblingWs,
      runId: run1,
      assignmentId: a1,
      epoch: 2,
    });

    // Higher-epoch Stop (epoch 3 > 2) succeeds with 204, evicts epoch-2 sibling,
    // emits session.command, and updates fence
    const higherStopEnvelope = envelope("session.delete", {
      hostKey: state.hostKey,
      runId: run1,
      assignmentId: a2,
      assignmentEpoch: 3,
    });
    const higherStop = await app.inject({
      method: "DELETE",
      url: `/sessions/${pendingSessionId}`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: higherStopEnvelope,
    });

    expect(higherStop.statusCode, higherStop.body).toBe(204);
    expect(currentLaunchSignal?.aborted).toBe(true);
    expect(sibling.child.killed).toBe(true);
    expect(registry.get(sibling.hostSessionId)?.record.fencedByEpoch).toBe(3);
    const createResult1 = await createPromise1;

    expect(createResult1.statusCode).toBe(409);
    expect(state.getFence(run1)).toMatchObject({
      assignmentId: a2,
      epoch: 3,
    });

    // Mismatched terminal DELETE replay with epoch 4 must be rejected 409
    // WITHOUT advancing run_fences to epoch 4.
    const mutatedReplay = await app.inject({
      method: "DELETE",
      url: `/sessions/${pendingSessionId}`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: {
        ...higherStopEnvelope,
        fence: {
          hostKey: state.hostKey,
          runId: run1,
          assignmentId: randomUUID(),
          assignmentEpoch: 4,
        },
      },
    });

    expect(mutatedReplay.statusCode).toBe(409);
    expect(state.getFence(run1)?.epoch).toBe(3);

    // Outbox has canonical session.command event for the pending delete
    const events1 = state.runtimeEventsAfter(
      state.getRuntimeEventStreamId(),
      null,
    );

    expect(
      events1.some(({ envelope: evt }) => {
        const payload = evt.payload as Record<string, unknown> | null;

        return (
          evt.eventType === "session.command" &&
          evt.hostSessionId === pendingSessionId &&
          payload?.commandId === higherStopEnvelope.command.id &&
          payload.kind === "session.delete" &&
          payload.phase === "completed" &&
          payload.status === "succeeded"
        );
      }),
    ).toBe(true);

    // Retry AFTER pendingProtectedCreates cleanup replays 204 instead of 404
    const replayedAfterCleanup = await app.inject({
      method: "DELETE",
      url: `/sessions/${pendingSessionId}`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: higherStopEnvelope,
    });

    expect(replayedAfterCleanup.statusCode).toBe(204);
    expect(replayedAfterCleanup.headers["x-maister-command-replayed"]).toBe(
      "true",
    );

    // Part B: evictLowerEpochSessions stops an in-flight lower-epoch pending protected create when epoch 2 session.create arrives
    const run2 = `run-evict-${randomUUID().slice(0, 8)}`;
    const b1 = randomUUID();
    const b2 = randomUUID();
    const h2 = `ws_${randomUUID().replaceAll("-", "")}`;
    const c2a = randomUUID();
    const c2b = randomUUID();

    state.setFence(run2, b1, 1);
    state.insertWorkspace({
      id: h2,
      runId: run2,
      projectSlug: "fixture",
      kind: "git_worktree",
      path: wsRoot.realPath,
      realPath: wsRoot.realPath,
      fileRoots: { workspace: wsRoot },
      repoPath: wsRoot.realPath,
      runDir: root,
      adoptedAt: new Date().toISOString(),
      releasedAt: null,
      contextMounts: null,
    });
    await materializeEmpty(
      {
        kind: "assignment",
        hostKey: state.hostKey,
        runId: run2,
        assignmentId: b1,
        assignmentEpoch: 1,
      },
      h2,
    );

    const launchEntered2 = waitForEnteredLaunch();
    const createPromise2a = app.inject({
      method: "POST",
      url: "/sessions",
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: buildCreate(run2, b1, 1, h2, c2a),
    });

    await Promise.race([
      launchEntered2,
      createPromise2a.then((res) => {
        throw new Error(
          `create2a exited before launch: ${res.statusCode} ${res.body}`,
        );
      }),
    ]);
    const evictedSignal = currentLaunchSignal!;

    blockStart = false;
    const create2b = await app.inject({
      method: "POST",
      url: "/sessions",
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: buildCreate(run2, b2, 2, h2, c2b),
    });

    expect(evictedSignal.aborted).toBe(true);
    expect(create2b.statusCode).toBe(409);
    expect((await createPromise2a).statusCode).toBe(409);
    expect(state.isolation.getCommand(c2a)?.phase).toBe("retired");
  });

  it("UnsettledSessionCreateError persists session_create_exit_unconfirmed under outbox budget pressure", async () => {
    const root = await makeTempDir("p2-unsettled-pressure-");
    const limits = validateRuntimeLimits({
      ...DEFAULT_RUNTIME_LIMITS,
      eventLowRows: 1,
      eventSoftRows: 2,
      eventHardRows: 3,
      eventLowBytes: 1024,
      eventSoftBytes: 2048,
      eventHardBytes: 4096,
    });
    const { state } = openTestState({ stateDir: join(root, "db"), limits });

    const receipts = new CommandReceipts(state, silentLogger);
    const runId = `run-pressure-${randomUUID().slice(0, 8)}`;
    const assignmentId = randomUUID();
    const commandId = randomUUID();
    const at = new Date().toISOString();

    state.setFence(runId, assignmentId, 1);
    const createEnv: CommandEnvelope = {
      command: { id: commandId, kind: "session.create", issuedAt: at },
      fence: {
        hostKey: state.hostKey,
        runId,
        assignmentId,
        assignmentEpoch: 1,
      },
      payload: { executionWorkspaceId: `ws_${"1".repeat(32)}` },
    };

    const unsettled = new UnsettledSessionCreateError({
      runId,
      sessionId: randomUUID(),
      stage: "terminal_output",
      killGraceMs: 250,
      cause: new Error("child did not settle"),
      retainedSession: null,
    });

    // Admit session.create before pressure hits, then saturate regular outbox to soft pressure
    let pressured = false;
    let freshProducerRefused = false;

    await expect(
      receipts.execute({
        envelope: createEnv,
        admission: { kind: "producer", outputBindingCount: 0 },
        async run() {
          for (let i = 0; i < 3; i++) {
            state.appendRuntimeEvent({
              draft: {
                runId,
                assignmentId,
                assignmentEpoch: 1,
                hostSessionId: null,
                eventType: "runtime_object.available",
                occurredAt: at,
                payload: { seq: i },
              },
              funding: { partition: "regular", overflow: "emergency" },
            });
          }
          pressured = state.runtimeEventOutboxStats().budget.pressured;
          try {
            state.putReceipt(
              {
                commandId: randomUUID(),
                runId,
                assignmentId,
                epoch: 1,
                kind: "session.create",
                hostKey: state.hostKey,
                hostSessionId: null,
                requestDigest: "e".repeat(64),
                eventId: null,
                phase: "accepted",
                httpStatus: 202,
                body: {},
                receivedAt: at,
                completedAt: null,
              },
              { kind: "producer", outputBindingCount: 0 },
            );
          } catch {
            freshProducerRefused = true;
          }
          throw unsettled;
        },
      }),
    ).rejects.toBe(unsettled);

    expect(pressured).toBe(true);
    expect(freshProducerRefused).toBe(true);
    expect(state.getReceipt(commandId)).toMatchObject({
      phase: "accepted",
      body: {
        code: "EXECUTOR_UNAVAILABLE",
        details: {
          reason: "session_create_exit_unconfirmed",
          stage: "terminal_output",
        },
      },
    });
  });

  it("P1-01: same-OS-boot supervisor restart holds pending unregistered workspace.run instead of fabricating no_start", async () => {
    const root = await makeTempDir("p2-ws-recover-");
    const dbDir = join(root, "db");
    const wsDir = join(root, "ws");

    await mkdir(wsDir, { mode: 0o700 });
    const { state: firstState, close: closeFirstState } = openTestState({ stateDir: dbDir });
    const runId = `run-ws-${randomUUID().slice(0, 8)}`;
    const assignmentId = randomUUID();
    const commandId = randomUUID();
    const executionId = randomUUID();
    const handle = `ws_${randomUUID().replaceAll("-", "")}`;
    const at = new Date().toISOString();
    const capDigest = "a".repeat(64);
    const polDigest = "b".repeat(64);
    const reqDigest = "c".repeat(64);
    const authDigest = "d".repeat(64);
    const physicalKey = workspaceIsolationKey(wsDir);

    firstState.setFence(runId, assignmentId, 1);
    firstState.insertWorkspace({
      id: handle,
      runId,
      projectSlug: "fixture",
      kind: "directory",
      path: wsDir,
      realPath: wsDir,
      repoPath: null,
      runDir: root,
      adoptedAt: at,
      releasedAt: null,
      contextMounts: null,
    });
    firstState.putReceipt(
      {
        commandId,
        runId,
        assignmentId,
        epoch: 1,
        hostKey: firstState.hostKey,
        kind: "workspace.run",
        hostSessionId: null,
        requestVersion: 1,
        requestSchema: WORKSPACE_COMMAND_SCHEMA,
        requestDigest: reqDigest,
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: {
          operationId: WORKSPACE_RUN_OPERATION,
          workspaceTarget: { kind: "workspace", handle, generation: 1 },
        },
        receivedAt: at,
        completedAt: null,
      },
      { kind: "new_work" },
      {
        executionId,
        owner: {
          kind: "workspace_command",
          commandId,
          runId,
          assignmentId,
          epoch: 1,
        },
        driver: "darwin_seatbelt",
        capabilityDigest: capDigest,
        policyDigest: polDigest,
        authorityDigest: authDigest,
        requestDigest: reqDigest,
        workspace: { handle, generation: 1 },
        physical: { key: physicalKey, generation: 1 },
        nextRetryAt: at,
      },
    );
    expect(firstState.outstandingWorkspaceWorkloads()).toBe(true);
    closeFirstState();

    // Restart supervisor on the SAME OS boot (new bootId only): a crash between
    // native bootstrap and registration cannot be proven no_start. Scope MUST
    // move to held (scope_unverified) and keep workspace/quiescence held.
    const { state: reopened } = openTestState({ stateDir: dbDir });

    expect(reopened.recoverAcceptedPromptReceipts()).toBe(0);
    expect(reopened.isolation.getCommand(commandId)).toMatchObject({
      phase: "held",
      hold_reason: "scope_unverified",
      retirement_kind: null,
    });
    expect(reopened.outstandingWorkspaceWorkloads()).toBe(true);
    expect(reopened.isolation.hasWorkspaceHold(physicalKey)).toBe(true);

    const { app } = createProtectedApp({ state: reopened, runtimeRoot: root });
    const heldRes = await app.inject({
      method: "GET",
      url: `/v1/commands/${commandId}`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: reopened.hostKey },
    });

    expect(heldRes.statusCode).toBe(200);
    expect(heldRes.json()).toMatchObject({
      commandId,
      phase: "accepted",
    });
    expect(reopened.outstandingWorkspaceWorkloads()).toBe(true);
    expect(reopened.isolation.hasWorkspaceHold(physicalKey)).toBe(true);

    // Only positive retirement proof (e.g., driver-verified no_start or
    // scope_empty / os_boot_changed) settles the receipt and clears holds.
    reopened.isolation.retire({
      executionId,
      capabilityDigest: capDigest,
      policyDigest: polDigest,
      requestDigest: reqDigest,
      kind: "no_start",
      retirementDigest: "e".repeat(64),
    });

    const settledRes = await app.inject({
      method: "GET",
      url: `/v1/commands/${commandId}`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: reopened.hostKey },
    });

    expect(settledRes.statusCode).toBe(200);
    expect(settledRes.json()).toMatchObject({
      commandId,
      phase: "rejected",
      refusal: { details: { reason: "isolation_unavailable" } },
      isolationRetirement: {
        reason: "no_start",
        owner: { kind: "workspace_command", commandId },
      },
    });
    expect(reopened.outstandingWorkspaceWorkloads()).toBe(false);
    expect(reopened.isolation.hasWorkspaceHold(physicalKey)).toBe(false);
    expect(reopened.isolation.getCommand(commandId)?.phase).toBe("retired");
  });

  it("P1-01 + F12: workspace_command and acp_session enforce symmetric physical workspace exclusion and atomic workload registration", async () => {
    const root = await makeTempDir("p2-f12-excl-");
    const wsDir = join(root, "ws");

    await mkdir(wsDir, { mode: 0o700 });
    const { state } = openTestState({ stateDir: join(root, "db") });

    const runId = `run-f12-${randomUUID().slice(0, 8)}`;
    const assignmentId = randomUUID();
    const wsCmdId = randomUUID();
    const wsExecId = randomUUID();
    const acpCmdId = randomUUID();
    const acpExecId = randomUUID();
    const handle = `ws_${randomUUID().replaceAll("-", "")}`;
    const at = new Date().toISOString();
    const capDigest = "a".repeat(64);
    const polDigest = "b".repeat(64);
    const reqDigest = "c".repeat(64);
    const authDigest = "d".repeat(64);
    const physicalKey = workspaceIsolationKey(wsDir);

    state.setFence(runId, assignmentId, 1);
    state.insertWorkspace({
      id: handle,
      runId,
      projectSlug: "fixture",
      kind: "directory",
      path: wsDir,
      realPath: wsDir,
      repoPath: null,
      runDir: root,
      adoptedAt: at,
      releasedAt: null,
      contextMounts: null,
    });
    state.putReceipt(
      {
        commandId: wsCmdId,
        runId,
        assignmentId,
        epoch: 1,
        hostKey: state.hostKey,
        kind: "workspace.run",
        hostSessionId: null,
        requestVersion: 1,
        requestSchema: WORKSPACE_COMMAND_SCHEMA,
        requestDigest: reqDigest,
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: {
          operationId: WORKSPACE_RUN_OPERATION,
          workspaceTarget: { kind: "workspace", handle, generation: 1 },
        },
        receivedAt: at,
        completedAt: null,
      },
      { kind: "new_work" },
      {
        executionId: wsExecId,
        owner: {
          kind: "workspace_command",
          commandId: wsCmdId,
          runId,
          assignmentId,
          epoch: 1,
        },
        driver: "darwin_seatbelt",
        capabilityDigest: capDigest,
        policyDigest: polDigest,
        authorityDigest: authDigest,
        requestDigest: reqDigest,
        workspace: { handle, generation: 1 },
        physical: { key: physicalKey, generation: 1 },
        nextRetryAt: at,
      },
    );

    // Atomic recordWorkspaceWorkloadProcess + isolation registration: a failing
    // isolation proof must roll back $.workspaceProcess so both stay consistent.
    expect(() =>
      state.recordWorkspaceWorkloadProcess(wsCmdId, 4242, physicalKey, undefined, {
        executionId: wsExecId,
        capabilityDigest: "0".repeat(64), // deliberate mismatch
        policyDigest: polDigest,
        requestDigest: reqDigest,
        witness: { driver: "darwin_seatbelt", scopeKey: "999", monitorPid: 4242 },
      }),
    ).toThrow();
    expect(
      (state.getReceipt(wsCmdId)?.body as { workspaceProcess?: unknown })
        ?.workspaceProcess,
    ).toBeUndefined();
    expect(state.isolation.getCommand(wsCmdId)?.phase).toBe("pending");

    // F12: protected acp_session reservation targeting the held physical
    // workspace must be rejected symmetrically at isolation-store level.
    expect(() =>
      state.putReceipt(
        {
          commandId: acpCmdId,
          runId,
          assignmentId,
          epoch: 1,
          hostKey: state.hostKey,
          kind: "session.create",
          hostSessionId: null,
          requestVersion: 2,
          requestSchema: null,
          requestDigest: "e".repeat(64),
          eventId: null,
          phase: "accepted",
          httpStatus: 202,
          body: {},
          receivedAt: at,
          completedAt: null,
        },
        { kind: "producer", outputBindingCount: 0 },
        {
          executionId: acpExecId,
          owner: {
            kind: "acp_session",
            commandId: acpCmdId,
            runId,
            assignmentId,
            epoch: 1,
            slot: "default",
          },
          driver: "darwin_seatbelt",
          capabilityDigest: capDigest,
          policyDigest: polDigest,
          authorityDigest: authDigest,
          requestDigest: "e".repeat(64),
          workspace: { handle, generation: 1 },
          physical: { key: physicalKey, generation: 1 },
          nextRetryAt: at,
        },
      ),
    ).toThrow(/already holds this physical workspace/);
    expect(state.isolation.getCommand(acpCmdId)).toBeNull();

    // Ordinary POST /sessions targeting the held physical workspace must also be refused 409.
    const { app } = createProtectedApp({ state, runtimeRoot: root });
    const ordinaryRes = await app.inject({
      method: "POST",
      url: "/sessions",
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: envelope(
        "session.create",
        {
          hostKey: state.hostKey,
          runId,
          assignmentId,
          assignmentEpoch: 1,
        },
        {
          executionWorkspaceId: handle,
          stepId: "step-1",
          executor: { agent: "claude", model: "fixture" },
          runner: {
            version: 1,
            runnerId: "claude-default",
            adapter: "claude",
            capabilityAgent: "claude",
            model: "fixture",
            provider: { kind: "anthropic" },
            permissionPolicy: "default",
          },
        },
      ),
    });

    expect(ordinaryRes.statusCode).toBe(409);
    expect(ordinaryRes.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "workspace_in_use" },
    });
    expect(state.isolation.getCommand(wsCmdId)?.phase).toBe("pending");
  });

  it.each([
    "db_failure",
    "missing_material",
    "marker_collision",
    "expired_before_marker",
    "expired_after_marker",
  ] as const)("project-dependency-setup rolls back completion on %s", async (failure) => {
    const root = await makeTempDir("p2-setup-atomic-");
    const dbDir = join(root, "db");
    let expiredAt: Date | undefined;
    const { state, close } = openTestState({
      stateDir: dbDir,
      now: () => expiredAt ?? new Date(),
    });

    const projectId = "proj-atomic";
    const revision = "1";
    const sourceRevision = "2";
    const authorityDigest = "a".repeat(64);

    state.applyProjectBinding({
      kind: "install",
      projectId,
      repositoryId: projectId,
      sourceRevision,
      revision,
      digest: authorityDigest,
      locator: "https://git.example.invalid/team/proj.git",
      ref: "refs/heads/main",
    });

    const operationId = randomUUID();
    const packageId = "pkg-1";
    const memberId = "member-1";
    const memberRef = "setup-1";
    const runnerDigest = "b".repeat(64);
    const setupScript = "echo ok\n";
    const scriptDigest = sha256Hex(setupScript);
    const payloadBytes = Buffer.from(
      JSON.stringify([
        {
          path: "setup.sh",
          bytes: Buffer.from(setupScript).toString("base64"),
          executable: true,
        },
      ]),
    );
    const projection = {
      objectId: operationId,
      byteLength: payloadBytes.byteLength,
      sha256: sha256Hex(payloadBytes),
    };
    const physicalKey = setupResourceKey(projectId, memberRef);
    const baseFields = {
      operationId,
      hostId: "host-1",
      storeId: state.storeId,
      authorityDigest,
      deadline: new Date(Date.now() + 30_000).toISOString(),
      projectId,
      grantRevision: revision,
      sourceRevision,
      installGeneration: 1,
      trustRevision: 1,
      physicalKey,
      scriptDigest,
      packageId,
      memberId,
      memberRef,
      runnerDigest,
      projection,
    };
    const materialKey = setupMaterialKey(baseFields);
    const policy: EffectiveIsolationPolicy = {
      version: 1,
      workspace: "none",
      network: "none",
      destinationIds: [],
      serviceIds: [],
      toolIds: [],
      mcpIds: [],
      readOnlyRootIds: [],
      writableRootIds: [],
      hardLimits: [],
      limits: {
        timeoutMs: 30_000,
        memoryBytes: 1_073_741_824,
        cpuMillicores: 1_000,
        processes: 16,
      },
    };
    const capability = makeCapability(state, "setup-build", [
      {
        workloadClass: "project_setup",
        workspace: "none",
        network: "none",
        hardLimits: [],
      },
    ]);
    const intent = parseIsolationIntent({
      version: 1,
      owner: {
        kind: "project_setup",
        operationId,
        scope: { kind: "project", projectId },
      },
      target: {
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
        capabilityDigest: isolationCapabilityDigest(capability),
        workspace: null,
      },
      policy,
      policyDigest: isolationPolicyDigest(policy),
      authorityDigest,
      expiresAt: baseFields.deadline,
    });
    const claim = {
      ...baseFields,
      materialKey,
      requestDigest: setupOperationDigest({
        ...baseFields,
        materialKey,
        isolationIntent: intent,
      }),
    };

    await stageProjectInput(state.stateDirReal!, projection, payloadBytes);

    const completePath = join(
      state.stateDirReal!,
      "dependency-setups",
      physicalKey,
      materialKey,
      "complete",
    );

    if (failure === "db_failure") {
      const db = new DatabaseSync(join(dbDir, HOST_STATE_FILE));

      try {
        db.exec(`CREATE TRIGGER abort_setup_complete
        BEFORE UPDATE ON non_run_command_receipts
        WHEN NEW.purpose = 'dependency_setup' AND NEW.phase = 'completed'
        BEGIN SELECT RAISE(ABORT, 'injected complete abort'); END;`);
      } finally {
        db.close();
      }
    }

    let markerObserved = false;
    let launches = 0;
    const driver: ProtectedProjectSetupDriver = {
      readCurrentCapability: () => {
        if (existsSync(completePath)) {
          markerObserved = true;
          if (failure === "expired_after_marker")
            expiredAt = new Date(baseFields.deadline);
        }

        return capability;
      },
      async run({ directory, register, assertReleaseAuthority }) {
        launches++;
        register({
          driver: "darwin_seatbelt",
          scopeKey: "999",
          monitorPid: 888,
        });
        assertReleaseAuthority();
        if (failure === "missing_material")
          await rename(directory.realPath, directory.realPath + "-moved");
        if (failure === "marker_collision")
          await writeFile(completePath, "foreign marker", { flag: "wx" });
        if (failure === "expired_before_marker")
          expiredAt = new Date(baseFields.deadline);

        return {
          scopeKey: "999",
          exitCode: 0,
          retirementDigest: "e".repeat(64),
        };
      },
    };

    const outcome = applyProtectedProjectSetup(state, claim, intent, driver);

    if (failure === "db_failure") {
      await expect(outcome).rejects.toThrow(/injected complete abort/);
      expect(state.projectOperations.lookup(claim)?.phase).toBe("indeterminate");
      expect(state.isolation.hasOperationHold(operationId)).toBe(true);
    } else {
      const receipt = await outcome;

      expect(receipt).toMatchObject({
        phase: "rejected",
        error: { reason: "host_setup_unverified" },
        isolationRetirement: {
          reason: "scope_empty",
          evidenceDigest: "e".repeat(64),
        },
      });
      expect(state.isolation.hasOperationHold(operationId)).toBe(false);
      expect(state.isolation.hasWorkspaceHold(physicalKey)).toBe(false);
      const running = join(state.stateDirReal!, "dependency-setups", physicalKey, "running");

      expect(existsSync(running)).toBe(false);
      await expect(
        applyProtectedProjectSetup(state, claim, intent, driver),
      ).resolves.toEqual(receipt);
      close();
      const reopened = openTestState({ stateDir: dbDir }).state;

      await expect(
        applyProtectedProjectSetup(reopened, claim, intent, driver),
      ).resolves.toEqual(receipt);
    }
    expect(launches).toBe(1);
    expect(markerObserved).toBe(
      failure !== "expired_before_marker" && failure !== "missing_material",
    );
    if (failure === "marker_collision")
      expect(await readFile(completePath, "utf8")).toBe("foreign marker");
    else
      await expect(access(completePath)).rejects.toMatchObject({
        code: "ENOENT",
      });
  });

  it("wires protectedMcpProbe through registerWorkloadProjectBindings for POST /v1/projects/:id/mcp-probe", async () => {
    const root = await makeTempDir("p2-wire-mcp-probe-");
    const { state } = openTestState({ stateDir: join(root, "db") });

    const projectId = "proj-probe";
    const revision = "1";
    const sourceRevision = "2";
    const authorityDigest = "a".repeat(64);
    const runnerDigest = "b".repeat(64);

    state.applyProjectBinding({
      kind: "install",
      projectId,
      repositoryId: projectId,
      sourceRevision,
      revision,
      digest: authorityDigest,
      locator: "https://git.example.invalid/team/proj.git",
      ref: "refs/heads/main",
    });

    const capability = makeCapability(state, "probe-build", [
      {
        workloadClass: "mcp_probe",
        workspace: "none",
        network: "none",
        hardLimits: [],
      },
    ]);
    const policy: EffectiveIsolationPolicy = {
      version: 1,
      workspace: "none",
      network: "none",
      destinationIds: [],
      serviceIds: [],
      toolIds: [],
      mcpIds: [],
      readOnlyRootIds: [],
      writableRootIds: [],
      hardLimits: [],
      limits: {
        timeoutMs: 10_000,
        memoryBytes: 1_073_741_824,
        cpuMillicores: 1_000,
        processes: 16,
      },
    };
    const driver: ProtectedMcpProbeDriver = {
      readCurrentCapability: () => capability,
      async run({ register, assertReleaseAuthority }) {
        register({
          driver: "darwin_seatbelt",
          scopeKey: "777",
          monitorPid: 666,
        });
        assertReleaseAuthority();

        return {
          scopeKey: "777",
          ok: true,
          exitCode: 0,
          retirementDigest: "f".repeat(64),
        };
      },
    };

    const app = openTestApp();

    registerWorkloadProjectBindings(
      app,
      state,
      () => ({ adapter: "claude", provider: { kind: "anthropic" } }),
      root,
      undefined,
      driver,
    );

    const operationId = randomUUID();
    const deadline = new Date(Date.now() + 20_000).toISOString();
    const specBytes = Buffer.from(
      JSON.stringify({
        transport: "stdio",
        command: "/usr/bin/true",
        args: [],
      }),
    );
    const projection = {
      objectId: operationId,
      byteLength: specBytes.byteLength,
      sha256: sha256Hex(specBytes),
    };

    await stageProjectInput(state.stateDirReal!, projection, specBytes);

    const intent = parseIsolationIntent({
      version: 1,
      owner: {
        kind: "mcp_probe",
        operationId,
        scope: { kind: "project", projectId },
      },
      target: {
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
        capabilityDigest: isolationCapabilityDigest(capability),
        workspace: null,
      },
      policy,
      policyDigest: isolationPolicyDigest(policy),
      authorityDigest,
      expiresAt: deadline,
    });
    const unsigned = {
      operationId,
      hostId: "host-1",
      storeId: state.storeId,
      authorityDigest,
      deadline,
      projectId,
      sourceRevision,
      grantRevision: revision,
      runnerId: "runner-1",
      runnerRevision: runnerDigest,
      approvedProfile: runnerDigest,
      bindingId: "binding-1",
      serverId: "server-1",
      transport: "stdio" as const,
      projection,
    };
    const claim: ProjectMcpProbe = {
      ...unsigned,
      isolationIntent: intent,
      requestDigest: projectMcpProbeDigest({
        ...unsigned,
        isolationIntent: intent,
      }),
    };

    const res = await app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/mcp-probe`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: claim,
    });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({
      operationId,
      phase: "completed",
      isolationApplied: { owner: { kind: "mcp_probe", operationId } },
      isolationRetirement: { reason: "scope_empty" },
    });
    const statDir = await stat(state.stateDirReal!);

    expect(statDir.isDirectory()).toBe(true);
  });

  it("P1-08: concurrent identical replay of protected MCP probe joins live owner without holding or invalidating it", async () => {
    const root = await makeTempDir("p2-mcp-probe-race-");
    const dbDir = join(root, "db");
    const { state } = openTestState({ stateDir: dbDir });

    const projectId = "proj-mcp-race";
    const revision = "1";
    const sourceRevision = "1";
    const runnerDigest = "1".repeat(64);
    const authorityDigest = "2".repeat(64);

    state.applyProjectBinding({
      kind: "install",
      projectId,
      repositoryId: projectId,
      sourceRevision,
      revision,
      digest: authorityDigest,
      locator: "https://git.example.invalid/team/proj.git",
      ref: "refs/heads/main",
    });

    const policy: EffectiveIsolationPolicy = {
      version: 1,
      workspace: "none",
      network: "none",
      destinationIds: [],
      serviceIds: [],
      toolIds: [],
      mcpIds: [],
      readOnlyRootIds: [],
      writableRootIds: [],
      hardLimits: [],
      limits: {
        timeoutMs: 10_000,
        memoryBytes: 1_073_741_824,
        cpuMillicores: 1_000,
        processes: 16,
      },
    };
    const capability = makeCapability(state, "release-race", [
      {
        workloadClass: "mcp_probe",
        workspace: "none",
        network: "none",
        hardLimits: [],
      },
    ]);

    let runCalls = 0;
    let joinedCalls = 0;
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    let joinedResolve!: () => void;
    const joined = new Promise<void>((resolve) => {
      joinedResolve = resolve;
    });
    let releaseResolve!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });

    const driver: ProtectedMcpProbeDriver = {
      readCurrentCapability: () => capability,
      onJoinInFlight(joinedOperationId) {
        expect(joinedOperationId).toBe(operationId);
        joinedCalls += 1;
        joinedResolve();
      },
      async run({ register, assertReleaseAuthority }) {
        runCalls += 1;
        register({
          driver: "darwin_seatbelt",
          scopeKey: "778",
          monitorPid: 667,
        });
        assertReleaseAuthority();
        enteredResolve();
        await release;

        return {
          scopeKey: "778",
          ok: true,
          exitCode: 0,
          retirementDigest: "f".repeat(64),
        };
      },
    };

    const app = openTestApp();

    registerWorkloadProjectBindings(
      app,
      state,
      () => ({ adapter: "claude", provider: { kind: "anthropic" } }),
      root,
      undefined,
      driver,
    );

    const operationId = randomUUID();
    const deadline = new Date(Date.now() + 20_000).toISOString();
    const specBytes = Buffer.from(
      JSON.stringify({
        transport: "stdio",
        command: "/usr/bin/true",
        args: [],
      }),
    );
    const projection = {
      objectId: operationId,
      byteLength: specBytes.byteLength,
      sha256: sha256Hex(specBytes),
    };

    await stageProjectInput(state.stateDirReal!, projection, specBytes);

    const intent = parseIsolationIntent({
      version: 1,
      owner: {
        kind: "mcp_probe",
        operationId,
        scope: { kind: "project", projectId },
      },
      target: {
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
        capabilityDigest: isolationCapabilityDigest(capability),
        workspace: null,
      },
      policy,
      policyDigest: isolationPolicyDigest(policy),
      authorityDigest,
      expiresAt: deadline,
    });
    const unsigned = {
      operationId,
      hostId: "host-1",
      storeId: state.storeId,
      authorityDigest,
      deadline,
      projectId,
      sourceRevision,
      grantRevision: revision,
      runnerId: "runner-1",
      runnerRevision: runnerDigest,
      approvedProfile: runnerDigest,
      bindingId: "binding-1",
      serverId: "server-1",
      transport: "stdio" as const,
      projection,
    };
    const claim: ProjectMcpProbe = {
      ...unsigned,
      isolationIntent: intent,
      requestDigest: projectMcpProbeDigest({
        ...unsigned,
        isolationIntent: intent,
      }),
    };

    const req1 = app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/mcp-probe`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: claim,
    });

    await entered;
    const req2 = app.inject({
      method: "POST",
      url: `/v1/projects/${projectId}/mcp-probe`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: claim,
    });

    await joined;
    expect(joinedCalls).toBe(1);
    expect(state.isolation.getOperation(operationId)?.phase).toBe("registered");
    releaseResolve();

    const [res1, res2] = await Promise.all([req1, req2]);

    expect(runCalls).toBe(1);
    expect(res1.statusCode).toBe(202);
    expect(res2.statusCode).toBe(202);
    expect(res1.json()).toMatchObject({
      operationId,
      phase: "completed",
      isolationApplied: { owner: { kind: "mcp_probe", operationId } },
      isolationRetirement: { reason: "scope_empty" },
    });
    expect(res2.json()).toMatchObject({
      operationId,
      phase: "completed",
      isolationApplied: { owner: { kind: "mcp_probe", operationId } },
      isolationRetirement: { reason: "scope_empty" },
    });
    expect(state.isolation.getOperation(operationId)?.phase).toBe("retired");
  });

  it("R2-01: workspace.run revalidates cancellation, reverse cancel ordering, and duplicate submissions across async prior-epoch retirement", async () => {
    const { registerWorkspacePreparation } = await import(
      "../workspace-prepare-api"
    );
    const { RuntimeEventPublisher } = await import(
      "../runtime-event-publisher"
    );
    const { RuntimeObjectRegistry } = await import("../runtime-objects");
    const { WorkspaceRegistry } = await import("../workspace-registry");
    const { WORKSPACE_WORKLOAD_FILE } = await import(
      "../../../runtime/workspace-prepare"
    );

    const root = await makeTempDir("r2-01-ws-race-");
    const { state } = openTestState({ stateDir: join(root, "db") });

    const wsDir = join(root, "ws");

    await mkdir(wsDir, { mode: 0o700 });
    const wsRoot = await assertCanonicalDirectoryNoFollow(wsDir);
    const execLog = join(root, "executions.log");
    const startedMarker = join(root, "started.marker");
    const app = openTestApp();

    const events = new RuntimeEventPublisher(state, silentLogger);
    const objects = new RuntimeObjectRegistry(
      state,
      join(root, "objects"),
      () => new Date(),
      silentLogger,
    );

    const pendingBarriers: Array<{
      onEnter: () => void;
      wait: Promise<void>;
    }> = [];
    const queueBarrier = () => {
      let onEnter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((r) => {
        onEnter = r;
      });
      const wait = new Promise<void>((r) => {
        release = r;
      });

      pendingBarriers.push({ onEnter, wait });

      return { entered, release };
    };

    registerWorkspacePreparation({
      app,
      state,
      registry: new WorkspaceRegistry({
        state,
        roots: [root],
        runtimeRoot: root,
        logger: silentLogger,
      }),
      events,
      objects,
      runtimeRoot: root,
      sources: new Map(),
      requirePriorEpochRetirement: async () => {
        const next = pendingBarriers.shift();

        if (next) {
          next.onEnter();
          await next.wait;
        }
      },
      logger: silentLogger,
    });
    await app.ready();

    const runId = `run-${randomUUID().slice(0, 8)}`;
    const assignmentId = randomUUID();
    const handle = `ws_${randomUUID().replaceAll("-", "")}`;
    const owner = {
      kind: "assignment" as const,
      hostKey: state.hostKey,
      runId,
      assignmentId,
      assignmentEpoch: 1,
    };

    state.setFence(runId, assignmentId, 1);
    state.insertWorkspace({
      id: handle,
      runId,
      projectSlug: "fixture",
      kind: "directory",
      path: wsRoot.realPath,
      realPath: wsRoot.realPath,
      fileRoots: { workspace: wsRoot },
      repoPath: null,
      runDir: root,
      adoptedAt: new Date().toISOString(),
      releasedAt: null,
      contextMounts: null,
    });

    const declarationsJson = JSON.stringify([
      {
        id: "count-once",
        workload: "check",
        command: `printf 'ran\\n' >> "${execLog}"`,
        timeoutMs: 5_000,
      },
      {
        id: "wait-cancel",
        workload: "check",
        command: `printf 'started\\n' > "${startedMarker}"; sleep 15`,
        timeoutMs: 15_000,
      },
    ]);
    const declSha = createHash("sha256").update(declarationsJson).digest("hex");
    const declObjId = randomUUID();
    const inputDigest = "a".repeat(64);
    const manifestJson = JSON.stringify({
      version: 1,
      workspaceInputDigest: inputDigest,
      files: [
        {
          path: WORKSPACE_WORKLOAD_FILE,
          objectId: declObjId,
          sha256: declSha,
        },
      ],
    });
    const manifestSha = createHash("sha256").update(manifestJson).digest("hex");
    const manifestObjId = randomUUID();

    state.recordWorkspaceInput(handle, 1, inputDigest, "emptyDirectory");
    for (const [objectId, logicalName, content, sha256] of [
      [declObjId, "workload-declarations.json", declarationsJson, declSha],
      [manifestObjId, "workspace-inputs.json", manifestJson, manifestSha],
    ] as const) {
      await objects.reserve({
        runId,
        assignmentId,
        assignmentEpoch: 1,
        payload: {
          objectId,
          kind: "capability_profile",
          logicalName,
          mimeType: "application/json",
          sizeBytes: Buffer.byteLength(content),
          sha256,
          generation: 1,
          retentionClass: "run",
        },
      });
      await objects.upload({
        objectId,
        assignmentId,
        assignmentEpoch: 1,
        generation: 1,
        sizeBytes: Buffer.byteLength(content),
        sha256,
        chunks: (async function* () {
          yield Buffer.from(content, "utf8");
        })(),
      });
    }

    const matId = randomUUID();
    const matRes = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${handle}/materialization`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: {
        workspaceProtocol: 1,
        command: {
          id: matId,
          kind: "workspace.materialize",
          issuedAt: new Date().toISOString(),
        },
        owner,
        payload: {
          generation: 1,
          manifestDigest: manifestSha,
          objects: [
            { objectId: manifestObjId, sha256: manifestSha },
            { objectId: declObjId, sha256: declSha },
          ],
        },
      },
    });

    expect(matRes.statusCode).toBe(202);
    await waitFor(() => state.getReceipt(matId)?.phase === "completed");

    // Case 1: workspace.run delayed during prior-epoch retirement while workspace.cancel completes.
    const cancelledCommandId = randomUUID();
    const cancelId1 = randomUUID();
    const b1 = queueBarrier();
    const delayedRun = app.inject({
      method: "POST",
      url: `/v1/workspaces/${handle}/commands`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: {
        workspaceProtocol: 1,
        command: {
          id: cancelledCommandId,
          kind: "workspace.run",
          issuedAt: new Date().toISOString(),
        },
        owner,
        payload: {
          generation: 1,
          workload: "check",
          declarationId: "count-once",
          inputGeneration: 1,
          inputDigest: manifestSha,
        },
      },
    });

    await b1.entered;
    const cancelRes1 = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${handle}/commands/${cancelledCommandId}/cancel`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: {
        workspaceProtocol: 1,
        command: {
          id: cancelId1,
          kind: "workspace.cancel",
          issuedAt: new Date().toISOString(),
        },
        owner,
        payload: { generation: 1 },
      },
    });

    expect(cancelRes1.statusCode).toBe(202);
    await waitFor(() => state.getReceipt(cancelId1)?.phase === "completed");
    expect(state.getReceipt(cancelId1)?.body).toMatchObject({
      result: { targetCommandId: cancelledCommandId, quiescence: "proved" },
    });

    b1.release();
    const delayedRunRes = await delayedRun;

    expect(delayedRunRes.statusCode).toBe(409);
    expect(delayedRunRes.json()).toMatchObject({
      details: { reason: "workspace_workload_cancelled" },
    });
    expect(state.getReceipt(cancelledCommandId)).toBeNull();
    await expect(stat(execLog)).rejects.toMatchObject({ code: "ENOENT" });

    // Case 2: Reverse ordering — workspace.cancel delayed while workspace.run starts.
    const reverseTargetId = randomUUID();
    const cancelId2 = randomUUID();
    const b2 = queueBarrier();
    const delayedCancel = app.inject({
      method: "POST",
      url: `/v1/workspaces/${handle}/commands/${reverseTargetId}/cancel`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: {
        workspaceProtocol: 1,
        command: {
          id: cancelId2,
          kind: "workspace.cancel",
          issuedAt: new Date().toISOString(),
        },
        owner,
        payload: { generation: 1 },
      },
    });

    await b2.entered;
    const startedRunRes = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${handle}/commands`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: {
        workspaceProtocol: 1,
        command: {
          id: reverseTargetId,
          kind: "workspace.run",
          issuedAt: new Date().toISOString(),
        },
        owner,
        payload: {
          generation: 1,
          workload: "check",
          declarationId: "wait-cancel",
          inputGeneration: 1,
          inputDigest: manifestSha,
        },
      },
    });

    expect(startedRunRes.statusCode).toBe(202);
    await waitFor(() => existsSync(startedMarker));

    b2.release();
    const delayedCancelRes = await delayedCancel;

    expect(delayedCancelRes.statusCode).toBe(202);
    await waitFor(() => state.getReceipt(cancelId2)?.phase === "completed");
    expect(state.getReceipt(cancelId2)?.body).toMatchObject({
      result: { targetCommandId: reverseTargetId, quiescence: "proved" },
    });

    // Case 3: Concurrent identical workspace.run submissions execute exactly once.
    const dupCommandId = randomUUID();
    const b3a = queueBarrier();
    const b3b = queueBarrier();
    const dupPayload = {
      workspaceProtocol: 1,
      command: {
        id: dupCommandId,
        kind: "workspace.run",
        issuedAt: new Date().toISOString(),
      },
      owner,
      payload: {
        generation: 1,
        workload: "check",
        declarationId: "count-once",
        inputGeneration: 1,
        inputDigest: manifestSha,
      },
    };
    const dupReq1 = app.inject({
      method: "POST",
      url: `/v1/workspaces/${handle}/commands`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: dupPayload,
    });
    const dupReq2 = app.inject({
      method: "POST",
      url: `/v1/workspaces/${handle}/commands`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: dupPayload,
    });

    await Promise.all([b3a.entered, b3b.entered]);
    b3a.release();
    b3b.release();
    const [dupRes1, dupRes2] = await Promise.all([dupReq1, dupReq2]);

    expect(dupRes1.statusCode).toBe(202);
    expect(dupRes2.statusCode).toBe(202);
    const replayedCount = [dupRes1, dupRes2].filter(
      (res) => res.headers["x-maister-command-replayed"] === "true",
    ).length;

    expect(replayedCount).toBe(1);
    await waitFor(() => state.getReceipt(dupCommandId)?.phase === "completed");
    const { readFile } = await import("node:fs/promises");
    const lines = (await readFile(execLog, "utf8")).trim().split("\n");

    expect(lines).toEqual(["ran"]);
  });

  it("R2-06: OS reboot after same-OS restart recovers held workspace_command, acp_session with MCP facade companion, and workspace release without manual retirement", async () => {
    const root = await makeTempDir("r2-06-reboot-");
    const dbDir = join(root, "db");
    const ws1Dir = join(root, "ws1");
    const ws2Dir = join(root, "ws2");

    await mkdir(ws1Dir, { mode: 0o700 });
    await mkdir(ws2Dir, { mode: 0o700 });
    const ws1Root = await assertCanonicalDirectoryNoFollow(ws1Dir);
    const ws2Root = await assertCanonicalDirectoryNoFollow(ws2Dir);

    const { state: first, close: closeFirst } = openTestState({ stateDir: dbDir });
    const runWs = `run-ws-${randomUUID().slice(0, 8)}`;
    const assignWs = randomUUID();
    const wsHandle = `ws_${randomUUID().replaceAll("-", "")}`;
    const wsCmdId = randomUUID();
    const wsExecId = randomUUID();

    const runAcp = `run-acp-${randomUUID().slice(0, 8)}`;
    const assignAcp = randomUUID();
    const acpHandle = `ws_${randomUUID().replaceAll("-", "")}`;
    const acpCmdId = randomUUID();
    const acpExecId = randomUUID();
    const facadeExecId = randomUUID();
    const hostSessionId = randomUUID();
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 60_000).toISOString();

    first.setFence(runWs, assignWs, 1);
    first.insertWorkspace({
      id: wsHandle,
      runId: runWs,
      projectSlug: "fixture",
      kind: "directory",
      path: ws1Root.realPath,
      realPath: ws1Root.realPath,
      fileRoots: { workspace: ws1Root },
      repoPath: null,
      runDir: root,
      adoptedAt: nowIso,
      releasedAt: null,
      contextMounts: null,
    });
    const wsReqDigest = sha256Hex("ws-reboot-" + wsCmdId);
    const wsCapDigest = "1".repeat(64);
    const wsPolDigest = "2".repeat(64);
    const wsAuthDigest = "3".repeat(64);
    const wsKey = workspaceIsolationKey(ws1Root.realPath);

    first.putReceipt(
      {
        commandId: wsCmdId,
        runId: runWs,
        assignmentId: assignWs,
        epoch: 1,
        kind: "workspace.run",
        hostKey: first.hostKey,
        hostSessionId: null,
        requestVersion: 1,
        requestSchema: WORKSPACE_COMMAND_SCHEMA,
        requestDigest: wsReqDigest,
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: {
          sourceDigest: null,
          workspaceTarget: { kind: "workspace", handle: wsHandle, generation: 1 },
        },
        receivedAt: nowIso,
        completedAt: null,
      },
      { kind: "new_work" },
      {
        executionId: wsExecId,
        owner: {
          kind: "workspace_command",
          commandId: wsCmdId,
          runId: runWs,
          assignmentId: assignWs,
          epoch: 1,
        },
        driver: "darwin_seatbelt",
        capabilityDigest: wsCapDigest,
        policyDigest: wsPolDigest,
        requestDigest: wsReqDigest,
        authorityDigest: wsAuthDigest,
        workspace: {
          handle: wsHandle,
          generation: 1,
        },
        physical: {
          key: wsKey,
          generation: 1,
        },
        nextRetryAt: nowIso,
      },
    );

    first.setFence(runAcp, assignAcp, 1);
    first.insertWorkspace({
      id: acpHandle,
      runId: runAcp,
      projectSlug: "fixture",
      kind: "directory",
      path: ws2Root.realPath,
      realPath: ws2Root.realPath,
      fileRoots: { workspace: ws2Root },
      repoPath: null,
      runDir: root,
      adoptedAt: nowIso,
      releasedAt: null,
      contextMounts: null,
    });
    const acpReqDigest = sha256Hex("acp-reboot-" + acpCmdId);
    const acpKey = workspaceIsolationKey(ws2Root.realPath);

    first.putReceipt(
      {
        commandId: acpCmdId,
        runId: runAcp,
        assignmentId: assignAcp,
        epoch: 1,
        kind: "session.create",
        hostKey: first.hostKey,
        hostSessionId: null,
        requestVersion: 2,
        requestSchema: "maister.command.request.v2",
        requestDigest: acpReqDigest,
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: {},
        receivedAt: nowIso,
        completedAt: null,
      },
      { kind: "producer", outputBindingCount: 0 },
      {
        executionId: acpExecId,
        owner: {
          kind: "acp_session",
          commandId: acpCmdId,
          runId: runAcp,
          assignmentId: assignAcp,
          epoch: 1,
          slot: "default",
        },
        driver: "darwin_seatbelt",
        capabilityDigest: wsCapDigest,
        policyDigest: wsPolDigest,
        requestDigest: acpReqDigest,
        authorityDigest: wsAuthDigest,
        workspace: {
          handle: acpHandle,
          generation: 1,
        },
        physical: {
          key: acpKey,
          generation: 1,
        },
        nextRetryAt: nowIso,
      },
      {
        parentExecutionId: acpExecId,
        executionId: facadeExecId,
        authorityDigest: wsAuthDigest,
        hostSessionId,
        expiresAt: futureIso,
      },
    );
    first.registerSessionProcess({
      commandId: acpCmdId,
      runId: runAcp,
      assignmentId: assignAcp,
      epoch: 1,
      hostSessionId,
      processGroup: 8888,
      isolation: {
        executionId: acpExecId,
        capabilityDigest: wsCapDigest,
        policyDigest: wsPolDigest,
        requestDigest: acpReqDigest,
        witness: {
          driver: "darwin_seatbelt",
          scopeKey: "123456",
          monitorPid: 7777,
        },
      },
    });
    closeFirst();

    // Step 1: Same-OS supervisor restart places pending workspace.run into `held`.
    const { state: sameOsBoot, close: closeSameOsBoot } = openTestState({ stateDir: dbDir });

    sameOsBoot.recoverAcceptedPromptReceipts();
    expect(sameOsBoot.isolation.get(wsExecId)?.phase).toBe("held");
    expect(sameOsBoot.isolation.hasWorkspaceHold(wsKey)).toBe(true);
    expect(sameOsBoot.isolation.hasWorkspaceHold(acpKey)).toBe(true);
    closeSameOsBoot();

    // Step 2: Simulate authoritative OS reboot by backdating os_boot_identity in SQLite.
    // openHostState immediately re-creates isolation_scope_update_guard on boot.
    const priorOsBoot = randomUUID();
    const raw = new DatabaseSync(join(dbDir, HOST_STATE_FILE));

    try {
      const triggerSql = (
        raw
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'isolation_scope_update_guard'",
          )
          .get() as { sql: string }
      ).sql;

      raw.exec("PRAGMA foreign_keys = OFF;");
      raw.exec("DROP TRIGGER isolation_scope_update_guard;");
      raw
        .prepare("UPDATE isolation_process_scopes SET os_boot_identity = ?")
        .run(priorOsBoot);
      raw
        .prepare("UPDATE session_process_obligations SET os_boot_identity = ?")
        .run(priorOsBoot);
      raw.exec(triggerSql);
    } finally {
      raw.close();
    }

    // Step 3: Fresh supervisor boot after OS reboot recovers everything automatically.
    const { state: rebooted } = openTestState({ stateDir: dbDir });

    const { app } = createProtectedApp({ state: rebooted, runtimeRoot: root });

    await app.ready();

    // Held workspace_command retired & rejected; workspace can now be released.
    expect(rebooted.isolation.get(wsExecId)).toMatchObject({
      phase: "retired",
      retirement_kind: "os_boot_changed",
    });
    expect(rebooted.getReceipt(wsCmdId)?.phase).toBe("rejected");
    expect(rebooted.isolation.hasWorkspaceHold(wsKey)).toBe(false);
    expect(rebooted.releaseWorkspace(wsHandle, new Date().toISOString())).toBe(
      true,
    );

    // Companion MCP facade AND parent ACP scope retired; session obligation released; receipt rejected.
    expect(rebooted.isolationMcpFacades.get(acpExecId)).toMatchObject({
      phase: "retired",
      retirement_kind: "os_boot_changed",
    });
    expect(rebooted.isolation.get(acpExecId)).toMatchObject({
      phase: "retired",
      retirement_kind: "os_boot_changed",
    });
    expect(rebooted.sessionProcessesForRun(runAcp)[0]?.phase).toBe("released");
    expect(rebooted.getReceipt(acpCmdId)?.phase).toBe("rejected");
    expect(rebooted.isolation.hasWorkspaceHold(acpKey)).toBe(false);
    expect(rebooted.releaseWorkspace(acpHandle, new Date().toISOString())).toBe(
      true,
    );
  });

  it("R2-13: receipt prevalidation rejects mutated higher-epoch replay of an accepted receipt before advancing run_fences or evicting live sessions", async () => {
    const root = await makeTempDir("r2-13-accepted-preval-");
    const { state } = openTestState({ stateDir: join(root, "db") });

    const wsDir = join(root, "ws");

    await mkdir(wsDir, { mode: 0o700 });
    const { app, registry } = createProtectedApp({ state, runtimeRoot: root });
    const runId = `run-r2-13-${randomUUID().slice(0, 8)}`;
    const assign1 = randomUUID();
    const assign2 = randomUUID();
    const live = seedProtectedLiveSession({
      state,
      registry,
      workspaceDir: wsDir,
      runId,
      assignmentId: assign1,
      epoch: 1,
    });

    // Record an accepted command at epoch 1 (e.g. in-flight session.cancel).
    const acceptedCmdId = randomUUID();
    const originalCancel = envelope(
      "session.cancel",
      {
        hostKey: state.hostKey,
        runId,
        assignmentId: assign1,
        assignmentEpoch: 1,
      },
      {},
      acceptedCmdId,
    );
    const { commandRequestDigest } = await import("../command-receipts");

    state.putReceipt(
      {
        commandId: acceptedCmdId,
        runId,
        assignmentId: assign1,
        epoch: 1,
        kind: "session.cancel",
        hostKey: state.hostKey,
        hostSessionId: live.hostSessionId,
        requestVersion: 1,
        requestSchema: "maister.command.request.v1",
        requestDigest: commandRequestDigest(originalCancel, live.hostSessionId),
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: {},
        receivedAt: new Date().toISOString(),
        completedAt: null,
      },
      { kind: "teardown" },
    );

    // Send a mutated higher-epoch request reusing the SAME command.id.
    const mutatedHigherEpoch = envelope(
      "session.cancel",
      {
        hostKey: state.hostKey,
        runId,
        assignmentId: assign2,
        assignmentEpoch: 2,
      },
      {},
      acceptedCmdId,
    );
    const res = await app.inject({
      method: "POST",
      url: `/sessions/${live.hostSessionId}/cancel`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: mutatedHigherEpoch,
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      details: { reason: "command_invariant_conflict" },
    });
    // run_fences MUST remain at epoch 1 and live epoch-1 session MUST NOT be evicted!
    expect(state.getFence(runId)).toMatchObject({
      assignmentId: assign1,
      epoch: 1,
    });
    expect(registry.get(live.hostSessionId)).toBeDefined();
  });

  it("R3-01: pre-spawn aborted workspace workload returns proven cancelled without throwing AbortError", async () => {
    const { executeWorkspaceWorkloadProcess } = await import(
      "../workspace-workload-process"
    );
    const root = await makeTempDir("r3-01-prespawn-abort-");
    const controller = new AbortController();
    let registered = false;

    controller.abort();
    const result = await executeWorkspaceWorkloadProcess({
      cwd: root,
      launch: { binary: "/bin/sh", arguments: ["-c", "echo never"] },
      timeoutMs: 5_000,
      signal: controller.signal,
      register: () => {
        registered = true;
      },
      answerFiles: {},
    });

    expect(registered).toBe(false);
    expect(result).toMatchObject({
      processOutcome: "cancelled",
      retired: true,
      exitCode: null,
      signal: null,
      truncated: false,
    });
    expect(result.stdout.length).toBe(0);
    expect(result.stderr.length).toBe(0);
  });

  it.skipIf(process.platform === "win32")(
    "R3-01b: aborting a workspace workload with a sleeping grandchild settles cancelled with retired group promptly",
    async () => {
    const { executeWorkspaceWorkloadProcess } = await import(
      "../workspace-workload-process"
    );
    const { stat } = await import("node:fs/promises");
    const root = await makeTempDir("r3-01b-cancel-grandchild-");
    const readyFile = join(root, ".ready");
    const controller = new AbortController();
    let registeredGroup: number | undefined;

    const execution = executeWorkspaceWorkloadProcess({
      cwd: root,
      launch: {
        binary: "/bin/sh",
        arguments: ["-c", "printf 'partial'; : > .ready; sleep 15"],
      },
      timeoutMs: 20_000,
      signal: controller.signal,
      register: (group) => {
        registeredGroup = group;
      },
      answerFiles: {},
    });

    await vi.waitFor(
      async () => {
        expect((await stat(readyFile)).isFile()).toBe(true);
      },
      { timeout: 10_000 },
    );
    const cancelStartedAt = performance.now();

    controller.abort();
    const result = await execution;
    const cancelDurationMs = performance.now() - cancelStartedAt;

    expect(registeredGroup).toEqual(expect.any(Number));
    expect(result).toMatchObject({
      processOutcome: "cancelled",
      retired: true,
      exitCode: null,
      truncated: false,
    });
    expect(result.stdout.toString("utf8")).toBe("partial");
    expect(cancelDurationMs).toBeLessThan(5_000);
  });

  it("R3-04: cross-schema commandId reuse and cross-epoch cancelled workloadId reuse fail 409 before advancing run_fences or evicting live sessions", async () => {
    const root = await makeTempDir("r3-04-cross-schema-fence-");
    const { state } = openTestState({ stateDir: join(root, "db") });

    const wsDir = join(root, "ws");

    await mkdir(wsDir, { mode: 0o700 });
    const { app, registry } = createProtectedApp({ state, runtimeRoot: root });
    const runId = `run-r3-04-${randomUUID().slice(0, 8)}`;
    const assign1 = randomUUID();
    const assign2 = randomUUID();
    const live = seedProtectedLiveSession({
      state,
      registry,
      workspaceDir: wsDir,
      runId,
      assignmentId: assign1,
      epoch: 1,
    });

    // (a) Seed an existing WORKSPACE_COMMAND_SCHEMA receipt under epoch 1.
    const workspaceCmdId = randomUUID();

    state.putReceipt(
      {
        commandId: workspaceCmdId,
        runId,
        assignmentId: assign1,
        epoch: 1,
        kind: "workspace.run",
        hostKey: state.hostKey,
        hostSessionId: null,
        requestVersion: 1,
        requestSchema: WORKSPACE_COMMAND_SCHEMA,
        requestDigest: sha256Hex("ws-cmd-r3-04"),
        eventId: null,
        phase: "completed",
        httpStatus: 202,
        body: { workspacePhase: "completed" },
        receivedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      },
      { kind: "teardown" },
    );

    // Higher-epoch session.cancel reusing the workspace commandId must fail 409
    // BEFORE advancing run_fences or evicting the epoch-1 live session.
    const crossSchemaRes = await app.inject({
      method: "POST",
      url: `/sessions/${live.hostSessionId}/cancel`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: envelope(
        "session.cancel",
        {
          hostKey: state.hostKey,
          runId,
          assignmentId: assign2,
          assignmentEpoch: 2,
        },
        {},
        workspaceCmdId,
      ),
    });

    expect(crossSchemaRes.statusCode).toBe(409);
    expect(state.getFence(runId)).toMatchObject({
      assignmentId: assign1,
      epoch: 1,
    });
    expect(registry.get(live.hostSessionId)).toBeDefined();

    // (b) Record a cancel fence for a missing epoch-1 workspace.run commandId.
    const cancelledTargetId = randomUUID();
    const cancelCmdId = randomUUID();
    const handle = live.workspaceId;

    state.recordWorkspaceInput(handle, 1, "a".repeat(64), "ownWorktree");
    state.recordWorkspaceMaterialization(handle, 1, "b".repeat(64));
    state.putReceipt(
      {
        commandId: cancelCmdId,
        runId,
        assignmentId: assign1,
        epoch: 1,
        kind: "workspace.cancel",
        hostKey: state.hostKey,
        hostSessionId: null,
        requestVersion: 1,
        requestSchema: WORKSPACE_COMMAND_SCHEMA,
        requestDigest: sha256Hex("ws-cancel-r3-04"),
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: {
          workspaceTarget: {
            kind: "cancelWorkload",
            handle,
            generation: 1,
            commandId: cancelledTargetId,
          },
        },
        receivedAt: new Date().toISOString(),
        completedAt: null,
      },
      { kind: "teardown" },
    );
    expect(state.hasWorkspaceCancelFence(cancelledTargetId)).toBe(true);

    // Higher-epoch workspace.run reusing cancelledTargetId must fail 409
    // BEFORE advancing run_fences or evicting the epoch-1 live session.
    const reuseCancelledRes = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${handle}/commands`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: {
        workspaceProtocol: 1,
        command: {
          id: cancelledTargetId,
          kind: "workspace.run",
          issuedAt: new Date().toISOString(),
        },
        owner: {
          kind: "assignment",
          hostKey: state.hostKey,
          runId,
          assignmentId: assign2,
          assignmentEpoch: 2,
        },
        payload: {
          generation: 1,
          inputGeneration: 1,
          inputDigest: "b".repeat(64),
          workload: "cli",
          declarationId: "check",
        },
      },
    });

    expect(reuseCancelledRes.statusCode).toBe(409);
    expect(reuseCancelledRes.json()).toMatchObject({
      details: { reason: "workspace_workload_cancelled" },
    });
    expect(state.getFence(runId)).toMatchObject({
      assignmentId: assign1,
      epoch: 1,
    });
    expect(registry.get(live.hostSessionId)).toBeDefined();
  });

  it("R3-05: same-boot restart holds unregistered pending acp_session scopes and blocks reconcileRunSessionProcesses & quiescence; reboot rejects interrupted project_setup receipts", async () => {
    const root = await makeTempDir("r3-05-unreg-and-setup-");
    const dbDir = join(root, "db");
    const wsDir = join(root, "ws");

    await mkdir(wsDir, { mode: 0o700 });
    const { state: first, close: closeFirst } = openTestState({ stateDir: dbDir });
    const runId = `run-r3-05-${randomUUID().slice(0, 8)}`;
    const assignId = randomUUID();
    const cmdId = randomUUID();
    const execId = randomUUID();
    const wsHandle = `ws_${randomUUID().replaceAll("-", "")}`;
    const nowIso = new Date().toISOString();
    const wsRoot = await assertCanonicalDirectoryNoFollow(wsDir);
    const wsKey = workspaceIsolationKey(wsRoot.realPath);

    first.setFence(runId, assignId, 1);
    first.insertWorkspace({
      id: wsHandle,
      runId,
      projectSlug: "fixture",
      kind: "directory",
      path: wsRoot.realPath,
      realPath: wsRoot.realPath,
      fileRoots: { workspace: wsRoot },
      repoPath: null,
      runDir: root,
      adoptedAt: nowIso,
      releasedAt: null,
      contextMounts: null,
    });
    const reqDigest = sha256Hex(`r3-05-acp-${cmdId}`);

    first.putReceipt(
      {
        commandId: cmdId,
        runId,
        assignmentId: assignId,
        epoch: 1,
        kind: "session.create",
        hostKey: first.hostKey,
        hostSessionId: null,
        requestVersion: 2,
        requestSchema: "maister.command.request.v2",
        requestDigest: reqDigest,
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: {},
        receivedAt: nowIso,
        completedAt: null,
      },
      { kind: "producer", outputBindingCount: 0 },
      {
        executionId: execId,
        owner: {
          kind: "acp_session",
          commandId: cmdId,
          slot: "default",
          runId,
          assignmentId: assignId,
          epoch: 1,
        },
        driver: "darwin_seatbelt",
        capabilityDigest: "1".repeat(64),
        policyDigest: "2".repeat(64),
        requestDigest: reqDigest,
        authorityDigest: "3".repeat(64),
        workspace: { handle: wsHandle, generation: 1 },
        physical: { key: wsKey, generation: 1 },
        nextRetryAt: nowIso,
      },
    );

    // R4-01: seed BOTH an ordinary dependency_setup (no isolation scope) AND a
    // protected dependency_setup (with a pending project_setup isolation scope).
    const setupOpId = randomUUID();
    const protectedSetupOpId = randomUUID();
    const protectedSetupExecId = randomUUID();
    const setupAuthDigest = sha256Hex("r3-05-setup-auth");
    const setupProjectId = "proj-r3-05";
    const setupHostId = "host-r3-05";
    const setupRunnerDigest = sha256Hex("r3-05-runner");
    const setupScriptDigest = sha256Hex("echo ok\n");
    const setupPackageId = "pkg-r3-05";
    const setupMemberId = "member-r3-05";
    const setupMemberRef = "member-ref-r3-05";
    const protectedMemberRef = "member-ref-r3-05-protected";
    const setupPhysicalKey = setupResourceKey(setupProjectId, setupMemberRef);
    const protectedPhysicalKey = setupResourceKey(
      setupProjectId,
      protectedMemberRef,
    );
    const setupBaseFields = {
      operationId: setupOpId,
      hostId: setupHostId,
      storeId: first.storeId,
      authorityDigest: setupAuthDigest,
      deadline: new Date(Date.now() + 60_000).toISOString(),
      projectId: setupProjectId,
      grantRevision: "1",
      sourceRevision: "1",
      installGeneration: 1,
      trustRevision: 1,
      physicalKey: setupPhysicalKey,
      scriptDigest: setupScriptDigest,
      packageId: setupPackageId,
      memberId: setupMemberId,
      memberRef: setupMemberRef,
      runnerDigest: setupRunnerDigest,
      projection: {
        objectId: setupOpId,
        byteLength: 16,
        sha256: sha256Hex("r3-05-proj"),
      },
    };
    const materialKey = setupMaterialKey(setupBaseFields);
    const setupClaim = {
      ...setupBaseFields,
      materialKey,
      requestDigest: setupOperationDigest({
        ...setupBaseFields,
        materialKey,
      }),
    };
    const protectedBaseFields = {
      ...setupBaseFields,
      operationId: protectedSetupOpId,
      physicalKey: protectedPhysicalKey,
      memberRef: protectedMemberRef,
      projection: {
        objectId: protectedSetupOpId,
        byteLength: 16,
        sha256: sha256Hex("r3-05-proj-protected"),
      },
    };
    const protectedPolicy = {
      version: 1 as const,
      workspace: "none" as const,
      network: "none" as const,
      destinationIds: [],
      serviceIds: [],
      toolIds: [],
      mcpIds: [],
      readOnlyRootIds: [],
      writableRootIds: [],
      hardLimits: [],
      limits: {
        timeoutMs: 60_000,
        memoryBytes: 1_073_741_824,
        cpuMillicores: 1_000,
        processes: 16,
      },
    };
    const protectedCapability = makeCapability(first, "r3-05-setup-build", [
      {
        workloadClass: "project_setup",
        workspace: "none",
        network: "none",
        hardLimits: [],
      },
    ]);
    const protectedCapDigest = isolationCapabilityDigest(protectedCapability);
    const protectedPolDigest = isolationPolicyDigest(protectedPolicy);
    const protectedIntent = parseIsolationIntent({
      version: 1,
      owner: {
        kind: "project_setup",
        operationId: protectedSetupOpId,
        scope: { kind: "project", projectId: setupProjectId },
      },
      target: {
        hostKey: first.hostKey,
        storeId: first.storeId,
        bootId: first.bootId,
        capabilityDigest: protectedCapDigest,
        workspace: null,
      },
      policy: protectedPolicy,
      policyDigest: protectedPolDigest,
      authorityDigest: setupAuthDigest,
      expiresAt: protectedBaseFields.deadline,
    });
    const protectedMaterialKey = setupMaterialKey(protectedBaseFields);
    const protectedSetupClaim = {
      ...protectedBaseFields,
      materialKey: protectedMaterialKey,
      isolationIntent: protectedIntent,
      requestDigest: setupOperationDigest({
        ...protectedBaseFields,
        materialKey: protectedMaterialKey,
        isolationIntent: protectedIntent,
      }),
    };

    first.applyProjectBinding({
      kind: "install",
      projectId: setupProjectId,
      repositoryId: setupProjectId,
      sourceRevision: "1",
      revision: "1",
      digest: setupAuthDigest,
      locator: "https://example.invalid/repo.git",
      ref: "refs/heads/main",
    });
    first.projectOperations.acceptSetup(setupClaim);
    first.projectOperations.acceptSetup(protectedSetupClaim, {
      executionId: protectedSetupExecId,
      owner: { kind: "project_setup", operationId: protectedSetupOpId },
      driver: "darwin_seatbelt",
      capabilityDigest: protectedCapDigest,
      policyDigest: protectedPolDigest,
      requestDigest: protectedSetupClaim.requestDigest,
      authorityDigest: setupAuthDigest,
      physical: { key: protectedPhysicalKey, generation: 1 },
      nextRetryAt: nowIso,
    });
    closeFirst();

    // Same-OS-boot supervisor restart:
    // - unregistered pending acp_session & project_setup scopes move to held
    // - ordinary dependency_setup stays accepted (never auto-rejected on restart)
    // - protected dependency_setup with held scope stays accepted until retired
    const { state: second, close: closeSecond } = openTestState({ stateDir: dbDir });

    const registry = new SessionRegistry(silentLogger);
    const { CommandReceipts } = await import("../command-receipts");
    const { reconcileRunSessionProcesses } = await import(
      "../session-process-ownership"
    );

    new CommandReceipts(second, pino({ level: "silent" })).recoverAcceptedPrompts();
    expect(second.isolation.get(execId)).toMatchObject({
      phase: "held",
      hold_reason: "scope_unverified",
    });
    expect(second.isolation.get(protectedSetupExecId)).toMatchObject({
      phase: "held",
      hold_reason: "scope_unverified",
    });
    expect(second.hasUnretiredIsolationScopes()).toBe(true);
    await expect(
      reconcileRunSessionProcesses(second, registry, runId),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "session_process_owner_unconfirmed" },
    });

    // Neither ordinary nor held protected setup is rejected on same-boot restart.
    expect(second.projectOperations.rejectInterruptedProjectSetups()).toEqual(
      [],
    );
    expect(second.projectOperations.lookup(setupClaim)).toMatchObject({
      phase: "accepted",
    });
    expect(second.projectOperations.lookup(protectedSetupClaim)).toMatchObject({
      phase: "accepted",
    });

    // After OS reboot retires the protected project_setup scope via os_boot_changed,
    // rejectInterruptedProjectSetups rejects ONLY the retired protected setup,
    // while the ordinary dependency_setup remains untouched.
    closeSecond();
    const priorOsBoot = randomUUID();
    const raw = new DatabaseSync(join(dbDir, HOST_STATE_FILE));

    try {
      const triggerSql = (
        raw
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'isolation_scope_update_guard'",
          )
          .get() as { sql: string }
      ).sql;

      raw.exec("PRAGMA foreign_keys = OFF;");
      raw.exec("DROP TRIGGER isolation_scope_update_guard;");
      raw
        .prepare("UPDATE isolation_process_scopes SET os_boot_identity = ?")
        .run(priorOsBoot);
      raw.exec(triggerSql);
    } finally {
      raw.close();
    }

    const { state: rebooted, close: closeRebooted } = openTestState({ stateDir: dbDir });

    expect(rebooted.retireIsolationScopesFromPriorOsBoot()).toBeGreaterThanOrEqual(1);
    const rejectedAfterReboot =
      rebooted.projectOperations.rejectInterruptedProjectSetups();

    expect(rejectedAfterReboot).toEqual([protectedSetupOpId]);
    expect(rebooted.projectOperations.lookup(protectedSetupClaim)).toMatchObject({
      phase: "rejected",
      error: { reason: "source_unavailable" },
      isolationRetirement: { reason: "boot_changed" },
    });
    expect(rebooted.projectOperations.lookup(setupClaim)).toMatchObject({
      phase: "accepted",
    });

    // R4-01: a protected dependency_setup that already created its running owner marker
    // (or moved to indeterminate) MUST NOT be auto-rejected across OS reboot or release the writer lock.
    const startedProtectedOpId = randomUUID();
    const startedProtectedExecId = randomUUID();
    const startedMemberRef = "member-ref-r4-01-started";
    const startedPhysicalKey = setupResourceKey(
      setupProjectId,
      startedMemberRef,
    );
    const startedBaseFields = {
      ...protectedBaseFields,
      operationId: startedProtectedOpId,
      physicalKey: startedPhysicalKey,
      memberRef: startedMemberRef,
      projection: {
        objectId: startedProtectedOpId,
        byteLength: 16,
        sha256: sha256Hex("r4-01-started-projection"),
      },
      deadline: new Date(Date.now() + 60_000).toISOString(),
    };
    const startedIntent = parseIsolationIntent({
      version: 1,
      owner: {
        kind: "project_setup",
        operationId: startedProtectedOpId,
        scope: { kind: "project", projectId: setupProjectId },
      },
      target: {
        hostKey: rebooted.hostKey,
        storeId: rebooted.storeId,
        bootId: rebooted.bootId,
        capabilityDigest: protectedCapDigest,
        workspace: null,
      },
      policy: protectedPolicy,
      policyDigest: protectedPolDigest,
      authorityDigest: setupAuthDigest,
      expiresAt: startedBaseFields.deadline,
    });
    const startedMaterialKey = setupMaterialKey(startedBaseFields);
    const startedClaim = {
      ...startedBaseFields,
      materialKey: startedMaterialKey,
      isolationIntent: startedIntent,
      requestDigest: setupOperationDigest({
        ...startedBaseFields,
        materialKey: startedMaterialKey,
        isolationIntent: startedIntent,
      }),
    };

    rebooted.projectOperations.acceptSetup(startedClaim, {
      executionId: startedProtectedExecId,
      owner: { kind: "project_setup", operationId: startedProtectedOpId },
      driver: "darwin_seatbelt",
      capabilityDigest: protectedCapDigest,
      policyDigest: protectedPolDigest,
      requestDigest: startedClaim.requestDigest,
      authorityDigest: setupAuthDigest,
      physical: { key: startedPhysicalKey, generation: 1 },
      nextRetryAt: nowIso,
    });
    const runningDir = join(
      rebooted.stateDirReal!,
      "dependency-setups",
      startedPhysicalKey,
    );

    await mkdir(runningDir, { recursive: true, mode: 0o700 });
    await writeFile(join(runningDir, "running"), JSON.stringify(startedClaim), {
      mode: 0o600,
    });
    closeRebooted();
    const raw2 = new DatabaseSync(join(dbDir, HOST_STATE_FILE));

    try {
      const triggerSql = (
        raw2
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'isolation_scope_update_guard'",
          )
          .get() as { sql: string }
      ).sql;

      raw2.exec("PRAGMA foreign_keys = OFF;");
      raw2.exec("DROP TRIGGER isolation_scope_update_guard;");
      raw2
        .prepare("UPDATE isolation_process_scopes SET os_boot_identity = ?")
        .run(randomUUID());
      raw2.exec(triggerSql);
    } finally {
      raw2.close();
    }
    const { state: rebootedAgain } = openTestState({ stateDir: dbDir });

    expect(
      rebootedAgain.retireIsolationScopesFromPriorOsBoot(),
    ).toBeGreaterThanOrEqual(1);
    expect(
      rebootedAgain.projectOperations.rejectInterruptedProjectSetups(),
    ).toEqual([]);
    expect(rebootedAgain.projectOperations.lookup(startedClaim)).toMatchObject({
      phase: "accepted",
    });
  });

  it("R3-07: pre-launch 409 FENCED protected session.create writes durable no_start refusal receipt without advancing run_fences", async () => {
    const root = await makeTempDir("r3-07-prelaunch-fenced-");
    const { state } = openTestState({ stateDir: join(root, "db") });

    const wsDir = join(root, "ws");

    await mkdir(wsDir, { mode: 0o700 });
    const { app, registry } = createProtectedApp({
      state,
      runtimeRoot: root,
      offlineIsolation: {
        launch: async () => {
          throw new Error("should not launch fenced create");
        },
      } as unknown as OfflineIsolationDriver,
    });
    const runId = `run-r3-07-${randomUUID().slice(0, 8)}`;
    const assign1 = randomUUID();
    const assign2 = randomUUID();
    const live = seedProtectedLiveSession({
      state,
      registry,
      workspaceDir: wsDir,
      runId,
      assignmentId: assign2,
      epoch: 2,
    });

    // Send a stale epoch-1 protected session.create against the epoch-2 run.
    const staleCmdId = randomUUID();
    const policy: EffectiveIsolationPolicy = {
      version: 1,
      workspace: "worktree",
      network: "none",
      destinationIds: [],
      serviceIds: [],
      toolIds: [],
      mcpIds: [],
      readOnlyRootIds: [],
      writableRootIds: [],
      hardLimits: [],
      limits: {
        timeoutMs: 60_000,
        memoryBytes: 512 * 1024 * 1024,
        processes: 64,
        cpuMillicores: 1000,
      },
    };
    const intent = parseIsolationIntent({
      version: 1,
      owner: {
        kind: "acp_session",
        commandId: staleCmdId,
        runId,
        assignmentId: assign1,
        assignmentEpoch: 1,
        slot: "default",
      },
      target: {
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
        capabilityDigest: "1".repeat(64),
        workspace: { id: live.workspaceId, generation: 1 },
      },
      policy,
      policyDigest: isolationPolicyDigest(policy),
      authorityDigest: "3".repeat(64),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const res = await app.inject({
      method: "POST",
      url: "/sessions",
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: envelope(
        "session.create",
        {
          hostKey: state.hostKey,
          runId,
          assignmentId: assign1,
          assignmentEpoch: 1,
        },
        {
          stepId: "agent",
          executionWorkspaceId: live.workspaceId,
          executor: { agent: "codex", model: "fixture" },
          isolationIntent: intent,
        },
        staleCmdId,
      ),
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      code: "FENCED",
      details: { reason: "assignment_fenced" },
    });
    // run_fences stays at epoch 2.
    expect(state.getFence(runId)).toMatchObject({
      assignmentId: assign2,
      epoch: 2,
    });
    // GET /commands/:id returns the durable v2 rejected receipt with no_start proof
    // and does NOT leak internal _preLaunchNoStartRetirement in terminal.error.
    const receiptRes = await app.inject({
      method: "GET",
      url: `/commands/${staleCmdId}`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
    });

    expect(receiptRes.statusCode).toBe(200);
    const body = receiptRes.json();

    expect(body).toMatchObject({
      receiptVersion: 2,
      phase: "rejected",
      terminal: {
        status: "fenced",
        error: { code: "FENCED", details: { reason: "assignment_fenced" } },
      },
      isolationRetirement: {
        version: 1,
        reason: "no_start",
        owner: intent.owner,
        target: intent.target,
        policyDigest: intent.policyDigest,
      },
    });
    expect(body.terminal.error).not.toHaveProperty("_preLaunchNoStartRetirement");

    // R4-10(a): Acknowledge terminal event, retire the pre-launch rejection receipt,
    // and verify GET /commands/:id STILL succeeds (no HTTP 500) and retains both
    // `code: "FENCED"` and `isolationRetirement.reason === "no_start"` for retry idempotency.
    state.ackRuntimeEvents(body.terminal.streamId, body.terminal.sequence);
    const retireRes = await app.inject({
      method: "POST",
      url: `/commands/${staleCmdId}/retirement`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: {
        expectedPhase: "rejected",
        expectedRequestSha256: body.requestSha256,
        assignmentEpoch: 1,
      },
    });

    expect(retireRes.statusCode).toBe(200);
    expect(retireRes.json()).toMatchObject({
      commandId: staleCmdId,
      phase: "rejected",
      compacted: true,
    });
    const afterRetire = await app.inject({
      method: "GET",
      url: `/commands/${staleCmdId}`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
    });

    expect(afterRetire.statusCode).toBe(200);
    expect(afterRetire.json()).toMatchObject({
      receiptVersion: 2,
      phase: "rejected",
      terminal: {
        status: "fenced",
        error: { code: "FENCED" },
      },
      isolationRetirement: {
        version: 1,
        reason: "no_start",
        owner: intent.owner,
        target: intent.target,
        policyDigest: intent.policyDigest,
      },
    });
  });

  it("R4-09: enforces reciprocal SQLite mutual exclusion between ordinary and isolated workspace owners in both orderings", async () => {
    const root = await makeTempDir("r4-09-reciprocal-exclusion-");
    const { state } = openTestState({ stateDir: join(root, "db") });

    const wsDir = join(root, "ws");

    await mkdir(wsDir, { mode: 0o700 });
    const wsRoot = await assertCanonicalDirectoryNoFollow(wsDir);
    const physicalKey = workspaceIsolationKey(wsRoot.realPath);
    const nowIso = new Date().toISOString();

    // Order A: ordinary workspace.run accepted first, then isolated scope reserves the workspace
    // BEFORE ordinary calls recordWorkspaceWorkloadProcess -> ordinary registration MUST fail.
    const runA = `run-r4-09-a-${randomUUID().slice(0, 8)}`;
    const assignA = randomUUID();
    const wsA = `ws-${randomUUID().slice(0, 8)}`;

    state.setFence(runA, assignA, 1);
    state.insertWorkspace({
      id: wsA,
      runId: runA,
      projectSlug: "fixture",
      kind: "directory",
      path: wsRoot.realPath,
      realPath: wsRoot.realPath,
      fileRoots: { workspace: wsRoot },
      repoPath: null,
      runDir: root,
      adoptedAt: nowIso,
      releasedAt: null,
      contextMounts: null,
    });

    const ordCmdId = randomUUID();

    state.putReceipt(
      {
        commandId: ordCmdId,
        runId: runA,
        assignmentId: assignA,
        epoch: 1,
        kind: "workspace.run",
        hostKey: state.hostKey,
        hostSessionId: null,
        requestVersion: 1,
        requestSchema: "maister.workspace.command.request.v1",
        requestDigest: sha256Hex(`ord-${ordCmdId}`),
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: { workspaceTarget: { kind: "workspace", handle: wsA, generation: 1 } },
        receivedAt: nowIso,
        completedAt: null,
      },
      { kind: "new_work" },
    );

    // While ordinary workspace.run is accepted, protected scope reservation on the same
    // physical workspace MUST be refused in SQLite!
    const isoCmdId1 = randomUUID();
    const isoExecId1 = randomUUID();

    expect(() =>
      state.putReceipt(
        {
          commandId: isoCmdId1,
          runId: runA,
          assignmentId: assignA,
          epoch: 1,
          kind: "session.create",
          hostKey: state.hostKey,
          hostSessionId: null,
          requestVersion: 2,
          requestSchema: "maister.command.request.v2",
          requestDigest: sha256Hex(`iso1-${isoCmdId1}`),
          eventId: null,
          phase: "accepted",
          httpStatus: 202,
          body: {},
          receivedAt: nowIso,
          completedAt: null,
        },
        { kind: "producer", outputBindingCount: 0 },
        {
          executionId: isoExecId1,
          owner: {
            kind: "acp_session",
            commandId: isoCmdId1,
            slot: "default",
            runId: runA,
            assignmentId: assignA,
            epoch: 1,
          },
          driver: "darwin_seatbelt",
          capabilityDigest: "1".repeat(64),
          policyDigest: "2".repeat(64),
          requestDigest: sha256Hex(`iso1-${isoCmdId1}`),
          authorityDigest: "3".repeat(64),
          workspace: { handle: wsA, generation: 1 },
          physical: { key: physicalKey, generation: 1 },
          nextRetryAt: nowIso,
        },
      ),
    ).toThrow(/already owns this physical workspace/i);

    // Order B: isolated scope reserves the workspace first (e.g. after ordinary finished),
    // then ordinary workspace.run putReceipt & recordWorkspaceWorkloadProcess & ordinary
    // registerSessionProcess MUST all be rejected atomically.
    state.putReceipt({
      commandId: ordCmdId,
      runId: runA,
      assignmentId: assignA,
      epoch: 1,
      kind: "workspace.run",
      hostKey: state.hostKey,
      hostSessionId: null,
      requestVersion: 1,
      requestSchema: "maister.workspace.command.request.v1",
      requestDigest: sha256Hex(`ord-${ordCmdId}`),
      eventId: randomUUID(),
      phase: "completed",
      httpStatus: 200,
      body: {
        workspaceTarget: { kind: "workspace", handle: wsA, generation: 1 },
        workspacePhase: "completed",
        result: { quiescence: "proved" },
      },
      receivedAt: nowIso,
      completedAt: nowIso,
    });

    const isoCmdId2 = randomUUID();
    const isoExecId2 = randomUUID();

    state.putReceipt(
      {
        commandId: isoCmdId2,
        runId: runA,
        assignmentId: assignA,
        epoch: 1,
        kind: "session.create",
        hostKey: state.hostKey,
        hostSessionId: null,
        requestVersion: 2,
        requestSchema: "maister.command.request.v2",
        requestDigest: sha256Hex(`iso2-${isoCmdId2}`),
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: {},
        receivedAt: nowIso,
        completedAt: null,
      },
      { kind: "producer", outputBindingCount: 0 },
      {
        executionId: isoExecId2,
        owner: {
          kind: "acp_session",
          commandId: isoCmdId2,
          slot: "default",
          runId: runA,
          assignmentId: assignA,
          epoch: 1,
        },
        driver: "darwin_seatbelt",
        capabilityDigest: "1".repeat(64),
        policyDigest: "2".repeat(64),
        requestDigest: sha256Hex(`iso2-${isoCmdId2}`),
        authorityDigest: "3".repeat(64),
        workspace: { handle: wsA, generation: 1 },
        physical: { key: physicalKey, generation: 1 },
        nextRetryAt: nowIso,
      },
    );

    // Ordinary workspace.run putReceipt MUST fail with workspace_in_use.
    const lateOrdWsCmd = randomUUID();

    expect(() =>
      state.putReceipt(
        {
          commandId: lateOrdWsCmd,
          runId: runA,
          assignmentId: assignA,
          epoch: 1,
          kind: "workspace.run",
          hostKey: state.hostKey,
          hostSessionId: null,
          requestVersion: 1,
          requestSchema: "maister.workspace.command.request.v1",
          requestDigest: sha256Hex(`late-ord-${lateOrdWsCmd}`),
          eventId: null,
          phase: "accepted",
          httpStatus: 202,
          body: { workspaceTarget: { kind: "workspace", handle: wsA, generation: 1 } },
          receivedAt: nowIso,
          completedAt: null,
        },
        { kind: "new_work" },
      ),
    ).toThrow(/isolated scope still owns/i);

    // Ordinary session.create putReceipt MUST also fail atomically with workspace_in_use
    // while isolated scope holds wsA (Race 2B).
    const ordSessionCmd = randomUUID();

    expect(() =>
      state.putReceipt(
        {
          commandId: ordSessionCmd,
          runId: runA,
          assignmentId: assignA,
          epoch: 1,
          kind: "session.create",
          hostKey: state.hostKey,
          hostSessionId: null,
          requestVersion: 2,
          requestSchema: "maister.command.request.v2",
          requestDigest: sha256Hex(`ord-sess-${ordSessionCmd}`),
          eventId: null,
          phase: "accepted",
          httpStatus: 202,
          body: { _executionWorkspaceId: wsA },
          receivedAt: nowIso,
          completedAt: null,
        },
        { kind: "producer", outputBindingCount: 0 },
      ),
    ).toThrow(/isolated scope still owns/i);

    // Order C (Race 2A): ordinary session.create accepted first on wsC, BEFORE
    // registerSessionProcess -> protected reservation on wsC MUST be refused in SQLite.
    const wsCDir = join(root, "ws-c");

    await mkdir(wsCDir, { mode: 0o700 });
    const wsCRoot = await assertCanonicalDirectoryNoFollow(wsCDir);
    const physicalKeyC = workspaceIsolationKey(wsCRoot.realPath);
    const runC = `run-r4-09-c-${randomUUID().slice(0, 8)}`;
    const assignC = randomUUID();
    const wsC = `ws-${randomUUID().slice(0, 8)}`;

    state.setFence(runC, assignC, 1);
    state.insertWorkspace({
      id: wsC,
      runId: runC,
      projectSlug: "fixture",
      kind: "git_worktree",
      path: wsCRoot.realPath,
      realPath: wsCRoot.realPath,
      fileRoots: { workspace: wsCRoot },
      repoPath: null,
      runDir: root,
      adoptedAt: nowIso,
      releasedAt: null,
      contextMounts: null,
    });
    state.recordWorkspaceInput(
      wsC,
      1,
      sha256Hex("ws-c-input"),
      "ownWorktree",
    );
    state.recordWorkspaceMaterialization(wsC, 1, sha256Hex("ws-c-mat"));
    const ordCreateC = randomUUID();

    state.putReceipt(
      {
        commandId: ordCreateC,
        runId: runC,
        assignmentId: assignC,
        epoch: 1,
        kind: "session.create",
        hostKey: state.hostKey,
        hostSessionId: null,
        requestVersion: 1,
        requestSchema: "maister.command.request.v2",
        requestDigest: sha256Hex(`ord-create-c-${ordCreateC}`),
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: { _executionWorkspaceId: wsC },
        receivedAt: nowIso,
        completedAt: null,
      },
      { kind: "producer", outputBindingCount: 0 },
    );
    const isoCreateC = randomUUID();

    expect(() =>
      state.putReceipt(
        {
          commandId: isoCreateC,
          runId: runC,
          assignmentId: assignC,
          epoch: 1,
          kind: "session.create",
          hostKey: state.hostKey,
          hostSessionId: null,
          requestVersion: 2,
          requestSchema: "maister.command.request.v2",
          requestDigest: sha256Hex(`iso-create-c-${isoCreateC}`),
          eventId: null,
          phase: "accepted",
          httpStatus: 202,
          body: {},
          receivedAt: nowIso,
          completedAt: null,
        },
        { kind: "producer", outputBindingCount: 0 },
        {
          executionId: randomUUID(),
          owner: {
            kind: "acp_session",
            commandId: isoCreateC,
            slot: "default",
            runId: runC,
            assignmentId: assignC,
            epoch: 1,
          },
          driver: "darwin_seatbelt",
          capabilityDigest: "1".repeat(64),
          policyDigest: "2".repeat(64),
          requestDigest: sha256Hex(`iso-create-c-${isoCreateC}`),
          authorityDigest: "3".repeat(64),
          workspace: { handle: wsC, generation: 1 },
          physical: { key: physicalKeyC, generation: 1 },
          nextRetryAt: nowIso,
        },
      ),
    ).toThrow(/already owns this physical workspace/i);

    // Git claim while ordinary session.create is accepted MUST also fail.
    expect(
      state.claimWorkspaceGitOperation({
        commandId: randomUUID(),
        runId: runC,
        assignmentId: assignC,
        assignmentEpoch: 1,
        handle: wsC,
        generation: 1,
        physicalKey: physicalKeyC,
      }),
    ).toBe(false);

    // Settle ordinary session.create, then test Race 3 (accepted ordinary workspace.run vs Git claim)
    // and Race 1 (claimed Git op vs protected scope reservation).
    state.putReceipt({
      commandId: ordCreateC,
      runId: runC,
      assignmentId: assignC,
      epoch: 1,
      kind: "session.create",
      hostKey: state.hostKey,
      hostSessionId: null,
      requestVersion: 1,
      requestSchema: "maister.command.request.v2",
      requestDigest: sha256Hex(`ord-create-c-${ordCreateC}`),
      eventId: null,
      phase: "rejected",
      httpStatus: 409,
      body: { code: "CONFLICT", message: "aborted" },
      receivedAt: nowIso,
      completedAt: nowIso,
    });
    const ordRunC = randomUUID();

    state.putReceipt(
      {
        commandId: ordRunC,
        runId: runC,
        assignmentId: assignC,
        epoch: 1,
        kind: "workspace.run",
        hostKey: state.hostKey,
        hostSessionId: null,
        requestVersion: 1,
        requestSchema: "maister.workspace.command.request.v1",
        requestDigest: sha256Hex(`ord-run-c-${ordRunC}`),
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: { workspaceTarget: { kind: "workspace", handle: wsC, generation: 1 } },
        receivedAt: nowIso,
        completedAt: null,
      },
      { kind: "new_work" },
    );
    expect(
      state.claimWorkspaceGitOperation({
        commandId: randomUUID(),
        runId: runC,
        assignmentId: assignC,
        assignmentEpoch: 1,
        handle: wsC,
        generation: 1,
        physicalKey: physicalKeyC,
      }),
    ).toBe(false);

    state.putReceipt({
      commandId: ordRunC,
      runId: runC,
      assignmentId: assignC,
      epoch: 1,
      kind: "workspace.run",
      hostKey: state.hostKey,
      hostSessionId: null,
      requestVersion: 1,
      requestSchema: "maister.workspace.command.request.v1",
      requestDigest: sha256Hex(`ord-run-c-${ordRunC}`),
      eventId: randomUUID(),
      phase: "completed",
      httpStatus: 200,
      body: {
        workspaceTarget: { kind: "workspace", handle: wsC, generation: 1 },
        workspacePhase: "completed",
        result: { quiescence: "proved" },
      },
      receivedAt: nowIso,
      completedAt: nowIso,
    });
    const gitClaimCmd = randomUUID();

    expect(
      state.claimWorkspaceGitOperation({
        commandId: gitClaimCmd,
        runId: runC,
        assignmentId: assignC,
        assignmentEpoch: 1,
        handle: wsC,
        generation: 1,
        physicalKey: physicalKeyC,
      }),
    ).toBe(true);
    expect(state.hasActiveWorkspaceGitOperation(wsCRoot.realPath)).toBe(true);
    const isoDuringGit = randomUUID();

    expect(() =>
      state.putReceipt(
        {
          commandId: isoDuringGit,
          runId: runC,
          assignmentId: assignC,
          epoch: 1,
          kind: "session.create",
          hostKey: state.hostKey,
          hostSessionId: null,
          requestVersion: 2,
          requestSchema: "maister.command.request.v2",
          requestDigest: sha256Hex(`iso-git-${isoDuringGit}`),
          eventId: null,
          phase: "accepted",
          httpStatus: 202,
          body: {},
          receivedAt: nowIso,
          completedAt: null,
        },
        { kind: "producer", outputBindingCount: 0 },
        {
          executionId: randomUUID(),
          owner: {
            kind: "acp_session",
            commandId: isoDuringGit,
            slot: "default",
            runId: runC,
            assignmentId: assignC,
            epoch: 1,
          },
          driver: "darwin_seatbelt",
          capabilityDigest: "1".repeat(64),
          policyDigest: "2".repeat(64),
          requestDigest: sha256Hex(`iso-git-${isoDuringGit}`),
          authorityDigest: "3".repeat(64),
          workspace: { handle: wsC, generation: 1 },
          physical: { key: physicalKeyC, generation: 1 },
          nextRetryAt: nowIso,
        },
      ),
    ).toThrow(/already owns this physical workspace/i);
  });

  it("R4-10(c): retires protected workspace.run via POST /v1/commands/:id/retirement, compacts scope witness, and projects tombstone retirement on retry read", async () => {
    const root = await makeTempDir("r4-10-workspace-retire-");
    const { state } = openTestState({ stateDir: join(root, "db") });

    const wsDir = join(root, "ws");

    await mkdir(wsDir, { mode: 0o700 });
    const wsRoot = await assertCanonicalDirectoryNoFollow(wsDir);
    const physicalKey = workspaceIsolationKey(wsRoot.realPath);
    const { app } = createProtectedApp({ state, runtimeRoot: root });
    const runId = `run-r4-10-${randomUUID().slice(0, 8)}`;
    const assignId = randomUUID();
    const wsHandle = `ws_${randomUUID().replaceAll("-", "")}`;
    const cmdId = randomUUID();
    const execId = randomUUID();
    const nowIso = new Date().toISOString();
    const reqDigest = sha256Hex(`ws-run-${cmdId}`);
    const capDigest = "1".repeat(64);
    const polDigest = "2".repeat(64);
    const authDigest = "3".repeat(64);

    state.setFence(runId, assignId, 1);
    state.insertWorkspace({
      id: wsHandle,
      runId,
      projectSlug: "fixture",
      kind: "directory",
      path: wsRoot.realPath,
      realPath: wsRoot.realPath,
      fileRoots: { workspace: wsRoot },
      repoPath: null,
      runDir: root,
      adoptedAt: nowIso,
      releasedAt: null,
      contextMounts: null,
    });
    state.putReceipt(
      {
        commandId: cmdId,
        runId,
        assignmentId: assignId,
        epoch: 1,
        kind: "workspace.run",
        hostKey: state.hostKey,
        hostSessionId: null,
        requestVersion: 1,
        requestSchema: "maister.workspace.command.request.v1",
        requestDigest: reqDigest,
        eventId: null,
        phase: "accepted",
        httpStatus: 202,
        body: { workspaceTarget: { kind: "workspace", handle: wsHandle, generation: 1 } },
        receivedAt: nowIso,
        completedAt: null,
      },
      { kind: "new_work" },
      {
        executionId: execId,
        owner: {
          kind: "workspace_command",
          commandId: cmdId,
          runId,
          assignmentId: assignId,
          epoch: 1,
        },
        driver: "darwin_seatbelt",
        capabilityDigest: capDigest,
        policyDigest: polDigest,
        requestDigest: reqDigest,
        authorityDigest: authDigest,
        workspace: { handle: wsHandle, generation: 1 },
        physical: { key: physicalKey, generation: 1 },
        nextRetryAt: nowIso,
      },
    );

    const applied = {
      version: 1 as const,
      executionId: execId,
      driver: "darwin_seatbelt" as const,
      class: "isolated" as const,
      owner: {
        kind: "workspace_command" as const,
        commandId: cmdId,
        runId,
        assignmentId: assignId,
        assignmentEpoch: 1,
      },
      target: {
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
        capabilityDigest: capDigest,
        workspace: { id: wsHandle, generation: 1 },
      },
      policyDigest: polDigest,
      authorityDigest: authDigest,
      appliedAt: nowIso,
    };
    const nativeScopeKey = "91515";

    expect(
      state.recordWorkspaceWorkloadProcess(
        cmdId,
        51515,
        physicalKey,
        undefined,
        {
          executionId: execId,
          capabilityDigest: capDigest,
          policyDigest: polDigest,
          requestDigest: reqDigest,
          witness: {
            driver: "darwin_seatbelt",
            scopeKey: nativeScopeKey,
            monitorPid: 51515,
          },
        },
      ),
    ).toBe(true);
    const retDigest = sha256Hex("retire-ws-run");
    const resultBody = {
      quiescence: "proved",
      isolationApplied: applied,
    };
    const outcomeSha256 = workspaceEvidenceDigest({ result: resultBody });
    const appliedDigest = workspaceEvidenceDigest(applied);

    const { sequence: terminalSeq, streamId: terminalStreamId } =
      state.putReceiptWithRuntimeEvent(
        {
          commandId: cmdId,
          runId,
          assignmentId: assignId,
          epoch: 1,
          kind: "workspace.run",
          hostKey: state.hostKey,
          hostSessionId: null,
          requestVersion: 1,
          requestSchema: "maister.workspace.command.request.v1",
          requestDigest: reqDigest,
          eventId: null,
          phase: "completed",
          httpStatus: 202,
          body: {
            workspaceTarget: { kind: "workspace", handle: wsHandle, generation: 1 },
            workspacePhase: "completed",
            workspaceProcessRetired: 1,
            result: resultBody,
            outcomeSha256,
          },
          receivedAt: nowIso,
          completedAt: nowIso,
        },
        {
          terminal: true,
          draft: {
            runId,
            assignmentId: assignId,
            assignmentEpoch: 1,
            hostSessionId: null,
            eventType: "workspace.command.terminal",
            occurredAt: nowIso,
            payload: {
              commandId: cmdId,
              operationId: "stageCRunWorkload",
              target: { kind: "workspace", handle: wsHandle, generation: 1 },
              owner: {
                kind: "assignment",
                hostKey: state.hostKey,
                runId,
                assignmentId: assignId,
                assignmentEpoch: 1,
              },
              phase: "completed",
              requestSha256: reqDigest,
              outcomeSha256,
            },
          },
        },
        undefined,
        {
          executionId: execId,
          capabilityDigest: capDigest,
          policyDigest: polDigest,
          requestDigest: reqDigest,
          appliedDigest,
        },
        {
          executionId: execId,
          capabilityDigest: capDigest,
          policyDigest: polDigest,
          requestDigest: reqDigest,
          kind: "scope_empty",
          nativeScopeKey,
          retirementDigest: retDigest,
        },
      );

    // Ordinary /commands/:id/retirement MUST still refuse workspace receipts (IT-EDGE-RPC-02).
    const ordinaryRefusal = await app.inject({
      method: "POST",
      url: `/commands/${cmdId}/retirement`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: {
        expectedPhase: "completed",
        expectedRequestSha256: reqDigest,
        assignmentEpoch: 1,
      },
    });

    expect(ordinaryRefusal.statusCode).toBe(409);
    expect(ordinaryRefusal.json()).toMatchObject({
      details: { reason: "identity_mismatch" },
    });

    // Unacked terminal event MUST be refused by /v1/commands/:id/retirement.
    const unacked = await app.inject({
      method: "POST",
      url: `/v1/commands/${cmdId}/retirement`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: {
        expectedPhase: "completed",
        expectedRequestSha256: reqDigest,
        assignmentEpoch: 1,
      },
    });

    expect(unacked.statusCode).toBe(409);
    expect(unacked.json()).toMatchObject({
      details: { reason: "terminal_event_unacked" },
    });

    // After ACK, /v1/commands/:id/retirement compacts receipt + isolation scope witness.
    state.ackRuntimeEvents(terminalStreamId, terminalSeq);
    const retired = await app.inject({
      method: "POST",
      url: `/v1/commands/${cmdId}/retirement`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
      payload: {
        expectedPhase: "completed",
        expectedRequestSha256: reqDigest,
        assignmentEpoch: 1,
      },
    });

    expect(retired.statusCode).toBe(200);
    expect(retired.json()).toMatchObject({
      commandId: cmdId,
      phase: "completed",
      compacted: true,
    });
    const scopeAfter = state.isolation.get(execId);

    expect(scopeAfter?.compacted_at).toBeTruthy();
    expect(scopeAfter?.native_witness_json).toBeNull();

    // Post-compaction GET /v1/commands/:id still projects isolationRetirement for Web retry!
    const retryRead = await app.inject({
      method: "GET",
      url: `/v1/commands/${cmdId}`,
      headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
    });

    expect(retryRead.statusCode).toBe(200);
    expect(retryRead.json()).toMatchObject({
      commandId: cmdId,
      operationId: "stageCRunWorkload",
      phase: "completed",
      retired: true,
      isolationRetirement: {
        version: 1,
        reason: "scope_empty",
        executionId: execId,
        policyDigest: polDigest,
      },
    });
  });
});
