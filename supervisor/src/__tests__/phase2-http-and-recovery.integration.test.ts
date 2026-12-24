import type {
  IsolationApplied,
  IsolationCapability,
} from "../../../runtime/execution-isolation";
import type { ProjectMcpProbe } from "../../../runtime/execution-host-project-operation";
import type { EffectiveIsolationPolicy } from "../../../runtime/isolation-access-policy";
import type { CommandReceiptRow, HostState } from "../host-state";
import type { OfflineIsolationDriver } from "../offline-session-launch";
import type { ProtectedMcpProbeDriver } from "../protected-mcp-probe";
import type { ProtectedProjectSetupDriver } from "../protected-project-setup";
import type { DarwinOwnedScopeRegistration } from "../session-process-transport";
import type { CommandEnvelope, SessionRecord } from "../types";

import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  access,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import Fastify, { type FastifyInstance } from "fastify";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";

import {
  EXECUTION_HOST_KEY_HEADER,
  WORKLOAD_WEB_ORIGIN_HEADER,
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
import { captureDarwinExecutableIdentity } from "../darwin-executable-identity";
import {
  HOST_STATE_FILE,
  openHostState,
  workspaceProjectBindingDigest,
} from "../host-state";
import { registerRoutes } from "../http-api";
import { workspaceIsolationKey } from "../isolation-store";
import { stageProjectInput } from "../managed-project-input";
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

const silentLogger = pino({ level: "silent" });
const cleanupDirs: string[] = [];
const cleanupApps: FastifyInstance[] = [];
const cleanupStates: HostState[] = [];

afterEach(async () => {
  while (cleanupApps.length > 0) {
    const app = cleanupApps.pop();

    if (app) await app.close().catch(() => {});
  }
  while (cleanupStates.length > 0) {
    const state = cleanupStates.pop();

    if (state) state.close();
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();

    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));

  cleanupDirs.push(dir);

  return dir;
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
  const app = Fastify({ logger: false });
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
  cleanupApps.push(app);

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
    pid: nextFixturePid,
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
  const workerPid = nextFixturePid++;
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
  it.runIf(process.platform === "darwin")(
    "POST /sessions admits omitted sessionName, allowlist egress, HTTPS MCP, Flow platform_mcp, and company MCP",
    async () => {
    const root = await makeTempDir("p2-create-modes-");
    const state = openHostState({ stateDir: join(root, "db") });

    cleanupStates.push(state);
    const homeDir = join(root, "homes");
    const wsDir = join(root, "ws");
    const shimPath = join(root, "shim.cjs");

    await mkdir(homeDir, { mode: 0o700 });
    await mkdir(wsDir, { mode: 0o700 });
    await writeFile(shimPath, "process.exit(0);\n", { mode: 0o700 });
    const homeParent = await assertCanonicalDirectoryNoFollow(homeDir);
    const wsRoot = await assertCanonicalDirectoryNoFollow(wsDir);
    const nodeIdentity = await captureDarwinExecutableIdentity(
      process.execPath,
    );
    const shimIdentity = await captureDarwinExecutableIdentity(shimPath);
    const release = await fixtureSupervisorRelease(root);
    const capability = makeCapability(state, release.buildId, [
      {
        workloadClass: "acp_session",
        workspace: "worktree",
        network: "allowlist",
        hardLimits: [],
        projectRunMcp: true,
      },
      {
        workloadClass: "acp_session",
        workspace: "none",
        network: "none",
        hardLimits: [],
        projectRunMcp: true,
      },
    ]);
    const capDigest = isolationCapabilityDigest(capability);
    const webOrigin = "https://web.example.invalid";

    state.applyProjectBinding({
      kind: "install",
      projectId: "fixture",
      repositoryId: "fixture",
      sourceRevision: "1",
      revision: "1",
      digest: "a".repeat(64),
      locator: "https://git.example.invalid/team/fixture.git",
      ref: "refs/heads/main",
    });
    state.applyCompanyBinding({
      action: "install",
      companyId: "company-1",
      grantRevision: 1,
      bindingDigest: "a".repeat(64),
    });

    const materializeEmpty = async (
      app: FastifyInstance,
      owner: {
        kind: "assignment";
        hostKey: string;
        runId: string;
        assignmentId: string;
        assignmentEpoch: number;
      },
      handle: string,
      prepMode: "ownWorktree" | "emptyDirectory",
    ) => {
      const inputDigest = "a".repeat(64);
      const content = JSON.stringify({
        version: 1,
        workspaceInputDigest: inputDigest,
        files: [],
      });
      const sha256 = sha256Hex(content);
      const objectId = randomUUID();

      state.recordWorkspaceInput(handle, 1, inputDigest, prepMode);
      if (prepMode === "ownWorktree") {
        const binding = state.getActiveProjectBinding("fixture");

        if (binding) {
          state.putReceipt(
            {
              commandId: randomUUID(),
              runId: owner.runId,
              assignmentId: owner.assignmentId,
              epoch: owner.assignmentEpoch,
              kind: "workspace.prepare",
              hostKey: owner.hostKey,
              hostSessionId: null,
              requestDigest: sha256Hex("prep-" + handle),
              eventId: null,
              phase: "completed",
              httpStatus: 200,
              body: {
                projectBindingDigest: workspaceProjectBindingDigest(
                  "fixture",
                  binding,
                ),
                result: {
                  inputDigest,
                  workspace: {
                    handle,
                    generation: 1,
                    mode: prepMode,
                    observedCommit: "a".repeat(40),
                  },
                },
              },
              receivedAt: new Date().toISOString(),
              completedAt: new Date().toISOString(),
            },
            { kind: "new_work" },
          );
        }
      }
      const reserve = await app.inject({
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

      expect(reserve.statusCode).toBe(201);
      const upload = await app.inject({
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

      expect(upload.statusCode).toBe(200);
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

    const startedSlots: string[] = [];
    const { app } = createProtectedApp({
      state,
      runtimeRoot: root,
      installedRelease: release,
      capability,
      offlineIsolation: {
        homeParent,
        assertRunnerReady() {},
        egress: {
          serviceIds: ["svc-https"],
          destinationIds: ["dest-1"],
          allowedHttpMcpOrigins: ["https://mcp.example.invalid"],
          async open() {
            const { UnstartedSessionProcessError } =
              await import("../session-create-outcome");
            const { SupervisorError } = await import("../types");

            throw new UnstartedSessionProcessError(
              new SupervisorError("PRECONDITION", "admitted-into-driver"),
            );
          },
        },
        mcp: {
          webOrigin,
          privateRoot: homeParent,
          shim: shimIdentity,
          node: nodeIdentity,
          verifier: nodeIdentity,
          installedFacade: { command: nodeIdentity.path, entry: shimPath },
          startFacade() {
            return async () => {
              const { UnstartedSessionProcessError } =
                await import("../session-create-outcome");
              const { SupervisorError } = await import("../types");

              throw new UnstartedSessionProcessError(
                new SupervisorError("PRECONDITION", "admitted-into-driver"),
              );
            };
          },
        },
        async start(input) {
          startedSlots.push(
            input.intent.owner.kind === "acp_session"
              ? input.intent.owner.slot
              : "default",
          );
          const facadeRow = state.isolationMcpFacades.get(
            input.owner.reservation.executionId,
          );

          if (facadeRow) {
            state.isolationMcpFacades.retire({
              parentExecutionId: facadeRow.parent_execution_id,
              executionId: facadeRow.execution_id,
              authorityDigest: facadeRow.authority_digest,
              kind: "no_start",
              retirementDigest: workspaceEvidenceDigest({
                protocol: "darwin-facade-no-start.v1",
                executionId: facadeRow.execution_id,
              }),
            });
          }
          state.isolation.retire({
            executionId: input.owner.reservation.executionId,
            capabilityDigest: input.owner.reservation.capabilityDigest,
            policyDigest: input.owner.reservation.policyDigest,
            requestDigest: input.owner.reservation.requestDigest,
            kind: "no_start",
            retirementDigest: workspaceEvidenceDigest({
              protocol: "darwin-scope-no-start.v1",
              executionId: input.owner.reservation.executionId,
            }),
          });
          const { UnstartedSessionProcessError } =
            await import("../session-create-outcome");
          const { SupervisorError } = await import("../types");

          throw new UnstartedSessionProcessError(
            new SupervisorError("PRECONDITION", "admitted-into-driver"),
          );
        },
      },
    });

    const cases: Array<{
      name: string;
      policy: EffectiveIsolationPolicy;
      payloadExtra: Record<string, unknown>;
      omitSessionName?: boolean;
      company?: boolean;
      expectAdmitted: boolean;
    }> = [
      {
        name: "omitted sessionName + allowlist egress + HTTPS MCP",
        omitSessionName: true,
        policy: {
          version: 1,
          workspace: "worktree",
          network: "allowlist",
          destinationIds: [],
          serviceIds: ["svc-https"],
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
        },
        payloadExtra: {
          stepId: "step-1",
          mcpServers: [
            {
              transport: "http",
              name: "remote-mcp",
              url: "https://mcp.example.invalid/v1",
            },
          ],
        },
        expectAdmitted: true,
      },
      {
        name: "Flow platform_mcp (flow-node Ask v2)",
        policy: {
          version: 1,
          workspace: "worktree",
          network: "allowlist",
          destinationIds: ["dest-1"],
          serviceIds: [],
          toolIds: [],
          mcpIds: ["maister"],
          readOnlyRootIds: [],
          writableRootIds: [],
          hardLimits: [],
          limits: {
            timeoutMs: 30_000,
            memoryBytes: 1_073_741_824,
            cpuMillicores: 1_000,
            processes: 16,
          },
        },
        payloadExtra: {
          stepId: "step-1",
          nodeAttemptId: randomUUID(),
          mcpServers: [
            {
              transport: "stdio",
              name: "maister",
              platformOrigin: "maister_facade",
              env: {
                MAISTER_API_BASE_URL: webOrigin,
                MAISTER_PROJECT_TOKEN: "mai_" + "z".repeat(43),
                MAISTER_MCP_TOOLSET: "flow-node",
                MAISTER_ASK_HUMAN_ORIGIN: "flow-node",
                MAISTER_SCOPED_ASK_VERSION: "2",
              },
            },
          ],
        },
        expectAdmitted: true,
      },
      {
        name: "company MCP (workspace=none, operational, readOnlySession)",
        company: true,
        policy: {
          version: 1,
          workspace: "none",
          network: "none",
          destinationIds: [],
          serviceIds: [],
          toolIds: [],
          mcpIds: ["maister"],
          readOnlyRootIds: [],
          writableRootIds: [],
          hardLimits: [],
          limits: {
            timeoutMs: 30_000,
            memoryBytes: 1_073_741_824,
            cpuMillicores: 1_000,
            processes: 16,
          },
        },
        payloadExtra: {
          stepId: "agent",
          agentKind: "operational",
          readOnlySession: true,
          mcpServers: [
            {
              transport: "stdio",
              name: "maister",
              platformOrigin: "maister_facade",
              env: {
                MAISTER_API_BASE_URL: webOrigin,
                MAISTER_PROJECT_TOKEN: "mai_" + "z".repeat(43),
                MAISTER_MCP_TOOLSET: "company",
              },
            },
          ],
        },
        expectAdmitted: true,
      },
      {
        name: "company MCP rejected when readOnlySession is missing",
        company: true,
        policy: {
          version: 1,
          workspace: "none",
          network: "none",
          destinationIds: [],
          serviceIds: [],
          toolIds: [],
          mcpIds: ["maister"],
          readOnlyRootIds: [],
          writableRootIds: [],
          hardLimits: [],
          limits: {
            timeoutMs: 30_000,
            memoryBytes: 1_073_741_824,
            cpuMillicores: 1_000,
            processes: 16,
          },
        },
        payloadExtra: {
          stepId: "agent",
          agentKind: "operational",
          mcpServers: [
            {
              transport: "stdio",
              name: "maister",
              platformOrigin: "maister_facade",
              env: {
                MAISTER_API_BASE_URL: webOrigin,
                MAISTER_PROJECT_TOKEN: "mai_" + "z".repeat(43),
                MAISTER_MCP_TOOLSET: "company",
              },
            },
          ],
        },
        expectAdmitted: false,
      },
    ];

    for (const tc of cases) {
      const runId = `run-${randomUUID().slice(0, 8)}`;
      const assignmentId = randomUUID();
      const commandId = randomUUID();
      const handle = `ws_${randomUUID().replaceAll("-", "")}`;

      state.setFence(runId, assignmentId, 1);
      state.insertWorkspace({
        id: handle,
        runId,
        projectSlug: tc.company ? "_company" : "fixture",
        ...(tc.company ? { companyId: "company-1" } : {}),
        kind: tc.policy.workspace === "none" ? "directory" : "git_worktree",
        path: wsRoot.realPath,
        realPath: wsRoot.realPath,
        fileRoots: { workspace: wsRoot },
        repoPath: tc.policy.workspace === "none" ? null : wsRoot.realPath,
        runDir: root,
        adoptedAt: new Date().toISOString(),
        releasedAt: null,
        contextMounts: null,
      });
      await materializeEmpty(
        app,
        {
          kind: "assignment",
          hostKey: state.hostKey,
          runId,
          assignmentId,
          assignmentEpoch: 1,
        },
        handle,
        tc.policy.workspace === "none" ? "emptyDirectory" : "ownWorktree",
      );

      const intent = parseIsolationIntent({
        version: 1,
        owner: {
          kind: "acp_session",
          commandId,
          runId,
          assignmentId,
          assignmentEpoch: 1,
          slot: "default",
        },
        target: {
          hostKey: state.hostKey,
          storeId: state.storeId,
          bootId: state.bootId,
          capabilityDigest: capDigest,
          workspace: { id: handle, generation: 1 },
        },
        policy: tc.policy,
        policyDigest: isolationPolicyDigest(tc.policy),
        authorityDigest: "b".repeat(64),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      });
      const body = envelope(
        "session.create",
        {
          hostKey: state.hostKey,
          runId,
          assignmentId,
          assignmentEpoch: 1,
        },
        {
          executionWorkspaceId: handle,
          ...(tc.omitSessionName ? {} : { sessionName: "default" }),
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
          ...tc.payloadExtra,
        },
        commandId,
      );
      const beforeStarts = startedSlots.length;
      const res = await app.inject({
        method: "POST",
        url: "/sessions",
        headers: {
          [EXECUTION_HOST_KEY_HEADER]: state.hostKey,
          [WORKLOAD_WEB_ORIGIN_HEADER]: webOrigin,
        },
        payload: body,
      });

      expect(res.statusCode, `${tc.name}: ${res.body}`).toBe(409);
      if (tc.expectAdmitted) {
        // Admitted through HTTP + offlineSessionOptions + egress/MCP setup until stubbed open()/start()
        expect(res.json().details?.reason, tc.name).not.toBe(
          "isolation_unavailable",
        );
        if (!tc.policy.serviceIds.length && !tc.policy.destinationIds.length) {
          expect(startedSlots.length, tc.name).toBe(beforeStarts + 1);
        }
      } else {
        expect(res.json().details?.reason, tc.name).toBe(
          "isolation_unavailable",
        );
        expect(startedSlots.length, tc.name).toBe(beforeStarts);
      }
    }
  });

  it("POST /sessions/:id/checkpoint enforces isolationBinding on live sessions while preserving teardown, idempotency, and higher-epoch successor checkpoints", async () => {
    const root = await makeTempDir("p2-checkpoint-");
    const state = openHostState({ stateDir: join(root, "db") });

    cleanupStates.push(state);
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

    await new Promise((resolve) => setTimeout(resolve, 10));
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
    const state = openHostState({ stateDir: join(root, "db") });

    cleanupStates.push(state);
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
    const state = openHostState({ stateDir: join(root, "db"), limits });

    cleanupStates.push(state);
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
    const firstState = openHostState({ stateDir: dbDir });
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
    firstState.close();

    // Restart supervisor on the SAME OS boot (new bootId only): a crash between
    // native bootstrap and registration cannot be proven no_start. Scope MUST
    // move to held (scope_unverified) and keep workspace/quiescence held.
    const reopened = openHostState({ stateDir: dbDir });

    cleanupStates.push(reopened);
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
    const state = openHostState({ stateDir: join(root, "db") });

    cleanupStates.push(state);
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

  it("project-dependency-setup keeps complete marker and SQLite commit atomic on DB failure and cleans up on reject", async () => {
    const root = await makeTempDir("p2-setup-atomic-");
    const dbDir = join(root, "db");
    const state = openHostState({ stateDir: dbDir });

    cleanupStates.push(state);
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

    // Trigger DB abort right when completing the receipt to verify complete marker is unlinked
    const db = new DatabaseSync(join(dbDir, HOST_STATE_FILE));

    db.exec(`CREATE TRIGGER abort_setup_complete
      BEFORE UPDATE ON non_run_command_receipts
      WHEN NEW.purpose = 'dependency_setup' AND NEW.phase = 'completed'
      BEGIN SELECT RAISE(ABORT, 'injected complete abort'); END;`);
    db.close();

    const driver: ProtectedProjectSetupDriver = {
      readCurrentCapability: () => capability,
      async run({ register, assertReleaseAuthority }) {
        register({
          driver: "darwin_seatbelt",
          scopeKey: "999",
          monitorPid: 888,
        });
        assertReleaseAuthority();

        return {
          scopeKey: "999",
          exitCode: 0,
          retirementDigest: "e".repeat(64),
        };
      },
    };

    await expect(
      applyProtectedProjectSetup(state, claim, intent, driver),
    ).rejects.toThrow(/injected complete abort/);

    const completePath = join(
      state.stateDirReal!,
      "project-setups",
      physicalKey,
      String(claim.installGeneration),
      "complete",
    );

    await expect(access(completePath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("wires protectedMcpProbe through registerWorkloadProjectBindings for POST /v1/projects/:id/mcp-probe", async () => {
    const root = await makeTempDir("p2-wire-mcp-probe-");
    const state = openHostState({ stateDir: join(root, "db") });

    cleanupStates.push(state);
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

    const app = Fastify({ logger: false });

    cleanupApps.push(app);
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
    const state = openHostState({ stateDir: dbDir });

    cleanupStates.push(state);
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
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    let releaseResolve!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });

    const driver: ProtectedMcpProbeDriver = {
      readCurrentCapability: () => capability,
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

    const app = Fastify({ logger: false });

    cleanupApps.push(app);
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

    // Give the replay request a turn to reach applyProtectedMcpProbe before releasing.
    await new Promise((resolve) => setTimeout(resolve, 25));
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
});
