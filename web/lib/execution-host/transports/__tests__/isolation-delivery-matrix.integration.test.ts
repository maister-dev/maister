import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { KeyObject } from "node:crypto";
import type { Db } from "../../db";
import type { CreateSessionPayload } from "../../contracts";
import type { ExecutionHostControlCommand } from "../../../../../runtime/execution-host-control";
import type { IsolationCapability } from "../../../../../runtime/execution-isolation";
import type { EffectiveIsolationPolicy } from "../../../../../runtime/isolation-access-policy";
import type {
  WorkspaceOutputVerificationRequest,
  WorkspaceOutputVerificationResponse,
} from "../../../../../runtime/workspace-output-verification";
import type { ActiveDeliveryLease } from "../../enrollment/session-lease";
import type { RealSupervisor } from "@/test-support/real-supervisor";

import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdir, lstat, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

import { eq, sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import WebSocket from "ws";

import { CAPABILITY_PROFILE_V2 } from "../../../../../runtime/execution-host-address";
import {
  EXECUTION_HOST_CONTROL_PROTOCOL,
  executionHostWssOperations,
  permitsExecutionHostControl,
  readWssCommand,
} from "../../../../../runtime/execution-host-control";
import {
  connectorCapabilities,
  EXECUTION_ISOLATION,
  workloadTokens,
} from "../../../../../runtime/execution-host-profile";
import { parseIsolationCapability } from "../../../../../runtime/execution-isolation";
import { deliveryAuthorization } from "../../../../../runtime/execution-host-http-proof";
import { isolationPolicyDigest } from "../../../../../runtime/isolation-access-policy";
import { EXECUTION_HOST_CAPABILITY_LIMITS } from "../../../../../runtime/structured-ask-capability";
import { workspaceOutputVerificationRequestDigest } from "../../../../../runtime/workspace-output-verification";
import { workspaceEvidenceDigest } from "../../../../../runtime/workspace-prepare";
import { DIRECT_CAPABILITY_EVIDENCE_MAX_AGE_MS } from "../../capability-evidence";
import { applyOutboundCapabilityRefresh } from "../../capability-refresh";
import { createExecutionHosts } from "../../client";
import { storeCreateIntent } from "../../create-intent";
import {
  ensureAdditionalExecutionDataPlane,
  ensurePrimaryExecutionDataPlane,
} from "../../event-plane";
import { stopRuntimeEventConsumers } from "../../events/consumer";
import { mintAssignment } from "../../assignments";
import {
  evaluateOperationDemand,
  type PlacementDemand,
} from "../../operation-demand";
import {
  reserveTaskLaunchHost,
  selectInteractiveProjectHost,
  transferTaskLaunchHostReservation,
} from "../../project-placement";
import { assertRetainedProjectDemand } from "../../project-admission";
import { projectRunnerSmokeDigest } from "../../project-readiness-predicate";
import { bindingDigest } from "../../project-binding-authority";
import { buildEnvelope } from "../../ledger";
import { recoverExecutionCommands } from "../../recovery";
import { redactPayload } from "../../redact";
import { resetRegistrarStateForTests } from "../../registrar";
import { resetResolverForTests } from "../../resolver";
import {
  persistSessionIsolation,
  readOfflineAdmission,
} from "../../session-isolation";
import {
  asAssignmentId,
  asCommandId,
  asExecutionWorkspaceId,
} from "../../types";
import { outputVerificationCommandId } from "../../workspace-output-verification-control";
import { configuredAdditionalExecutionEndpoints } from "../../selected-endpoint";
import { createLocalDirectTransport } from "../local-direct";
import { createOutboundExecutionHostTransport } from "../outbound";
import { acceptHttpsFrames, receiveHttpsFrames } from "../https-poll";
import { createExecutionHostWssGateway } from "../wss-gateway";

import { registerApplicationLifecycle } from "@/lib/server-lifecycle";
import { resolveBaseCommit } from "@/lib/worktree";
import { taskIsolationWitness } from "@/lib/tasks/launch-isolation-capture";
import { resolveAgentTaskLaunchSettings } from "@/lib/tasks/launch-agent-resolution";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import {
  agentTurns,
  executionAssignments,
  executionCommands,
  executionHostCredentials,
  executionHostDelivery,
  executionHostEnrollments,
  executionHostObservations,
  executionHostProjectGrants,
  executionHostProjectReadiness,
  executionHostReadRelays,
  executionHostSessionOffers,
  executionHosts,
  executionHostSlotReservations,
  flowRevisions,
  nodeAttempts,
  flows,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  runSessions,
  runs,
  taskLaunchHostReservations,
  taskLaunchIntents,
  taskLaunchRequests,
  tasks,
  workspaceInputCaptures,
  workspaces,
} from "@/lib/db/schema";
import { closeDb } from "@/lib/db/client";
import {
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import { seedOfflineAgentProject } from "@/test-support/offline-agent-admission";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  probeFixtureRepository,
  startRealSupervisor,
} from "@/test-support/real-supervisor";
import { addProjectMember } from "@/test-support/librarian-seed";
import { git } from "@/test-support/git-fixture";
import { mkdtempReal } from "@/test-support/worktree-test-root";

let sharedDatabase: StartedPostgresTestDb;

beforeAll(async () => {
  sharedDatabase = await startMainPostgresTestDb({
    databaseName: "isolation_delivery_matrix",
  });
  await declareCurrentTestDatabaseWriter(sharedDatabase);
}, 180_000);

afterAll(async () => {
  await closeDb();
  await sharedDatabase?.stop();
});

beforeEach(async () => {
  await sharedDatabase.db.execute(sql`
    TRUNCATE
      execution_host_slot_reservations,
      task_launch_host_reservations,
      task_launch_intents,
      task_launch_requests,
      execution_host_project_readiness,
      execution_host_project_grants,
      execution_host_delivery_nonces,
      execution_host_read_relays,
      execution_host_session_offers,
      execution_host_delivery,
      execution_host_observations,
      execution_host_credentials,
      execution_host_enrollments,
      execution_isolation_bindings,
      execution_commands,
      execution_runtime_objects,
      run_session_incarnations,
      run_sessions,
      execution_assignments,
      workspace_input_captures,
      workspaces,
      execution_hosts,
      agent_turns,
      agent_project_links,
      agents,
      project_package_attachments,
      package_installs,
      node_attempts,
      tasks,
      runs,
      flows,
      flow_revisions,
      projects,
      users,
      platform_runtime_settings
    RESTART IDENTITY CASCADE
  `);
});

afterEach(async () => {
  await stopRuntimeEventConsumers();
  resetRegistrarStateForTests();
  resetResolverForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("maister.application-lifecycle.v1")
  ];
});

function sha256Hex(buf: Uint8Array | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeDirectIsolationCapability(input: {
  hostKey: string;
  bootId: string;
  storeId: string;
  os?: "darwin" | "linux";
  driver?: "darwin_seatbelt" | "linux_bwrap";
  network?: "none" | "allowlist" | "public";
}): IsolationCapability {
  return parseIsolationCapability({
    version: 1,
    hostKey: input.hostKey,
    bootId: input.bootId,
    storeId: input.storeId,
    build: "fixture-matrix-v1",
    os: input.os ?? "darwin",
    osVersion: "26.6.2",
    arch: "arm64",
    driver: input.driver ?? "darwin_seatbelt",
    driverVersion: "1",
    profiles: [
      {
        workloadClass: "acp_session",
        workspace: "worktree",
        network: input.network ?? "none",
        hardLimits: [],
      },
    ],
  });
}

async function readSupervisorIdentity(url: string): Promise<{
  hostKey: string;
  bootId: string;
  storeId: string;
}> {
  const healthRes = await fetch(new URL("/health", url), {
    signal: AbortSignal.timeout(5_000),
  });

  if (!healthRes.ok)
    throw new Error(`Supervisor /health failed: ${healthRes.status}`);
  const health = (await healthRes.json()) as {
    host: { hostKey: string; bootId: string };
  };
  const capRes = await fetch(new URL("/capabilities", url), {
    headers: { "x-maister-capability-profile": "2" },
    signal: AbortSignal.timeout(5_000),
  });

  if (!capRes.ok)
    throw new Error(`Supervisor /capabilities failed: ${capRes.status}`);
  const caps = (await capRes.json()) as { storeId?: string };

  if (!caps.storeId)
    throw new Error("Supervisor /capabilities missing storeId");

  return {
    hostKey: health.host.hostKey,
    bootId: health.host.bootId,
    storeId: caps.storeId,
  };
}

/**
 * Lightweight HTTP forwarder in front of a real supervisor so direct-transport
 * tests exercise real HTTP `/health`, `/capabilities`, `/sessions`, and receipt
 * paths while varying bootId, driver, or `execution.isolation.v1` advertisement.
 */
async function startCapabilityForwarder(
  targetUrl: string,
  initial: {
    hostKey: string;
    bootId: string;
    storeId: string;
    isolation?: IsolationCapability;
  },
) {
  let currentBootId = initial.bootId;
  let currentIsolation: IsolationCapability | undefined = initial.isolation;
  const createRequestsByRun = new Map<string, number>();

  const forward = async (req: IncomingMessage, res: ServerResponse) => {
    const rawBody =
      req.method === "GET" || req.method === "HEAD"
        ? undefined
        : await buffer(req);
    const target = new URL(req.url ?? "/", targetUrl);

    if (
      req.method === "POST" &&
      target.pathname === "/sessions" &&
      rawBody?.length
    ) {
      try {
        const parsed = JSON.parse(rawBody.toString("utf8")) as {
          fence?: { runId?: string };
        };
        const runId = parsed.fence?.runId;

        if (runId) {
          createRequestsByRun.set(
            runId,
            (createRequestsByRun.get(runId) ?? 0) + 1,
          );
        }
      } catch {
        /* ignore */
      }
    }

    const headers: Record<string, string> = {};

    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string" && k !== "host" && k !== "content-length") {
        headers[k] = v;
      }
    }
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      body: rawBody && rawBody.length > 0 ? new Uint8Array(rawBody) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const upstreamText = await upstream.text();

    if (req.method === "GET" && target.pathname === "/health" && upstream.ok) {
      const parsed = JSON.parse(upstreamText) as {
        host?: { bootId?: string; hostKey?: string; protocolVersion?: number };
      };

      if (parsed.host) parsed.host.bootId = currentBootId;
      res.writeHead(upstream.status, { "content-type": "application/json" });
      res.end(JSON.stringify(parsed));

      return;
    }

    if (
      req.method === "GET" &&
      target.pathname === "/capabilities" &&
      upstream.ok
    ) {
      const parsed = JSON.parse(upstreamText) as Record<string, unknown>;

      parsed.bootId = currentBootId;
      if (currentIsolation) parsed.isolation = currentIsolation;
      else delete parsed.isolation;
      res.writeHead(upstream.status, { "content-type": "application/json" });
      res.end(JSON.stringify(parsed));

      return;
    }

    const outHeaders: Record<string, string> = {};

    upstream.headers.forEach((value, key) => {
      if (key !== "transfer-encoding" && key !== "content-length") {
        outHeaders[key] = value;
      }
    });
    res.writeHead(upstream.status, outHeaders);
    res.end(upstreamText);
  };

  const server: Server = createServer((req, res) => {
    void forward(req, res).catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(502).end(String(err));
      else res.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    setBootId(bootId: string) {
      currentBootId = bootId;
    },
    setIsolation(isolation: IsolationCapability | undefined) {
      currentIsolation = isolation;
    },
    createCallsForRun(runId: string) {
      return createRequestsByRun.get(runId) ?? 0;
    },
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function seedOutboundHost(
  db: Db,
  opts: {
    hostKey: string;
    bootId: string;
    storeId: string;
    ownerGatewayId: string;
    mode: "wss" | "httpsPoll";
    effectiveOperations: string[];
    isolation?: IsolationCapability;
    includeObservation?: boolean;
  },
): Promise<{
  hostId: string;
  sessionId: string;
  observationId: string;
  privateKey: KeyObject;
  publicKey: string;
  lease: ActiveDeliveryLease;
}> {
  const hostId = randomUUID();
  const sessionId = randomUUID();
  const observationId = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60_000);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pubKey = publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64url");
  const attachmentId = opts.mode === "httpsPoll" ? null : randomUUID();

  const lease: ActiveDeliveryLease = {
    hostId,
    sessionId,
    generation: 1n,
    credentialGeneration: 1n,
    bootId: opts.bootId,
    storeId: opts.storeId,
    observationId,
    attachmentId,
    gatewayId: opts.ownerGatewayId,
    mode: opts.mode,
    successorPublicKey: pubKey,
    effectiveOperations: opts.effectiveOperations,
  };

  await db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(executionHosts).values({
      id: hostId,
      kind: "outbound",
      hostKey: opts.hostKey,
      displayName: `Outbound ${opts.mode} Host`,
      transport: { kind: "outbound" },
      capabilities: {
        dataPlane: {
          version: "execution-host-data-plane.v1",
          eventStream: true,
          asyncPrompt: true,
          runtimeObjects: true,
          limits: EXECUTION_HOST_CAPABILITY_LIMITS,
        },
        workspaceProtocol: [1],
        workspaceOutputVerification: 1,
        ...(opts.isolation ? { isolation: opts.isolation } : {}),
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "outbound",
          bootId: opts.bootId,
          storeId: opts.storeId,
          observationId,
          deliveryGeneration: "1",
          credentialGeneration: "1",
          sessionId,
          mode: opts.mode,
          effectiveProfileDigest: workspaceEvidenceDigest({
            generation: "1",
            mode: opts.mode,
            operations: [...opts.effectiveOperations].sort(),
          }),
          observedAt: now.toISOString(),
        },
      },
      readiness: "ready",
      lastBootId: opts.bootId,
      registeredAt: now,
      updatedAt: now,
    });
    await tx.insert(executionHostEnrollments).values({
      hostId,
      instanceId: randomUUID(),
      ownerUserId: null,
      storeId: opts.storeId,
      enrolledAt: now,
    });
    await tx.insert(executionHostCredentials).values({
      id: randomUUID(),
      hostId,
      generation: 1n,
      publicKey: pubKey,
      keyFingerprint: sha256Hex(pubKey),
      state: "active",
      createdAt: now,
    });
    if (opts.includeObservation !== false) {
      await tx.insert(executionHostObservations).values({
        hostId,
        observationId,
        observedAt: now,
        bootId: opts.bootId,
        ownerSlots: 2,
        descriptor: {
          source: "enrolled",
          supervisor: {
            release: "fixture",
            buildId: opts.isolation?.build ?? "fixture-matrix-v1",
            revision: "fixture",
          },
          backend: { id: "host", version: "1" },
          daemonEnvironment: { os: "darwin", version: "26.6.2", arch: "arm64" },
          executionEnvironment: {
            os: "darwin",
            version: "26.6.2",
            arch: "arm64",
          },
          supportedWireVersions: [1],
          negotiatedWireVersion: 1,
          capabilities: opts.effectiveOperations,
        },
      });
    }
    await tx.insert(executionHostDelivery).values({
      hostId,
      generation: 1n,
      credentialGeneration: 1n,
      sessionId,
      bootId: opts.bootId,
      gatewayId: opts.ownerGatewayId,
      mode: opts.mode,
      wireVersion: 1,
      effectiveOperations: opts.effectiveOperations,
      attemptId: randomUUID(),
      attemptDigest: "a".repeat(64),
      successorPublicKey: pubKey,
      attachmentId,
      pollNonce: null,
      expiresAt,
      lastContactAt: now,
      closedAt: null,
    });
  });

  return {
    hostId,
    sessionId,
    observationId,
    privateKey,
    publicKey: pubKey,
    lease,
  };
}

async function attachOutboundWssChannel(
  db: Db,
  server: Server,
  gateway: ReturnType<typeof createExecutionHostWssGateway>,
  opts: {
    hostId: string;
    bootId: string;
    storeId: string;
    effectiveOperations: string[];
    successorPublicKey: string;
    onCommand: (
      frame: ExecutionHostControlCommand,
      socket: WebSocket,
    ) => Promise<void>;
  },
) {
  await db
    .delete(executionHostSessionOffers)
    .where(eq(executionHostSessionOffers.hostId, opts.hostId));
  const offerId = randomUUID();
  const attemptId = randomUUID();
  const expiresAt = new Date(Date.now() + 60_000);

  await db.insert(executionHostSessionOffers).values({
    id: offerId,
    hostId: opts.hostId,
    credentialGeneration: 1n,
    attemptId,
    mode: "wss",
    hello: {
      wireVersion: 1,
      bootId: opts.bootId,
      storeId: opts.storeId,
      supportedWireVersions: [1],
      capabilities: opts.effectiveOperations,
      transportMode: "wss",
      successorPublicKey: opts.successorPublicKey,
    } as never,
    helloDigest: "a".repeat(64),
    wireVersion: 1,
    effectiveOperations: opts.effectiveOperations,
    expiresAt,
  });
  server.removeAllListeners("upgrade");
  server.on("upgrade", (req, connection, head) => {
    void gateway.upgrade(req, connection, head);
  });
  if (!server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  }
  const addr = server.address() as AddressInfo;
  const socket = new WebSocket(
    `ws://127.0.0.1:${addr.port}/api/execution-host/v1/channel`,
    EXECUTION_HOST_CONTROL_PROTOCOL,
    { headers: { authorization: `Bearer eho1.${offerId}` } },
  );

  socket.on("message", (raw) => {
    const frame = readWssCommand(JSON.parse(raw.toString()));

    void opts.onCommand(frame, socket);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const [offer] = await db
    .select()
    .from(executionHostSessionOffers)
    .where(eq(executionHostSessionOffers.id, offerId));

  if (!offer?.gatewayId || !offer.attachmentId) {
    throw new Error("Missing WSS offer attachment");
  }
  await db
    .update(executionHostDelivery)
    .set({
      gatewayId: offer.gatewayId,
      attachmentId: offer.attachmentId,
      attemptId,
      closedAt: null,
    })
    .where(eq(executionHostDelivery.hostId, opts.hostId));

  return socket;
}

async function seedOfflineAgentRunOnHost(
  database: StartedPostgresTestDb,
  fixture: Awaited<ReturnType<typeof seedOfflineAgentProject>>,
  captured: Awaited<
    ReturnType<Awaited<ReturnType<typeof seedOfflineAgentProject>>["preview"]>
  >,
  hostId: string,
) {
  if (!captured.isolationCapture) {
    throw new Error("Expected an admitted isolation preview");
  }
  const db = database.db as unknown as Db;
  const { agentId, projectId, taskId, selection, repo, userId } = fixture;
  const settings = await resolveAgentTaskLaunchSettings(
    db,
    captured.task,
    captured.project,
    selection,
  );
  const baseCommit = await resolveBaseCommit({
    projectRepoPath: repo,
    baseRef: settings.baseBranch,
  });
  const id = randomUUID();
  const runId = randomUUID();
  const requestedAt = new Date();
  const sourceRevision =
    captured.project.executionHostSourceRevision.toString();
  const digests = {
    payloadDigest: captured.metadataToken,
    settingsDigest: captured.metadataToken,
    inputDigest: captured.rawMetadata,
  };
  const owner = {
    id,
    projectId,
    taskId,
    principalKind: "session_user",
    principalId: userId,
    operation: "launch",
    requestKey: id,
    reservationLane: "ordinary",
    payloadDigest: digests.payloadDigest,
  } as const;
  const witness = taskIsolationWitness(captured.isolationCapture);
  const effective = await resolveEffectiveAgentDefinition(
    { agentId, projectId },
    db,
  );

  await db.transaction(async (tx) => {
    await declareStageDPlacementWriter(tx);
    await tx.insert(taskLaunchRequests).values({
      ...owner,
      state: "pending_source",
      stateVersion: 1n,
      policyVersion: 2,
      policyKind: "pinned",
      policyHostId: hostId,
      requestedAt,
      sourceDeadline: new Date(requestedAt.getTime() + 300_000),
      isolationCaptureVersion: 1,
      requestWitness: {
        metadataToken: captured.metadataToken,
        sourceRevision,
        isolation: witness,
      },
    });
    await tx
      .update(taskLaunchRequests)
      .set({
        state: "accepted",
        stateVersion: 2n,
        sourceWitness: {
          commit: baseCommit,
          hostId,
          sourceRevision,
          binding: null,
        },
      })
      .where(eq(taskLaunchRequests.id, id));
    await tx.insert(taskLaunchIntents).values({
      ...owner,
      isolationCaptureVersion: 1,
      actorUserId: userId,
      launchSource: "api",
      basis: { kind: "manual", userId },
      taskRevision: captured.task.revision,
      inputRevision: captured.task.qualificationInputRevision,
      inputDigest: digests.inputDigest,
      settingsDigest: digests.settingsDigest,
      inputSnapshot: {
        version: 2,
        projectId,
        taskId,
        number: 1,
        title: "Offline edit",
        prompt: "Edit the assigned file.",
        statementRevision: null,
        sourceVersion: null,
        target: settings.baseBranch,
        deliveryTarget: settings.targetBranch,
        clarifications: [],
      },
      settingsSnapshot: { ...settings, baseCommit },
      dueAt: requestedAt,
    });
    await tx
      .update(taskLaunchIntents)
      .set({
        state: "preparing",
        stateVersion: 2,
        leaseToken: randomUUID(),
        leaseExpiresAt: new Date(Date.now() + 30_000),
      })
      .where(eq(taskLaunchIntents.id, id));
    await tx.insert(runs).values({
      id: runId,
      createdByUserId: userId,
      projectId,
      taskId,
      taskLaunchIntentId: id,
      runKind: "agent",
      agentId,
      agentKind: "code_delivery",
      agentWorkspace: "worktree",
      status: "Pending",
      flowVersion: "fixture",
      isolationCaptureVersion: 1,
      executionPolicy: settings.executionPolicy,
      sourceAgentId: agentId,
      launchedAt: requestedAt,
      activitySortAt: requestedAt,
      activityTimestampProvenance: "launch",
      agentActivitySnapshot: buildAgentActivitySnapshot(agentId, effective),
      taskAdmissionSnapshot: {
        version: 2,
        policyVersion: 2,
        mode: "manual",
        basis: "manual",
        intentId: id,
        inputRevision: captured.task.qualificationInputRevision,
        evidenceTarget: settings.baseBranch,
        evidenceSha: baseCommit,
        qualificationId: null,
        qualificationRevision: null,
        parent: null,
      },
    });
  });

  return { runId, intentId: id, baseCommit };
}

async function seedLegacyRunForHost(
  db: Db,
  opts: {
    projectId: string;
    userId: string;
    hostId: string;
    hostKey: string;
    runnerId: string;
    directTransport: ReturnType<typeof createLocalDirectTransport>;
    workspaceDir: string;
    projectSlug: string;
  },
) {
  const runId = randomUUID();
  const permissivePolicy: EffectiveIsolationPolicy = {
    version: 1,
    workspace: "worktree",
    network: "public",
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
      cpuMillicores: 1000,
      processes: 16,
    },
  };

  await db
    .insert(platformRuntimeSettings)
    .values({ id: "singleton" })
    .onConflictDoNothing();
  await mkdir(opts.workspaceDir, { recursive: true });
  await db.insert(runs).values({
    id: runId,
    projectId: opts.projectId,
    createdByUserId: opts.userId,
    runKind: "flow",
    status: "Running",
    currentStepId: "legacy",
    flowVersion: "legacy-fixture",
    flowRevision: "manual",
    isolationCaptureVersion: 1,
    isolationDecisions: {
      workspace: null,
      slots: [
        {
          version: 1,
          slot: "default",
          runnerId: opts.runnerId,
          required: false,
          policy: permissivePolicy,
          policyDigest: isolationPolicyDigest(permissivePolicy),
          sourceRevisions: {
            platform: 0,
            project: { id: opts.projectId, revision: 0 },
            runner: { id: opts.runnerId, revision: 0 },
            authorityDigest: "b".repeat(64),
          },
        },
      ],
    },
  });
  const assignment = await db.transaction((tx) =>
    mintAssignment(tx, { runId, hostId: opts.hostId, reason: "launch" }),
  );
  const { executionWorkspaceId } = await opts.directTransport.adoptWorkspace(
    buildEnvelope({
      commandId: randomUUID(),
      kind: "workspace.adopt",
      hostKey: opts.hostKey,
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      payload: {
        runId,
        projectSlug: opts.projectSlug,
        kind: "directory",
        path: opts.workspaceDir,
      },
    }),
  );
  const [boundAssignment] = await db
    .update(executionAssignments)
    .set({ executionWorkspaceId })
    .where(eq(executionAssignments.id, assignment.id))
    .returning();
  const wsRowId = randomUUID();
  const inputDigest = workspaceEvidenceDigest([]);

  await db.insert(workspaces).values({
    id: wsRowId,
    runId,
    projectId: opts.projectId,
    branch: "main",
    ownershipKind: "host_owned",
    executionHostId: opts.hostId,
    executionWorkspaceId: null,
    workspaceGeneration: 1,
    workspaceMaterializationGeneration: null,
    preparationAssignmentId: assignment.id,
    workspaceInputDigest: inputDigest,
  });
  await db.insert(workspaceInputCaptures).values({
    workspaceId: wsRowId,
    files: [],
    contentDigest: inputDigest,
    originUserId: opts.userId,
  });
  await db
    .update(workspaces)
    .set({
      executionWorkspaceId,
      workspaceMaterializationGeneration: 1,
    })
    .where(eq(workspaces.id, wsRowId));
  await db.insert(runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    runnerId: opts.runnerId,
  });
  const nodeAttemptId = randomUUID();

  await db.insert(nodeAttempts).values({
    id: nodeAttemptId,
    runId,
    nodeId: "legacy",
    nodeType: "ai_coding",
    status: "Running",
    executionAssignmentId: boundAssignment.id,
    actionPromptOrdinal: 0,
  });

  return {
    runId,
    assignment: boundAssignment,
    executionWorkspaceId,
    nodeAttemptId,
  };
}

async function seedOutboundProtectedRun(
  db: Db,
  opts: {
    projectId: string;
    userId: string;
    hostId: string;
    hostKey: string;
    bootId: string;
    storeId: string;
    runnerId: string;
    capabilityDigest: string;
    workspaceDir: string;
  },
) {
  const now = new Date();
  const runId = randomUUID();
  const commandId = asCommandId(randomUUID());
  const workspaceId = asExecutionWorkspaceId(
    `ws_${randomUUID().replaceAll("-", "")}`,
  );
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
      memoryBytes: 1_073_741_824,
      cpuMillicores: 1000,
      processes: 16,
    },
  };
  const policyDigest = isolationPolicyDigest(policy);
  const authorityDigest = "b".repeat(64);
  const slots = [
    {
      version: 1,
      slot: "default",
      runnerId: opts.runnerId,
      required: true,
      policy,
      policyDigest,
      sourceRevisions: {
        platform: 0,
        project: { id: opts.projectId, revision: 1 },
        runner: { id: opts.runnerId, revision: 0 },
        authorityDigest,
      },
    },
  ] as const;

  await db
    .insert(platformRuntimeSettings)
    .values({ id: "singleton" })
    .onConflictDoNothing();
  await db
    .update(platformRuntimeSettings)
    .set({ isolationAdmissionState: "active" });
  await db
    .update(projects)
    .set({ isolationRevision: 1n, isolationPolicy: { required: true } })
    .where(eq(projects.id, opts.projectId));

  await mkdir(opts.workspaceDir, { recursive: true });
  await db.insert(runs).values({
    id: runId,
    projectId: opts.projectId,
    createdByUserId: opts.userId,
    runKind: "agent",
    agentKind: "code_delivery",
    agentWorkspace: "worktree",
    status: "Running",
    flowVersion: "fixture",
    flowRevision: "manual",
    isolationCaptureVersion: 1,
    isolationDecisions: { workspace: null, slots: [...slots] },
  });
  const assignment = await db.transaction((tx) =>
    mintAssignment(tx, { runId, hostId: opts.hostId, reason: "launch" }),
  );
  const assignmentId = asAssignmentId(assignment.id);

  await db
    .update(executionAssignments)
    .set({ executionWorkspaceId: workspaceId })
    .where(eq(executionAssignments.id, assignmentId));
  const wsRowId = randomUUID();
  const inputDigest = workspaceEvidenceDigest([]);

  await db.insert(workspaces).values({
    id: wsRowId,
    runId,
    projectId: opts.projectId,
    branch: "fixture",
    ownershipKind: "host_owned",
    executionHostId: opts.hostId,
    executionWorkspaceId: null,
    workspaceGeneration: 1,
    workspaceMaterializationGeneration: null,
    preparationAssignmentId: assignmentId,
    workspaceInputDigest: inputDigest,
  });
  await db.insert(workspaceInputCaptures).values({
    workspaceId: wsRowId,
    files: [],
    contentDigest: inputDigest,
    originUserId: opts.userId,
  });
  await db
    .update(workspaces)
    .set({
      executionWorkspaceId: workspaceId,
      workspaceMaterializationGeneration: 1,
    })
    .where(eq(workspaces.id, wsRowId));
  const isolationIntent = {
    version: 1,
    owner: {
      kind: "acp_session",
      commandId,
      runId,
      assignmentId,
      assignmentEpoch: assignment.epoch,
      slot: "default",
    },
    target: {
      hostKey: opts.hostKey,
      bootId: opts.bootId,
      storeId: opts.storeId,
      capabilityDigest: opts.capabilityDigest,
      workspace: { id: workspaceId, generation: 1 },
    },
    policy,
    policyDigest,
    authorityDigest,
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  } as const;

  const envelope = {
    command: {
      id: commandId,
      kind: "session.create",
      issuedAt: now.toISOString(),
    },
    fence: {
      hostKey: opts.hostKey,
      runId,
      assignmentId,
      assignmentEpoch: assignment.epoch,
    },
    payload: {
      stepId: "agent",
      sessionName: "default",
      executionWorkspaceId: workspaceId,
      executor: { agent: "codex", model: "fixture" },
      isolationIntent,
    },
  } as const;

  await db.transaction(async (tx) => {
    const [command] = await tx
      .insert(executionCommands)
      .values({
        id: commandId,
        runId,
        executionAssignmentId: assignmentId,
        executionHostId: opts.hostId,
        assignmentEpoch: assignment.epoch,
        kind: "session.create",
        maxAttempts: 3,
        createdAt: now,
        state: "delivering",
        attempts: 1,
        payload: redactPayload("session.create", envelope.payload),
        createIntent: storeCreateIntent({
          envelope,
          generation: 0,
          supersedesCommandId: null,
          sessionFallback: false,
          owner: {
            variant: "agent",
            turnId: assignmentId,
            promptOrdinal: 0,
          },
        }),
      })
      .returning();

    await persistSessionIsolation(tx as unknown as Db, command);
  });

  const demand: Pick<
    PlacementDemand,
    "isolation" | "runnerIds" | "sessionRunners"
  > = {
    isolation: { workspace: null, slots: [...slots] },
    runnerIds: [opts.runnerId],
    sessionRunners: { default: opts.runnerId },
  };

  return { runId, assignment, commandId, workspaceId, envelope, demand };
}

describe("IT-EDGE-ISO-16 4-transport × 4-variation delivery matrix", () => {
  it.each([
    { transport: "local_direct", variation: "boot" },
    { transport: "local_direct", variation: "driver" },
    { transport: "local_direct", variation: "method_token" },
    { transport: "local_direct", variation: "lease" },
    { transport: "addressed_direct", variation: "boot" },
    { transport: "addressed_direct", variation: "driver" },
    { transport: "addressed_direct", variation: "method_token" },
    { transport: "addressed_direct", variation: "lease" },
    { transport: "wss", variation: "boot" },
    { transport: "wss", variation: "driver" },
    { transport: "wss", variation: "method_token" },
    { transport: "wss", variation: "lease" },
    { transport: "https_poll", variation: "boot" },
    { transport: "https_poll", variation: "driver" },
    { transport: "https_poll", variation: "method_token" },
    { transport: "https_poll", variation: "lease" },
  ] as const)(
    "IT-EDGE-ISO-16 refuses protected dispatch on $transport when $variation varies between selection and effect while a legacy control succeeds",
    async ({ transport, variation }) => {
      const db = sharedDatabase.db as unknown as Db;
      const root = await mkdtempReal(`iso16-${transport}-${variation}-`);
      const supervisors: RealSupervisor[] = [];
      let forwarder:
        Awaited<ReturnType<typeof startCapabilityForwarder>> | undefined;
      let primaryForwarder:
        Awaited<ReturnType<typeof startCapabilityForwarder>> | undefined;
      let gateway: ReturnType<typeof createExecutionHostWssGateway> | undefined;
      let socket: WebSocket | undefined;
      const httpServer = createServer((_req, res) => res.writeHead(404).end());
      const pollAbort = new AbortController();
      let pollTask: Promise<void> | undefined;

      try {
        vi.stubEnv("DB_URL", sharedDatabase.databaseUrl);
        vi.stubEnv("AUTH_URL", "https://maister.example.test");

        if (transport === "local_direct" || transport === "addressed_direct") {
          const fixture = await seedOfflineAgentProject(sharedDatabase, root);
          const { projectId, runnerId, userId, repo } = fixture;

          await writeFile(join(repo, "README.md"), "matrix fixture\n");
          await git(repo, "add", "--", "README.md");
          await git(repo, "commit", "-qm", "matrix commit");
          await db
            .insert(platformRuntimeSettings)
            .values({ id: "singleton" })
            .onConflictDoNothing();

          const targetSup = await startRealSupervisor({
            env: {
              MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({
                [projectId]: repo,
              }),
            },
            fixtureAdapters: ["codex", "claude"],
          });

          supervisors.push(targetSup);
          const targetId = await readSupervisorIdentity(targetSup.url);
          const initialIsolation = makeDirectIsolationCapability(targetId);

          forwarder = await startCapabilityForwarder(targetSup.url, {
            ...targetId,
            isolation: initialIsolation,
          });

          if (transport === "local_direct") {
            vi.stubEnv("MAISTER_SUPERVISOR_URL", forwarder.url);
            vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", targetId.hostKey);
            vi.stubEnv(
              "MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS",
              "2",
            );
          } else {
            const primarySup = await startRealSupervisor({
              env: { MAISTER_WORKSPACE_REPOSITORIES: "{}" },
              fixtureAdapters: ["codex"],
            });

            supervisors.push(primarySup);
            const primaryId = await readSupervisorIdentity(primarySup.url);

            primaryForwarder = await startCapabilityForwarder(primarySup.url, {
              ...primaryId,
              isolation: makeDirectIsolationCapability(primaryId),
            });
            vi.stubEnv("MAISTER_SUPERVISOR_URL", primaryForwarder.url);
            vi.stubEnv(
              "MAISTER_SELECTED_EXECUTION_HOST_KEY",
              primaryId.hostKey,
            );
            vi.stubEnv(
              "MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS",
              "2",
            );
            vi.stubEnv(
              "MAISTER_ADDITIONAL_EXECUTION_HOSTS",
              JSON.stringify([
                {
                  url: forwarder.url,
                  hostKey: targetId.hostKey,
                  displayName: "Addressed Direct Peer B",
                  maxConcurrentRuns: 2,
                  projectIds: [projectId],
                },
              ]),
            );
            const regPrimary = await ensurePrimaryExecutionDataPlane({
              db,
              refreshDirectRunners: false,
            });

            expect(regPrimary.status).toBe("registered");
          }

          const regTarget =
            transport === "local_direct"
              ? await ensurePrimaryExecutionDataPlane({
                  db,
                  refreshDirectRunners: false,
                })
              : await ensureAdditionalExecutionDataPlane(
                  configuredAdditionalExecutionEndpoints()[0],
                  { db, refreshDirectRunners: false },
                );

          if (regTarget.status !== "registered") {
            throw new Error(
              `Target host registration failed: ${regTarget.status}`,
            );
          }
          const hostRow = regTarget.host;

          expect(hostRow.capabilities.isolation).toEqual(initialIsolation);

          const directTarget = createLocalDirectTransport({
            endpoint: { url: forwarder.url, hostKey: targetId.hostKey },
          });
          // Seed pre-isolation legacy control BEFORE activating isolationAdmissionState = 'active'.
          const legacy = await seedLegacyRunForHost(db, {
            projectId,
            userId,
            hostId: hostRow.id,
            hostKey: targetId.hostKey,
            runnerId,
            directTransport: directTarget,
            workspaceDir: join(
              targetSup.runtimeRoot,
              "workspaces",
              `legacy-${randomUUID()}`,
            ),
            projectSlug: projectId,
          });

          await db
            .update(platformRuntimeSettings)
            .set({ isolationAdmissionState: "active" });
          await db
            .update(projects)
            .set({
              isolationRevision: 1n,
              isolationPolicy: { required: true, network: "none" },
            })
            .where(eq(projects.id, projectId));

          const [runner] = await db
            .select()
            .from(platformAcpRunners)
            .where(eq(platformAcpRunners.id, runnerId));
          const captured = await fixture.preview();
          const {
            runId: protectedRunId,
            intentId,
            baseCommit,
          } = await seedOfflineAgentRunOnHost(
            sharedDatabase,
            fixture,
            captured,
            hostRow.id,
          );
          const [seededHost] = await db
            .select()
            .from(executionHosts)
            .where(eq(executionHosts.id, hostRow.id));
          const directRunners = {
            checkedAt: new Date().toISOString(),
            revisions: { [runnerId]: projectRunnerRevision(runner) },
          };

          await db.transaction(async (tx) => {
            await declareStageDHostRegistryWriter(tx);
            await tx
              .update(executionHosts)
              .set({
                capabilities: {
                  ...seededHost.capabilities,
                  directProjectRunners: directRunners,
                },
              })
              .where(eq(executionHosts.id, hostRow.id));
          });

          const [refreshedHost] = await db
            .select()
            .from(executionHosts)
            .where(eq(executionHosts.id, hostRow.id));
          const assignment = await db.transaction(async (tx) => {
            await declareStageDPlacementWriter(tx);

            return mintAssignment(tx, {
              runId: protectedRunId,
              hostId: hostRow.id,
              reason: "launch",
            });
          });

          const wsDir = join(
            targetSup.runtimeRoot,
            "workspaces",
            protectedRunId,
          );

          await mkdir(wsDir, { recursive: true });
          const adopted = await directTarget.adoptWorkspace(
            buildEnvelope({
              commandId: randomUUID(),
              kind: "workspace.adopt",
              hostKey: targetId.hostKey,
              runId: protectedRunId,
              assignmentId: assignment.id,
              assignmentEpoch: assignment.epoch,
              payload: {
                runId: protectedRunId,
                projectSlug: projectId,
                kind: "directory",
                path: wsDir,
              },
            }),
          );
          const wsRowId = randomUUID();
          const inputDigest = workspaceEvidenceDigest([]);

          await db.insert(workspaces).values({
            id: wsRowId,
            runId: protectedRunId,
            projectId,
            branch: "fixture",
            baseCommit,
            ownershipKind: "host_owned",
            executionHostId: hostRow.id,
            executionWorkspaceId: null,
            workspaceGeneration: 1,
            workspaceMaterializationGeneration: null,
            preparationAssignmentId: assignment.id,
            workspaceInputDigest: inputDigest,
          });
          await db.insert(workspaceInputCaptures).values({
            workspaceId: wsRowId,
            files: [],
            contentDigest: inputDigest,
            originUserId: userId,
          });
          await db
            .update(executionAssignments)
            .set({ executionWorkspaceId: adopted.executionWorkspaceId })
            .where(eq(executionAssignments.id, assignment.id));
          await db
            .update(workspaces)
            .set({ executionWorkspaceId: adopted.executionWorkspaceId })
            .where(eq(workspaces.id, wsRowId));
          await db.insert(executionCommands).values({
            id: randomUUID(),
            runId: protectedRunId,
            executionAssignmentId: assignment.id,
            executionHostId: hostRow.id,
            assignmentEpoch: assignment.epoch,
            kind: "workspace.materialize",
            targetSessionId: adopted.executionWorkspaceId,
            state: "succeeded",
            maxAttempts: 3,
            completedAt: new Date(),
            payload: {
              generation: 1,
              manifestDigest: inputDigest,
              objects: [],
            },
            result: {
              generation: 1,
              inputGeneration: 1,
              manifestDigest: inputDigest,
            },
          });
          await db
            .update(workspaces)
            .set({ workspaceMaterializationGeneration: 1 })
            .where(eq(workspaces.id, wsRowId));
          await db.transaction(async (tx) => {
            await declareStageDPlacementWriter(tx);
            await tx.insert(taskLaunchHostReservations).values({
              intentId,
              runId: protectedRunId,
              hostId: hostRow.id,
              pool: "agent",
              state: "provisional",
              witness: {},
            });
            await tx
              .update(taskLaunchIntents)
              .set({
                preparationIdentity: {
                  version: 4,
                  kind: "agent",
                  workspace: "worktree",
                  runId: protectedRunId,
                  taskAttemptNumber: 1,
                  executionHostId: hostRow.id,
                  parentRepoPath: null,
                  worktreePath: null,
                  runtimePath: null,
                  branch: "fixture",
                  baseCommit,
                  resourceId: workspaceEvidenceDigest([
                    projectId,
                    hostRow.id,
                    protectedRunId,
                  ]),
                  incarnationId: randomUUID(),
                  inputDigest: captured.rawMetadata,
                  settingsDigest: captured.metadataToken,
                },
                preparationPhase: "reserved",
              })
              .where(eq(taskLaunchIntents.id, intentId));
            for (const preparationPhase of [
              "checkout_ready",
              "materializing",
              "materialized",
            ] as const) {
              await tx
                .update(taskLaunchIntents)
                .set({ preparationPhase })
                .where(eq(taskLaunchIntents.id, intentId));
            }
            const [boundProtectedAssignment] = await tx
              .select()
              .from(executionAssignments)
              .where(eq(executionAssignments.id, assignment.id));

            await transferTaskLaunchHostReservation(
              tx,
              boundProtectedAssignment,
            );
            await tx
              .update(taskLaunchIntents)
              .set({
                preparationPhase: "run_bound",
                state: "run_bound",
                stateVersion: 3,
                runId: protectedRunId,
                originalRunId: protectedRunId,
                leaseToken: null,
                leaseExpiresAt: null,
              })
              .where(eq(taskLaunchIntents.id, intentId));
            await tx
              .update(runs)
              .set({ status: "Running" })
              .where(eq(runs.id, protectedRunId));
          });
          const runSessionId = randomUUID();
          const [snapshotHost] = await db
            .select()
            .from(executionHosts)
            .where(eq(executionHosts.id, hostRow.id));

          await db.insert(runSessions).values({
            id: runSessionId,
            runId: protectedRunId,
            sessionName: "default",
            runnerId,
          });
          await db.insert(agentTurns).values({
            id: assignment.id,
            runId: protectedRunId,
            runSessionId,
            ordinal: 0,
            variant: "initial",
            logicalKey: "initial",
            prompt: "matrix",
            state: "claimed",
            executionAssignmentId: assignment.id,
            assignmentEpoch: assignment.epoch,
          });
          await db
            .update(platformRuntimeSettings)
            .set({ isolationAdmissionState: "active" });
          await db
            .update(projects)
            .set({
              isolationRevision: 1n,
              isolationPolicy: { required: true, network: "none" },
            })
            .where(eq(projects.id, projectId));

          const selectionDemand: PlacementDemand = {
            projectId,
            runnerIds: [runnerId],
            isolation: captured.isolationCapture,
          };

          expect(
            await evaluateOperationDemand(
              db,
              snapshotHost,
              null,
              selectionDemand,
            ),
          ).toMatchObject({ reason: null });
          expect(
            await readOfflineAdmission(db, {
              ...assignment,
              executionWorkspaceId: adopted.executionWorkspaceId,
            }),
          ).toMatchObject({ slot: { required: true } });

          // Build the exact agent payload for createOwnedSession.
          const [runnerRow] = await db
            .select()
            .from(platformAcpRunners)
            .where(eq(platformAcpRunners.id, runnerId));
          const snapshot = snapshotRunner(runnerCatalogEntry(runnerRow));
          const payload: Omit<
            CreateSessionPayload,
            "executionWorkspaceId" | "isolationIntent"
          > = {
            stepId: "agent",
            sessionName: "default",
            runner: runnerSupervisorInput({ snapshot }),
            executor: runnerExecutorInput(snapshot),
          };
          const [boundAssignment] = await db
            .select()
            .from(executionAssignments)
            .where(eq(executionAssignments.id, assignment.id));

          const client = await createExecutionHosts({ db }).forAssignment(
            boundAssignment,
          );
          const owner = {
            variant: "agent" as const,
            turnId: boundAssignment.id,
            promptOrdinal: 0,
          };

          const mutateBetweenSelectionAndEffect = async () => {
            if (variation === "boot") {
              const newBoot = randomUUID();

              forwarder!.setBootId(newBoot);
              forwarder!.setIsolation(undefined);
              await (transport === "local_direct"
                ? ensurePrimaryExecutionDataPlane({
                    db,
                    refreshDirectRunners: false,
                  })
                : ensureAdditionalExecutionDataPlane(
                    configuredAdditionalExecutionEndpoints()[0],
                    { db, refreshDirectRunners: false },
                  ));
            } else if (variation === "driver") {
              forwarder!.setIsolation(
                makeDirectIsolationCapability({
                  ...targetId,
                  os: "linux",
                  driver: "linux_bwrap",
                  network: "public",
                }),
              );
              await (transport === "local_direct"
                ? ensurePrimaryExecutionDataPlane({
                    db,
                    refreshDirectRunners: false,
                  })
                : ensureAdditionalExecutionDataPlane(
                    configuredAdditionalExecutionEndpoints()[0],
                    { db, refreshDirectRunners: false },
                  ));
            } else if (variation === "method_token") {
              forwarder!.setIsolation(undefined);
              await (transport === "local_direct"
                ? ensurePrimaryExecutionDataPlane({
                    db,
                    refreshDirectRunners: false,
                  })
                : ensureAdditionalExecutionDataPlane(
                    configuredAdditionalExecutionEndpoints()[0],
                    { db, refreshDirectRunners: false },
                  ));
            } else {
              const [currentHost] = await db
                .select()
                .from(executionHosts)
                .where(eq(executionHosts.id, hostRow.id));

              await db.transaction(async (tx) => {
                await declareStageDHostRegistryWriter(tx);
                await tx
                  .update(executionHosts)
                  .set({
                    capabilities: {
                      ...currentHost.capabilities,
                      capabilityEvidence: {
                        evidenceVersion: 1,
                        sourceMode: "direct",
                        bootId: targetId.bootId,
                        storeId: targetId.storeId,
                        observedAt: new Date(
                          Date.now() -
                            DIRECT_CAPABILITY_EVIDENCE_MAX_AGE_MS -
                            60_000,
                        ).toISOString(),
                      },
                    },
                  })
                  .where(eq(executionHosts.id, hostRow.id));
              });
            }
          };

          let caught: unknown;

          try {
            await client.createOwnedSession(owner, async () => payload, {
              onAdmitted: mutateBetweenSelectionAndEffect,
            });
          } catch (error) {
            caught = error;
          }
          expect(caught).toMatchObject({
            code: "PRECONDITION",
            details: { reason: "isolation_unavailable" },
          });
          expect(forwarder.createCallsForRun(protectedRunId)).toBe(0);
          expect(await directTarget.listSessionsForRun(protectedRunId)).toEqual(
            [],
          );

          const [afterMutationHost] = await db
            .select()
            .from(executionHosts)
            .where(eq(executionHosts.id, refreshedHost.id));

          expect(
            await evaluateOperationDemand(
              db,
              afterMutationHost,
              null,
              selectionDemand,
            ),
          ).toMatchObject({ reason: "isolation_unavailable" });

          if (variation === "method_token") {
            const sampleEnvelope = {
              command: {
                id: asCommandId(randomUUID()),
                kind: "session.create" as const,
                issuedAt: new Date().toISOString(),
              },
              fence: {
                hostKey: targetId.hostKey,
                runId: protectedRunId,
                assignmentId: asAssignmentId(boundAssignment.id),
                assignmentEpoch: boundAssignment.epoch,
              },
              payload: {
                stepId: "agent",
                executionWorkspaceId: adopted.executionWorkspaceId,
                executor: { agent: "codex", model: "fixture" },
              },
            };

            expect(
              permitsExecutionHostControl(
                ["createSession", "capabilities", CAPABILITY_PROFILE_V2],
                {
                  operation: "createSession",
                  arguments: [
                    {
                      ...sampleEnvelope,
                      payload: {
                        ...sampleEnvelope.payload,
                        isolationIntent: {},
                      },
                    },
                  ],
                },
              ),
            ).toBe(false);
            expect(
              permitsExecutionHostControl(
                ["createSession", "capabilities", CAPABILITY_PROFILE_V2],
                {
                  operation: "createSession",
                  arguments: [sampleEnvelope],
                },
              ),
            ).toBe(true);
          }

          // Permitted legacy control on the exact same mutated host must still run and succeed!
          const legacyClient = await createExecutionHosts({ db }).forAssignment(
            legacy.assignment,
          );
          const legacySession = await legacyClient.createSession({
            stepId: "legacy",
            executor: { agent: "claude", model: "fixture" },
          });

          expect(legacySession.sessionId).toBeTruthy();
          expect(forwarder.createCallsForRun(legacy.runId)).toBe(1);
          expect(
            await directTarget.listSessionsForRun(legacy.runId),
          ).toHaveLength(1);
        } else {
          // Outbound transports: wss or https_poll
          const mode = transport === "wss" ? "wss" : "httpsPoll";
          const fixture = await seedOfflineAgentProject(sharedDatabase, root);
          const { projectId, runnerId, userId, repo } = fixture;

          await writeFile(join(repo, "README.md"), "outbound matrix fixture\n");
          await git(repo, "add", "--", "README.md");
          await git(repo, "commit", "-qm", "outbound matrix commit");

          const supB = await startRealSupervisor({
            env: {
              MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({
                [projectId]: repo,
              }),
            },
            fixtureAdapters: ["codex", "claude"],
          });

          supervisors.push(supB);
          const idB = await readSupervisorIdentity(supB.url);
          const directB = createLocalDirectTransport({
            endpoint: { url: supB.url, hostKey: idB.hostKey },
          });

          gateway = createExecutionHostWssGateway(db);
          registerApplicationLifecycle({
            quiesce: () => undefined,
            drain: async () => undefined,
            outboundExecutionHostTransport: (id) =>
              createOutboundExecutionHostTransport(id, gateway!),
          });

          const effectiveOperations = [
            ...new Set([
              ...executionHostWssOperations,
              ...workloadTokens,
              connectorCapabilities.slots,
              CAPABILITY_PROFILE_V2,
              EXECUTION_ISOLATION,
              ...(mode === "httpsPoll"
                ? [
                    connectorCapabilities.ledger,
                    connectorCapabilities.events,
                    connectorCapabilities.read,
                    connectorCapabilities.upload,
                  ]
                : []),
            ]),
          ];
          const isolation = makeDirectIsolationCapability(idB);
          const seeded = await seedOutboundHost(db, {
            hostKey: idB.hostKey,
            bootId: idB.bootId,
            storeId: idB.storeId,
            ownerGatewayId: randomUUID(),
            mode,
            effectiveOperations,
            isolation,
          });

          await db
            .update(projects)
            .set({ repoUrl: "https://example.test/remote/matrix.git" })
            .where(eq(projects.id, projectId));
          const [projectRow] = await db
            .select()
            .from(projects)
            .where(eq(projects.id, projectId));

          await db.insert(executionHostProjectGrants).values({
            hostId: seeded.hostId,
            projectId,
            revision: 1n,
            approvedByUserId: userId,
            approvedAt: new Date(),
            repositoryId: projectId,
            sourceRevision: projectRow.executionHostSourceRevision.toString(),
            bindingDigest: bindingDigest(projectRow, seeded.hostId, null),
            appliedAt: new Date(),
            bindingAckGeneration: 1n,
            bindingAckAction: "install",
          });
          const [runnerRow] = await db
            .select()
            .from(platformAcpRunners)
            .where(eq(platformAcpRunners.id, runnerId));

          await db.insert(executionHostProjectReadiness).values({
            hostId: seeded.hostId,
            projectId,
            runnerId,
            grantRevision: 1n,
            runnerRevision: projectRunnerRevision(runnerRow),
            runnerSmokeProfileDigest: projectRunnerSmokeDigest(runnerRow),
            observationId: seeded.observationId,
            effectiveProfileDigest: workspaceEvidenceDigest({
              generation: "1",
              mode,
              operations: [...effectiveOperations].sort(),
            }),
            reason: null,
            checkedAt: new Date(),
            expiresAt: new Date(Date.now() + 180_000),
          });

          const outboundTransport = createOutboundExecutionHostTransport(
            seeded.hostId,
            gateway,
          );

          const startOutboundChannel = async (
            channelSessionId: string,
            channelGeneration: string,
            channelKey: KeyObject,
            channelPublicKey: string,
            channelOps: string[],
          ) => {
            const handleCommand = async (
              frame: ExecutionHostControlCommand,
            ) => {
              if (frame.payload.operation === "createSession") {
                const [env] = frame.payload.arguments;
                const body = await directB.createSession(env as never);
                const replyFrame = {
                  kind: "reply" as const,
                  sessionId: channelSessionId,
                  generation: channelGeneration,
                  correlationId: frame.correlationId,
                  payload: {
                    operation: "createSession" as const,
                    result: { status: 201, body },
                  },
                };

                if (socket) socket.send(JSON.stringify(replyFrame));
                else {
                  const send = {
                    sessionId: channelSessionId,
                    generation: channelGeneration,
                    frames: [replyFrame],
                  };

                  await acceptHttpsFrames(
                    db,
                    deliveryAuthorization(
                      send,
                      "send",
                      Date.now(),
                      send,
                      channelKey,
                    ),
                    send,
                  );
                }
              }
            };

            if (mode === "wss") {
              socket?.terminate();
              socket = await attachOutboundWssChannel(
                db,
                httpServer,
                gateway!,
                {
                  hostId: seeded.hostId,
                  bootId: idB.bootId,
                  storeId: idB.storeId,
                  effectiveOperations: channelOps,
                  successorPublicKey: channelPublicKey,
                  onCommand: (frame) => handleCommand(frame),
                },
              );
            } else {
              pollTask = (async () => {
                let prevNonce: string | undefined;

                while (!pollAbort.signal.aborted) {
                  const pollNonce = randomUUID();
                  const pollBody = {
                    sessionId: channelSessionId,
                    generation: channelGeneration,
                    pollNonce,
                    ...(prevNonce ? { previousPollNonce: prevNonce } : {}),
                  };

                  try {
                    const { frames } = await receiveHttpsFrames(
                      db,
                      deliveryAuthorization(
                        pollBody,
                        "receive",
                        Date.now(),
                        pollBody,
                        channelKey,
                      ),
                      pollBody,
                      pollAbort.signal,
                    );

                    prevNonce = pollNonce;
                    for (const frame of frames) {
                      if (frame.kind === "command") {
                        await handleCommand(frame);
                      }
                    }
                  } catch {
                    if (pollAbort.signal.aborted) break;
                    await new Promise((r) => setTimeout(r, 25));
                  }
                }
              })();
            }
          };

          await startOutboundChannel(
            seeded.sessionId,
            "1",
            seeded.privateKey,
            seeded.publicKey,
            effectiveOperations,
          );

          // Seed the pre-isolation legacy control BEFORE seedOutboundProtectedRun flips isolationAdmissionState to 'active'.
          const legacy = await seedLegacyRunForHost(db, {
            projectId,
            userId,
            hostId: seeded.hostId,
            hostKey: idB.hostKey,
            runnerId,
            directTransport: directB,
            workspaceDir: join(
              supB.runtimeRoot,
              "workspaces",
              `legacy-${randomUUID()}`,
            ),
            projectSlug: projectId,
          });

          const protectedRun = await seedOutboundProtectedRun(db, {
            projectId,
            userId,
            hostId: seeded.hostId,
            hostKey: idB.hostKey,
            bootId: idB.bootId,
            storeId: idB.storeId,
            runnerId,
            capabilityDigest: workspaceEvidenceDigest(isolation),
            workspaceDir: join(
              supB.runtimeRoot,
              "workspaces",
              `prot-${randomUUID()}`,
            ),
          });

          const [hostBefore] = await db
            .select()
            .from(executionHosts)
            .where(eq(executionHosts.id, seeded.hostId));

          expect(
            await evaluateOperationDemand(db, hostBefore, seeded.lease, {
              ...protectedRun.demand,
              projectId,
            }),
          ).toMatchObject({ reason: null });

          // Mutate between selection and effect.
          if (variation === "boot") {
            const newBootId = randomUUID();

            await db.transaction(async (tx) => {
              await declareStageDHostRegistryWriter(tx);
              await tx
                .update(executionHosts)
                .set({ lastBootId: newBootId })
                .where(eq(executionHosts.id, seeded.hostId));
            });
            await db
              .update(executionHostDelivery)
              .set({ bootId: newBootId })
              .where(eq(executionHostDelivery.hostId, seeded.hostId));

            await expect(
              assertRetainedProjectDemand(
                db,
                protectedRun.runId,
                seeded.hostId,
                undefined,
                {
                  isFirstEffect: true,
                },
              ),
            ).rejects.toMatchObject({
              code: "EXECUTOR_UNAVAILABLE",
              details: { reason: "isolation_unavailable" },
            });
            const [genRow] = await db
              .select({ generation: executionHostDelivery.generation })
              .from(executionHostDelivery)
              .where(eq(executionHostDelivery.hostId, seeded.hostId));

            if (genRow) {
              await db
                .update(executionHostProjectGrants)
                .set({ bindingAckGeneration: genRow.generation })
                .where(eq(executionHostProjectGrants.hostId, seeded.hostId));
            }
          } else if (variation === "driver") {
            const incompatibleIsolation = makeDirectIsolationCapability({
              ...idB,
              os: "linux",
              driver: "linux_bwrap",
            });
            const refresh = await applyOutboundCapabilityRefresh(
              db,
              seeded.lease,
              {
                dataPlaneVersion: "execution-host-data-plane.v1",
                hostKey: idB.hostKey,
                bootId: idB.bootId,
                storeId: idB.storeId,
                eventStream: true,
                asyncPrompt: true,
                runtimeObjects: true,
                limits: EXECUTION_HOST_CAPABILITY_LIMITS,
                isolation: incompatibleIsolation,
              },
            );

            expect(refresh).toMatchObject({ applied: true });

            await expect(
              assertRetainedProjectDemand(
                db,
                protectedRun.runId,
                seeded.hostId,
                undefined,
                {
                  isFirstEffect: true,
                },
              ),
            ).rejects.toMatchObject({
              code: "EXECUTOR_UNAVAILABLE",
              details: { reason: "isolation_unavailable" },
            });
            const [genRow] = await db
              .select({ generation: executionHostDelivery.generation })
              .from(executionHostDelivery)
              .where(eq(executionHostDelivery.hostId, seeded.hostId));

            if (genRow) {
              await db
                .update(executionHostProjectGrants)
                .set({ bindingAckGeneration: genRow.generation })
                .where(eq(executionHostProjectGrants.hostId, seeded.hostId));
            }
          } else if (variation === "method_token") {
            const opsWithoutIsolation = effectiveOperations.filter(
              (op) => op !== EXECUTION_ISOLATION,
            );

            await db
              .update(executionHostDelivery)
              .set({ effectiveOperations: opsWithoutIsolation })
              .where(eq(executionHostDelivery.hostId, seeded.hostId));

            await expect(
              outboundTransport.createSession(protectedRun.envelope),
            ).rejects.toMatchObject({
              code: "EXECUTOR_UNAVAILABLE",
              details: {
                reason: "waiting_for_transport_capability",
                transport: "not_sent",
              },
            });
            await expect(
              assertRetainedProjectDemand(
                db,
                protectedRun.runId,
                seeded.hostId,
                undefined,
                {
                  isFirstEffect: true,
                },
              ),
            ).rejects.toMatchObject({
              code: "EXECUTOR_UNAVAILABLE",
              details: { reason: "isolation_unavailable" },
            });
            const [genRow] = await db
              .select({ generation: executionHostDelivery.generation })
              .from(executionHostDelivery)
              .where(eq(executionHostDelivery.hostId, seeded.hostId));

            if (genRow) {
              await db
                .update(executionHostProjectGrants)
                .set({ bindingAckGeneration: genRow.generation })
                .where(eq(executionHostProjectGrants.hostId, seeded.hostId));
            }
          } else {
            // Lease variation:
            // 1) Expired lease refuses protected dispatch with execution_host_lease_unavailable.
            await db
              .update(executionHostDelivery)
              .set({
                lastContactAt: new Date(Date.now() - 10_000),
                expiresAt: new Date(Date.now() - 5_000),
              })
              .where(eq(executionHostDelivery.hostId, seeded.hostId));
            await expect(
              outboundTransport.createSession(protectedRun.envelope),
            ).rejects.toMatchObject({
              code: "EXECUTOR_UNAVAILABLE",
              details: {
                reason: "execution_host_lease_unavailable",
                transport: "not_sent",
              },
            });

            // 2) Superseded delivery lease (generation 2 without re-qualified isolation)
            //    refuses protected dispatch while permitting legacy control on generation 2.
            const supersededSessionId = randomUUID();

            await db
              .update(executionHostDelivery)
              .set({
                generation: 2n,
                sessionId: supersededSessionId,
                pollNonce: null,
                expiresAt: new Date(Date.now() + 60_000),
                closedAt: null,
              })
              .where(eq(executionHostDelivery.hostId, seeded.hostId));
            if (mode === "wss") {
              socket?.terminate();
              socket = await attachOutboundWssChannel(db, httpServer, gateway, {
                hostId: seeded.hostId,
                bootId: idB.bootId,
                storeId: idB.storeId,
                effectiveOperations,
                successorPublicKey: seeded.publicKey,
                onCommand: async (frame) => {
                  if (frame.payload.operation === "createSession") {
                    const [env] = frame.payload.arguments;
                    const body = await directB.createSession(env as never);

                    socket!.send(
                      JSON.stringify({
                        kind: "reply",
                        sessionId: supersededSessionId,
                        generation: "2",
                        correlationId: frame.correlationId,
                        payload: {
                          operation: "createSession",
                          result: { status: 201, body },
                        },
                      }),
                    );
                  }
                },
              });
            } else {
              pollAbort.abort();
              await pollTask;
              const supPollAbort = new AbortController();

              pollTask = (async () => {
                let prevNonce: string | undefined;

                while (!supPollAbort.signal.aborted) {
                  const pollNonce = randomUUID();
                  const pollBody = {
                    sessionId: supersededSessionId,
                    generation: "2",
                    pollNonce,
                    ...(prevNonce ? { previousPollNonce: prevNonce } : {}),
                  };

                  try {
                    const { frames } = await receiveHttpsFrames(
                      db,
                      deliveryAuthorization(
                        pollBody,
                        "receive",
                        Date.now(),
                        pollBody,
                        seeded.privateKey,
                      ),
                      pollBody,
                      supPollAbort.signal,
                    );

                    prevNonce = pollNonce;
                    for (const frame of frames) {
                      if (
                        frame.kind === "command" &&
                        frame.payload.operation === "createSession"
                      ) {
                        const [env] = frame.payload.arguments;
                        const body = await directB.createSession(env as never);
                        const send = {
                          sessionId: supersededSessionId,
                          generation: "2",
                          frames: [
                            {
                              kind: "reply" as const,
                              sessionId: supersededSessionId,
                              generation: "2",
                              correlationId: frame.correlationId,
                              payload: {
                                operation: "createSession",
                                result: { status: 201, body },
                              },
                            },
                          ],
                        };

                        await acceptHttpsFrames(
                          db,
                          deliveryAuthorization(
                            send,
                            "send",
                            Date.now(),
                            send,
                            seeded.privateKey,
                          ),
                          send,
                        );
                      }
                    }
                  } catch {
                    if (supPollAbort.signal.aborted) break;
                    await new Promise((r) => setTimeout(r, 25));
                  }
                }
              })();
              vi.spyOn(pollAbort, "abort").mockImplementation(() =>
                supPollAbort.abort(),
              );
            }

            await expect(
              assertRetainedProjectDemand(
                db,
                protectedRun.runId,
                seeded.hostId,
                undefined,
                {
                  isFirstEffect: true,
                },
              ),
            ).rejects.toMatchObject({
              code: "EXECUTOR_UNAVAILABLE",
              details: { reason: "isolation_unavailable" },
            });
            const [genRow] = await db
              .select({ generation: executionHostDelivery.generation })
              .from(executionHostDelivery)
              .where(eq(executionHostDelivery.hostId, seeded.hostId));

            if (genRow) {
              await db
                .update(executionHostProjectGrants)
                .set({ bindingAckGeneration: genRow.generation })
                .where(eq(executionHostProjectGrants.hostId, seeded.hostId));
            }
          }

          // Zero relay rows & zero host sessions for the refused protected Run.
          expect(
            await db
              .select()
              .from(executionHostReadRelays)
              .where(eq(executionHostReadRelays.hostId, seeded.hostId)),
          ).toHaveLength(0);
          expect(await directB.listSessionsForRun(protectedRun.runId)).toEqual(
            [],
          );

          // Legacy control on the exact same mutated outbound host succeeds!
          const legacyClient = await createExecutionHosts({ db }).forAssignment(
            legacy.assignment,
          );
          const legacyCreated = await legacyClient.createOwnedSession(
            {
              variant: "node",
              nodeAttemptId: legacy.nodeAttemptId,
              promptOrdinal: 0,
            },
            async () => ({
              stepId: "legacy",
              sessionName: "default",
              nodeAttemptId: legacy.nodeAttemptId,
              executor: { agent: "claude", model: "fixture" },
            }),
          );

          expect(legacyCreated.sessionId).toBeTruthy();
          expect(await directB.listSessionsForRun(legacy.runId)).toHaveLength(
            1,
          );
        }
      } finally {
        await stopRuntimeEventConsumers().catch(() => undefined);
        pollAbort.abort();
        await pollTask?.catch(() => undefined);
        socket?.terminate();
        await gateway?.shutdown();
        if (httpServer.listening) {
          await new Promise<void>((resolve) =>
            httpServer.close(() => resolve()),
          );
        }
        await forwarder?.close();
        await primaryForwarder?.close();
        await Promise.all(supervisors.map((s) => s.kill()));
        await rm(root, { recursive: true, force: true });
      }
    },
    90_000,
  );
});

describe("IT-EDGE-ISO-16 second-replica recovery in Web=no-repo, A=no-repo, B=authorized, C=ineligible topology", () => {
  it.each(["local_direct", "addressed_direct", "wss", "https_poll"] as const)(
    "IT-EDGE-ISO-16 recovers lost 201 create and file verification replies via second replica over %s with 1 effect on B and 0 on A/C",
    async (transport) => {
      const db = sharedDatabase.db as unknown as Db;
      const root = await mkdtempReal(`iso16-recovery-${transport}-`);
      const supervisors: RealSupervisor[] = [];
      let forwarderB:
        Awaited<ReturnType<typeof startCapabilityForwarder>> | undefined;
      let forwarderA:
        Awaited<ReturnType<typeof startCapabilityForwarder>> | undefined;
      let forwarderC:
        Awaited<ReturnType<typeof startCapabilityForwarder>> | undefined;
      let gateway1:
        ReturnType<typeof createExecutionHostWssGateway> | undefined;
      let gateway2:
        ReturnType<typeof createExecutionHostWssGateway> | undefined;
      let socket: WebSocket | undefined;
      const httpServer = createServer((_req, res) => res.writeHead(404).end());
      const pollAbort1 = new AbortController();
      const pollAbort2 = new AbortController();
      let pollTask1: Promise<void> | undefined;
      let pollTask2: Promise<void> | undefined;

      try {
        vi.stubEnv("DB_URL", sharedDatabase.databaseUrl);
        vi.stubEnv("AUTH_URL", "https://maister.example.test");

        const fixture = await seedOfflineAgentProject(sharedDatabase, root);
        const { projectId, runnerId, userId, repo } = fixture;
        const [flowRow] = await db
          .select({ id: flows.id, flowRefId: flows.flowRefId })
          .from(flows)
          .where(eq(flows.projectId, projectId));

        if (!flowRow) throw new Error("Missing seeded flow");
        const flowId = flowRow.id;

        await addProjectMember(sharedDatabase.db, {
          projectId,
          userId,
          role: "owner",
        });
        await writeFile(join(repo, "README.md"), "recovery topology\n");
        await git(repo, "add", "--", "README.md");
        await git(repo, "commit", "-qm", "recovery base");
        const baseCommit = await git(repo, "rev-parse", "HEAD");

        // Web has NO local repo checkout. Outbound transports require an approved remote git locator for project bindings.
        const webNoRepo = join(root, "web-no-repo-checkout");

        await db
          .update(projects)
          .set({
            repoPath: webNoRepo,
            maisterYamlPath: null,
            repoUrl:
              transport === "wss" || transport === "https_poll"
                ? "https://example.test/remote/recovery.git"
                : null,
          })
          .where(eq(projects.id, projectId));
        await expect(lstat(webNoRepo)).rejects.toMatchObject({
          code: "ENOENT",
        });

        // Boot 3 independent real supervisors: A (no repo), B (authorized), C (no repo & ineligible).
        const [supA, supB, supC] = await Promise.all([
          startRealSupervisor({
            env: {
              MAISTER_WORKSPACE_REPOSITORIES:
                transport === "local_direct"
                  ? JSON.stringify({ [`unrelated-${randomUUID()}`]: repo })
                  : "{}",
            },
            fixtureAdapters: ["codex", "claude"],
          }),
          startRealSupervisor({
            env: {
              MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({
                [projectId]: repo,
              }),
            },
            fixtureAdapters: ["codex", "claude"],
          }),
          startRealSupervisor({
            env: {
              MAISTER_WORKSPACE_REPOSITORIES:
                transport === "local_direct"
                  ? JSON.stringify({ [`unrelated-${randomUUID()}`]: repo })
                  : "{}",
            },
            fixtureAdapters: ["codex", "claude"],
          }),
        ]);

        supervisors.push(supA, supB, supC);

        const [idA, idB, idC] = await Promise.all([
          readSupervisorIdentity(supA.url),
          readSupervisorIdentity(supB.url),
          readSupervisorIdentity(supC.url),
        ]);

        expect(new Set([idA.storeId, idB.storeId, idC.storeId]).size).toBe(3);
        expect(new Set([idA.hostKey, idB.hostKey, idC.hostKey]).size).toBe(3);

        // Verify A and C have no repo while B resolves the approved source.
        for (const [host, id] of [
          [supA, idA],
          [supC, idC],
        ] as const) {
          const res = await probeFixtureRepository(host, id.hostKey, projectId);

          expect(res.status).toBe(404);
          expect(await res.json()).toMatchObject({
            details: { reason: "resource_not_found" },
          });
        }
        const okRes = await probeFixtureRepository(
          supB,
          idB.hostKey,
          projectId,
        );

        expect(okRes.status).toBe(200);
        expect(await okRes.json()).toMatchObject({
          repositoryId: projectId,
          commit: baseCommit,
        });

        const directA = createLocalDirectTransport({
          endpoint: { url: supA.url, hostKey: idA.hostKey },
        });
        const directB = createLocalDirectTransport({
          endpoint: { url: supB.url, hostKey: idB.hostKey },
        });
        const directC = createLocalDirectTransport({
          endpoint: { url: supC.url, hostKey: idC.hostKey },
        });

        const [projectRow] = await db
          .select()
          .from(projects)
          .where(eq(projects.id, projectId));
        const [runnerRow] = await db
          .select()
          .from(platformAcpRunners)
          .where(eq(platformAcpRunners.id, runnerId));

        let hostIdA = "";
        let hostIdB = "";
        let hostIdC = "";
        let sessionB = "";
        let keyB!: KeyObject;
        let pubKeyB = "";
        const opsFull = [
          ...new Set([
            ...executionHostWssOperations,
            ...workloadTokens,
            connectorCapabilities.slots,
            CAPABILITY_PROFILE_V2,
            EXECUTION_ISOLATION,
            ...(transport === "https_poll"
              ? [
                  connectorCapabilities.ledger,
                  connectorCapabilities.events,
                  connectorCapabilities.read,
                  connectorCapabilities.upload,
                ]
              : []),
          ]),
        ];

        if (transport === "local_direct" || transport === "addressed_direct") {
          forwarderA = await startCapabilityForwarder(supA.url, {
            ...idA,
            isolation: makeDirectIsolationCapability(idA),
          });
          forwarderB = await startCapabilityForwarder(supB.url, {
            ...idB,
            isolation: makeDirectIsolationCapability(idB),
          });
          forwarderC = await startCapabilityForwarder(supC.url, {
            ...idC,
            isolation: makeDirectIsolationCapability(idC),
          });

          if (transport === "local_direct") {
            vi.stubEnv("MAISTER_SUPERVISOR_URL", forwarderB.url);
            vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", idB.hostKey);
            vi.stubEnv(
              "MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS",
              "1",
            );
            vi.stubEnv(
              "MAISTER_SELECTED_EXECUTION_HOST_PROJECT_IDS",
              JSON.stringify([projectId]),
            );
            vi.stubEnv(
              "MAISTER_ADDITIONAL_EXECUTION_HOSTS",
              JSON.stringify([
                {
                  url: forwarderC.url,
                  hostKey: idC.hostKey,
                  displayName: "Host C Ineligible",
                  maxConcurrentRuns: 1,
                  projectIds: [],
                },
              ]),
            );
            const regB = await ensurePrimaryExecutionDataPlane({
              db,
              refreshDirectRunners: false,
            });
            const regC = await ensureAdditionalExecutionDataPlane(
              configuredAdditionalExecutionEndpoints()[0],
              { db, refreshDirectRunners: false },
            );

            if (regB.status !== "registered" || regC.status !== "registered") {
              throw new Error(
                `Expected direct B and C registration: B=${JSON.stringify(regB)} C=${JSON.stringify(regC)}`,
              );
            }
            hostIdB = regB.host.id;
            hostIdC = regC.host.id;
            hostIdA = (
              await seedOutboundHost(db, {
                hostKey: idA.hostKey,
                bootId: idA.bootId,
                storeId: idA.storeId,
                ownerGatewayId: randomUUID(),
                mode: "wss",
                effectiveOperations: ["capabilities"],
              })
            ).hostId;
          } else {
            vi.stubEnv("MAISTER_SUPERVISOR_URL", forwarderA.url);
            vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", idA.hostKey);
            vi.stubEnv(
              "MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS",
              "1",
            );
            vi.stubEnv(
              "MAISTER_ADDITIONAL_EXECUTION_HOSTS",
              JSON.stringify([
                {
                  url: forwarderB.url,
                  hostKey: idB.hostKey,
                  displayName: "Addressed Host B",
                  maxConcurrentRuns: 1,
                  projectIds: [projectId],
                },
              ]),
            );
            const regA = await ensurePrimaryExecutionDataPlane({
              db,
              refreshDirectRunners: false,
            });
            const regB = await ensureAdditionalExecutionDataPlane(
              configuredAdditionalExecutionEndpoints()[0],
              { db, refreshDirectRunners: false },
            );

            if (regA.status !== "registered" || regB.status !== "registered") {
              throw new Error("Expected addressed A and B registration");
            }
            hostIdA = regA.host.id;
            hostIdB = regB.host.id;
            hostIdC = (
              await seedOutboundHost(db, {
                hostKey: idC.hostKey,
                bootId: idC.bootId,
                storeId: idC.storeId,
                ownerGatewayId: randomUUID(),
                mode: "httpsPoll",
                effectiveOperations: ["capabilities"],
              })
            ).hostId;
          }
          // Authorize host B for project verification/grants & readiness.
          const [hostRowB] = await db
            .select()
            .from(executionHosts)
            .where(eq(executionHosts.id, hostIdB));

          await db.transaction(async (tx) => {
            await declareStageDHostRegistryWriter(tx);
            await tx
              .update(executionHosts)
              .set({
                capabilities: {
                  ...hostRowB.capabilities,
                  directProjectRunners: {
                    checkedAt: new Date().toISOString(),
                    revisions: { [runnerId]: projectRunnerRevision(runnerRow) },
                  },
                },
              })
              .where(eq(executionHosts.id, hostIdB));
          });
        } else {
          const mode = transport === "wss" ? "wss" : "httpsPoll";

          gateway1 = createExecutionHostWssGateway(db);
          gateway2 = createExecutionHostWssGateway(db);
          registerApplicationLifecycle({
            quiesce: () => undefined,
            drain: async () => undefined,
            outboundExecutionHostTransport: (id) =>
              createOutboundExecutionHostTransport(id, gateway1!),
          });
          const seededA = await seedOutboundHost(db, {
            hostKey: idA.hostKey,
            bootId: idA.bootId,
            storeId: idA.storeId,
            ownerGatewayId: randomUUID(),
            mode,
            effectiveOperations: opsFull,
            isolation: makeDirectIsolationCapability(idA),
          });
          const seededB = await seedOutboundHost(db, {
            hostKey: idB.hostKey,
            bootId: idB.bootId,
            storeId: idB.storeId,
            ownerGatewayId: randomUUID(),
            mode,
            effectiveOperations: opsFull,
            isolation: makeDirectIsolationCapability(idB),
          });
          const seededC = await seedOutboundHost(db, {
            hostKey: idC.hostKey,
            bootId: idC.bootId,
            storeId: idC.storeId,
            ownerGatewayId: randomUUID(),
            mode,
            effectiveOperations: ["capabilities", "createSession"],
          });

          hostIdA = seededA.hostId;
          hostIdB = seededB.hostId;
          hostIdC = seededC.hostId;
          sessionB = seededB.sessionId;
          keyB = seededB.privateKey;
          pubKeyB = seededB.publicKey;

          await db.insert(executionHostProjectGrants).values({
            hostId: hostIdB,
            projectId,
            revision: 1n,
            approvedByUserId: userId,
            approvedAt: new Date(),
            repositoryId: projectId,
            sourceRevision: projectRow.executionHostSourceRevision.toString(),
            bindingDigest: bindingDigest(projectRow, hostIdB, null),
            appliedAt: new Date(),
            bindingAckGeneration: 1n,
            bindingAckAction: "install",
          });
          await db.insert(executionHostProjectReadiness).values({
            hostId: hostIdB,
            projectId,
            runnerId,
            grantRevision: 1n,
            runnerRevision: projectRunnerRevision(runnerRow),
            runnerSmokeProfileDigest: projectRunnerSmokeDigest(runnerRow),
            observationId: seededB.observationId,
            effectiveProfileDigest: workspaceEvidenceDigest({
              generation: "1",
              mode,
              operations: [...opsFull].sort(),
            }),
            reason: null,
            checkedAt: new Date(),
            expiresAt: new Date(Date.now() + 180_000),
          });
        }

        // Verify C is ineligible in placement.
        if (transport === "wss" || transport === "https_poll") {
          const selected = await selectInteractiveProjectHost(
            db,
            projectId,
            runnerId,
            { kind: "anyEligible" },
          );

          expect(selected.hostId).toBe(hostIdB);
          await expect(
            selectInteractiveProjectHost(db, projectId, runnerId, {
              kind: "pinned",
              executionHostId: hostIdC,
            }),
          ).rejects.toMatchObject({ code: "PRECONDITION" });
        }

        // Seed Run + 1 host slot reservation on Host B.
        const runId = randomUUID();
        const intentId = randomUUID();
        const revisionId = randomUUID();
        const nodeAttemptId = randomUUID();
        const manifest = {
          schemaVersion: 1,
          name: "T23 recovery output verification",
          compat: { engine_min: "3.18.0" },
          nodes: [
            {
              id: "gen",
              type: "ai_coding",
              action: { prompt: "Write the assigned file" },
              output: {
                produces: [
                  {
                    id: "result",
                    path: "result.md",
                    kind: "generic_file",
                    allow_empty: false,
                  },
                ],
              },
              transitions: { success: "done" },
            },
          ],
        };

        await db.insert(flowRevisions).values({
          id: revisionId,
          flowRefId: flowRow.flowRefId,
          source: "local",
          versionLabel: "v2",
          resolvedRevision: "1".repeat(40),
          manifestDigest: sha256Hex(JSON.stringify(manifest)),
          schemaVersion: 1,
          manifest,
          installedPath: join(root, "flow"),
        });

        const [taskRow] = await db
          .select()
          .from(tasks)
          .where(eq(tasks.id, fixture.taskId));

        if (!taskRow) throw new Error("Missing seeded task");

        await db.transaction(async (tx) => {
          await declareStageDPlacementWriter(tx);
          await tx.insert(taskLaunchRequests).values({
            id: intentId,
            projectId,
            taskId: fixture.taskId,
            principalKind: "session_user",
            principalId: userId,
            operation: "launch",
            requestKey: intentId,
            reservationLane: "ordinary",
            payloadDigest: "a".repeat(64),
            policyVersion: 1,
            requestedAt: new Date(),
            state: "accepted",
            stateVersion: 1n,
          });
          await tx.insert(taskLaunchIntents).values({
            id: intentId,
            projectId,
            taskId: fixture.taskId,
            actorUserId: userId,
            launchSource: "api",
            principalKind: "session_user",
            principalId: userId,
            operation: "launch",
            requestKey: intentId,
            reservationLane: "ordinary",
            payloadDigest: "a".repeat(64),
            basis: { kind: "manual", userId },
            taskRevision: taskRow.revision,
            inputRevision: taskRow.qualificationInputRevision,
            inputDigest: "a".repeat(64),
            settingsDigest: "a".repeat(64),
            isolationCaptureVersion: null,
            inputSnapshot: {
              version: 2,
              projectId,
              taskId: fixture.taskId,
              number: taskRow.number,
              title: taskRow.title,
              prompt: taskRow.prompt,
              statementRevision: null,
              sourceVersion: null,
              target: "main",
              deliveryTarget: "main",
              clarifications: [],
            },
            settingsSnapshot: {
              version: 2,
              kind: "flow",
              workspace: "worktree",
              agentId: null,
              definitionSha256: null,
              flowId,
              flowRefId: flowRow.flowRefId,
              flowRevisionId: revisionId,
              packageInstallId: null,
              baseBranch: "main",
              targetBranch: "main",
              baseCommit,
              promotionMode: "local_merge",
              autoPromote: true,
              deliveryPolicy: { strategy: "merge_local", targetBranch: "main" },
              executionPolicy: { preset: "supervised" },
              taskSettingsDigest: "a".repeat(64),
              resolutionToken: "a".repeat(64),
              sessions: [
                {
                  sessionName: "default",
                  runnerId,
                  runnerSnapshot: { id: runnerId },
                  runnerConfigDigest: "a".repeat(64),
                },
              ],
              brainContext: null,
              packageVersions: {},
              capabilityBundles: [],
              capabilityResolutionDigest: "a".repeat(64),
              resolvedCapabilitySet: {
                flowRevisionId: revisionId,
                flowOrigin: "authored",
                capabilities: [],
                mcps: [],
              },
              flowAssets: { digest: "a".repeat(64), entries: [] },
            } as never,
            state: "queued",
            stateVersion: 1,
            dueAt: new Date(),
            runId: null,
          });
          await tx
            .update(taskLaunchIntents)
            .set({
              state: "preparing",
              stateVersion: 2,
              leaseToken: randomUUID(),
              leaseExpiresAt: new Date(Date.now() + 30_000),
            })
            .where(eq(taskLaunchIntents.id, intentId));
          const now = new Date();

          await tx.insert(runs).values({
            id: runId,
            projectId,
            taskId: fixture.taskId,
            taskLaunchIntentId: intentId,
            createdByUserId: userId,
            runKind: "flow",
            status: "Pending",
            flowId,
            flowRevisionId: revisionId,
            flowVersion: "v2",
            flowDriverToken: randomUUID(),
            flowDriverLeaseExpiresAt: new Date(Date.now() + 60_000),
            isolationCaptureVersion: null,
            resolvedCapabilitySet: {
              flowRevisionId: revisionId,
              flowOrigin: "authored",
              capabilities: [],
              mcps: [],
            },
            taskAdmissionCheckedAt: now,
            taskAdmissionSnapshot: {
              version: 2,
              policyVersion: 2,
              mode: "manual",
              basis: "manual",
              intentId,
              inputRevision: taskRow.qualificationInputRevision,
              evidenceTarget: "main",
              evidenceSha: baseCommit,
              qualificationId: null,
              qualificationRevision: null,
              parent: null,
            },
          });
          await tx
            .update(taskLaunchIntents)
            .set({
              state: "run_bound",
              stateVersion: 3,
              runId,
              originalRunId: runId,
              leaseToken: null,
              leaseExpiresAt: null,
            })
            .where(eq(taskLaunchIntents.id, intentId));
        });

        const assignment = await db.transaction(async (tx) => {
          const [intentRow] = await tx
            .select()
            .from(taskLaunchIntents)
            .where(eq(taskLaunchIntents.id, intentId));

          await reserveTaskLaunchHost(tx, intentRow, runId, {
            hostId: hostIdB,
            occupied: 0,
            total: 1,
            lastAssigned: 0,
            witness: { kind: transport },
          });
          const minted = await mintAssignment(tx, {
            runId,
            hostId: hostIdB,
            reason: "launch",
          });

          await transferTaskLaunchHostReservation(tx, minted);

          return minted;
        });

        const wsDir = join(supB.runtimeRoot, "workspaces", runId);

        await mkdir(wsDir, { recursive: true });
        const adopted = await directB.adoptWorkspace(
          buildEnvelope({
            commandId: randomUUID(),
            kind: "workspace.adopt",
            hostKey: idB.hostKey,
            runId,
            assignmentId: assignment.id,
            assignmentEpoch: assignment.epoch,
            payload: {
              runId,
              projectSlug: projectId,
              kind: "directory",
              path: wsDir,
            },
          }),
        );
        const executionWorkspaceId = adopted.executionWorkspaceId;
        const wsRowId = randomUUID();
        const inputDigest = workspaceEvidenceDigest([]);

        await db.insert(workspaces).values({
          id: wsRowId,
          runId,
          projectId,
          branch: "fixture",
          baseCommit,
          ownershipKind: "host_owned",
          executionHostId: hostIdB,
          executionWorkspaceId: null,
          workspaceGeneration: 1,
          workspaceMaterializationGeneration: null,
          preparationAssignmentId: assignment.id,
          workspaceInputDigest: inputDigest,
        });
        await db.insert(workspaceInputCaptures).values({
          workspaceId: wsRowId,
          files: [],
          contentDigest: inputDigest,
          originUserId: userId,
        });
        await db
          .update(executionAssignments)
          .set({ executionWorkspaceId })
          .where(eq(executionAssignments.id, assignment.id));
        await db
          .update(workspaces)
          .set({ executionWorkspaceId })
          .where(eq(workspaces.id, wsRowId));
        await db.insert(executionCommands).values({
          id: randomUUID(),
          runId,
          executionAssignmentId: assignment.id,
          executionHostId: hostIdB,
          assignmentEpoch: assignment.epoch,
          kind: "workspace.materialize",
          targetSessionId: executionWorkspaceId,
          state: "succeeded",
          maxAttempts: 3,
          completedAt: new Date(),
          payload: { generation: 1, manifestDigest: inputDigest, objects: [] },
          result: {
            generation: 1,
            inputGeneration: 1,
            manifestDigest: inputDigest,
          },
        });
        await db
          .update(workspaces)
          .set({ workspaceMaterializationGeneration: 1 })
          .where(eq(workspaces.id, wsRowId));
        await db.transaction(async (tx) => {
          await declareStageDPlacementWriter(tx);
          const committedAt = new Date();

          await tx
            .update(taskLaunchIntents)
            .set({
              stateVersion: 4,
              dispatchCommittedAt: committedAt,
              dispatchReceipt: {
                version: 1,
                runId,
                assignmentId: assignment.id,
                assignmentEpoch: assignment.epoch,
                inputDigest: "a".repeat(64),
                settingsDigest: "a".repeat(64),
                committedAt: committedAt.toISOString(),
              },
            })
            .where(eq(taskLaunchIntents.id, intentId));
          await tx
            .update(runs)
            .set({
              status: "Running",
              currentStepId: "gen",
              flowDriverToken: randomUUID(),
              flowDriverLeaseExpiresAt: new Date(Date.now() + 60_000),
            })
            .where(eq(runs.id, runId));
        });

        const [boundAssignment] = await db
          .select()
          .from(executionAssignments)
          .where(eq(executionAssignments.id, assignment.id));

        await db.insert(runSessions).values({
          id: randomUUID(),
          runId,
          sessionName: "default",
          runnerId,
        });
        const verifyCommandId = outputVerificationCommandId({
          nodeAttemptId,
          mode: "verify",
          promptOrdinal: 0,
        });
        const storeIdB = idB.storeId;
        const verifyRequest: WorkspaceOutputVerificationRequest = {
          commandId: verifyCommandId,
          runId,
          assignmentId: boundAssignment.id,
          assignmentEpoch: boundAssignment.epoch,
          storeId: storeIdB,
          payload: {
            mode: "verify",
            workspaceGeneration: 1,
            nodeAttemptId,
            promptOrdinal: 0,
            files: [
              {
                id: "result",
                path: "result.md",
                allowEmpty: false,
                baselineSha256: null,
              },
            ],
          },
        };

        await db.insert(nodeAttempts).values({
          id: nodeAttemptId,
          runId,
          nodeId: "gen",
          nodeType: "ai_coding",
          status: "Running",
          executionAssignmentId: boundAssignment.id,
          actionPromptOrdinal: 0,
          outputRepairSnapshot: {
            schemaVersion: 1,
            pendingVerification: {
              commandId: verifyCommandId,
              mode: "verify",
              promptOrdinal: 0,
              requestDigest: workspaceOutputVerificationRequestDigest(
                executionWorkspaceId,
                verifyRequest,
              ),
              startedAt: new Date().toISOString(),
            },
          },
        });

        const createOwner = {
          variant: "node" as const,
          nodeAttemptId,
          promptOrdinal: 0,
        };
        const createPayload: Omit<
          CreateSessionPayload,
          "executionWorkspaceId" | "isolationIntent"
        > = {
          stepId: "gen",
          sessionName: "default",
          nodeAttemptId,
          executor: { agent: "claude", model: "fixture" },
        };

        // --- Phase A: Drop 201 create response after Host B accepts -> 2nd replica recovery ---
        let createResult!: Awaited<ReturnType<typeof directB.createSession>>;

        if (transport === "local_direct" || transport === "addressed_direct") {
          const realFetch = globalThis.fetch;
          let droppedCreate = false;
          const spy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (...args) => {
              const urlStr = String(args[0]);
              const init = args[1];

              if (
                urlStr.startsWith(forwarderB!.url) &&
                urlStr.endsWith("/sessions") &&
                init?.method === "POST"
              ) {
                if (!droppedCreate) {
                  droppedCreate = true;
                  const res = await realFetch(...args);

                  createResult = (await res.json()) as typeof createResult;
                  throw new TypeError("lost 201 create reply");
                }
                throw new TypeError("lost retry 201 create reply");
              }
              if (
                urlStr.startsWith(forwarderB!.url) &&
                urlStr.includes("/commands/")
              ) {
                throw new TypeError("lost command receipt lookup");
              }

              return realFetch(...args);
            });

          try {
            const replica1Client = await createExecutionHosts({
              db,
            }).forAssignment(boundAssignment);

            try {
              await replica1Client.createOwnedSession(
                createOwner,
                async () => createPayload,
              );
              throw new Error("Expected SessionCreatePending");
            } catch (err) {
              if (!createResult) {
                throw new Error(
                  `createResult missing on ${transport}: ${(err as Error).message} | details=${JSON.stringify((err as { details?: unknown })?.details)} | cause=${(err as { cause?: Error })?.cause?.message} | causeDetails=${JSON.stringify((err as { cause?: { details?: unknown } })?.cause?.details)}`,
                );
              }
              expect(err).toMatchObject({
                details: { reason: "session_create_pending" },
              });
            }
          } finally {
            spy.mockRestore();
          }
          expect(createResult.sessionId).toBeTruthy();

          // Replica 2 reconciles and recovers without sending another create.
          expect(
            await recoverExecutionCommands({ db, graceMs: 0 }),
          ).toMatchObject({ folded: 1, redelivered: 0, errors: [] });
          const replica2Client = await createExecutionHosts({
            db,
          }).forAssignment(boundAssignment);
          const recovered = await replica2Client.createOwnedSession(
            createOwner,
            async () => {
              throw new Error("Replica 2 must not re-prepare or resend create");
            },
          );

          expect(recovered.sessionId).toBe(createResult.sessionId);
        } else {
          // Outbound wss / https_poll lost 201 create reply + Replica 2 recovery
          // Replica 1 starts createOwnedSession -> Host B executes createSession -> drops 201 reply.
          const dropOnce = Promise.withResolvers<void>();

          if (transport === "wss") {
            socket = await attachOutboundWssChannel(db, httpServer, gateway1!, {
              hostId: hostIdB,
              bootId: idB.bootId,
              storeId: idB.storeId,
              effectiveOperations: opsFull,
              successorPublicKey: pubKeyB,
              onCommand: async (frame, sock) => {
                if (frame.payload.operation === "createSession") {
                  const [env] = frame.payload.arguments;

                  createResult = await directB.createSession(env as never);
                  sock.terminate();
                  dropOnce.resolve();
                }
              },
            });
          } else {
            pollTask1 = (async () => {
              try {
                const pollNonce = randomUUID();
                const poll = {
                  sessionId: sessionB,
                  generation: "1",
                  pollNonce,
                };
                const { frames } = await receiveHttpsFrames(
                  db,
                  deliveryAuthorization(
                    poll,
                    "receive",
                    Date.now(),
                    poll,
                    keyB,
                  ),
                  poll,
                  pollAbort1.signal,
                );
                const [frame] = frames;

                if (
                  frame?.kind === "command" &&
                  frame.payload.operation === "createSession"
                ) {
                  const [env] = frame.payload.arguments;

                  createResult = await directB.createSession(env as never);
                  dropOnce.resolve();
                }
              } catch {
                /* aborted on teardown or drop */
              }
            })();
          }

          let createDropped = false;
          const replica1Client = await createExecutionHosts({
            db,
          }).forAssignment(boundAssignment);
          const pendingCreate = replica1Client.createOwnedSession(
            createOwner,
            async () => createPayload,
          );

          await Promise.race([
            dropOnce.promise.then(() => {
              createDropped = true;
            }),
            pendingCreate.then(
              () => {
                throw new Error(
                  `Expected pendingCreate to drop reply on ${transport}`,
                );
              },
              (err) => {
                if (!createDropped) {
                  throw new Error(
                    `pendingCreate rejected before dropOnce on ${transport}: ${(err as Error).message} | details=${JSON.stringify((err as { details?: unknown })?.details)} | cause=${(err as { cause?: Error })?.cause?.message} | causeDetails=${JSON.stringify((err as { cause?: { details?: unknown } })?.cause?.details)}`,
                  );
                }
              },
            ),
          ]);
          await gateway1!.shutdown();
          await expect(pendingCreate).rejects.toMatchObject({
            details: { reason: "session_create_pending" },
          });
          expect(createResult.sessionId).toBeTruthy();

          // Replica 2 takes over with gateway2, Host B reconnects, recoverExecutionCommands folds 201 receipt.
          registerApplicationLifecycle({
            quiesce: () => undefined,
            drain: async () => undefined,
            outboundExecutionHostTransport: (id) =>
              createOutboundExecutionHostTransport(id, gateway2!),
          });
          const verifiedReplies: WorkspaceOutputVerificationResponse[] = [];
          const droppedVerify = Promise.withResolvers<void>();
          let dropNextVerify = true;
          const handleReplica2Frame = async (
            frame: ExecutionHostControlCommand,
            sendReply: (reply: Record<string, unknown>) => Promise<void>,
          ) => {
            if (frame.payload.operation === "getCommandReceipt") {
              const receipt = await directB.getCommandReceipt(
                frame.payload.arguments[0],
              );

              await sendReply({
                kind: "reply",
                sessionId: sessionB,
                generation: "1",
                correlationId: frame.correlationId,
                payload: {
                  operation: "getCommandReceipt",
                  result: receipt
                    ? { status: 200, body: receipt }
                    : { status: 404, body: null },
                },
              });
            } else if (frame.payload.operation === "verifyWorkspaceOutputs") {
              const body = await directB.verifyWorkspaceOutputs!(
                ...(frame.payload.arguments as [
                  string,
                  WorkspaceOutputVerificationRequest,
                ]),
              );

              verifiedReplies.push(body);
              if (dropNextVerify) {
                dropNextVerify = false;
                droppedVerify.resolve();

                return;
              }
              await sendReply({
                kind: "reply",
                sessionId: sessionB,
                generation: "1",
                correlationId: frame.correlationId,
                payload: {
                  operation: "verifyWorkspaceOutputs",
                  result: { status: 200, body },
                },
              });
            }
          };

          if (transport === "wss") {
            socket = await attachOutboundWssChannel(db, httpServer, gateway2!, {
              hostId: hostIdB,
              bootId: idB.bootId,
              storeId: idB.storeId,
              effectiveOperations: opsFull,
              successorPublicKey: pubKeyB,
              onCommand: (frame, sock) =>
                handleReplica2Frame(frame, async (reply) => {
                  sock.send(JSON.stringify(reply));
                }),
            });
          } else {
            pollTask2 = (async () => {
              let prevNonce: string | undefined;

              while (!pollAbort2.signal.aborted) {
                const pollNonce = randomUUID();
                const poll = {
                  sessionId: sessionB,
                  generation: "1",
                  pollNonce,
                  ...(prevNonce ? { previousPollNonce: prevNonce } : {}),
                };

                try {
                  const { frames } = await receiveHttpsFrames(
                    db,
                    deliveryAuthorization(
                      poll,
                      "receive",
                      Date.now(),
                      poll,
                      keyB,
                    ),
                    poll,
                    pollAbort2.signal,
                  );

                  prevNonce = pollNonce;
                  for (const frame of frames) {
                    if (frame.kind === "command") {
                      await handleReplica2Frame(frame, async (reply) => {
                        const send = {
                          sessionId: sessionB,
                          generation: "1",
                          frames: [reply],
                        };

                        await acceptHttpsFrames(
                          db,
                          deliveryAuthorization(
                            send,
                            "send",
                            Date.now(),
                            send,
                            keyB,
                          ),
                          send,
                        );
                      });
                    }
                  }
                } catch {
                  if (pollAbort2.signal.aborted) break;
                  await new Promise((r) => setTimeout(r, 25));
                }
              }
            })();
          }

          expect(
            await recoverExecutionCommands({ db, graceMs: 0 }),
          ).toMatchObject({ folded: 1, redelivered: 0, errors: [] });
          const replica2Client = await createExecutionHosts({
            db,
          }).forAssignment(boundAssignment);
          const recovered = await replica2Client.createOwnedSession(
            createOwner,
            async () => {
              throw new Error("Replica 2 must not re-prepare or resend create");
            },
          );

          expect(recovered.sessionId).toBe(createResult.sessionId);

          // --- Phase B (outbound): Drop file verification reply -> 2nd replica gateway3 replay ---
          const content = Buffer.from("# Sealed on Host B\n");

          await writeFile(join(wsDir, "result.md"), content);
          const verifyTransport = createOutboundExecutionHostTransport(
            hostIdB,
            gateway2!,
          );
          let verifyDropped = false;
          const sealAttempt = verifyTransport.verifyWorkspaceOutputs!(
            executionWorkspaceId,
            verifyRequest,
          );

          await Promise.race([
            droppedVerify.promise.then(() => {
              verifyDropped = true;
            }),
            sealAttempt.then(
              () => {
                throw new Error(`Expected verify drop on ${transport}`);
              },
              (err) => {
                if (!verifyDropped) {
                  throw new Error(
                    `sealAttempt rejected before droppedVerify on ${transport}: ${(err as Error).message} | details=${JSON.stringify((err as { details?: unknown })?.details)}`,
                  );
                }
              },
            ),
          ]);
          if (socket) {
            const closed = new Promise<void>((resolve) =>
              socket!.once("close", resolve),
            );

            socket.terminate();
            await closed;
          }
          pollAbort2.abort();
          await pollTask2?.catch(() => undefined);
          await gateway2!.shutdown();
          await expect(sealAttempt).rejects.toMatchObject({
            code: "EXECUTOR_UNAVAILABLE",
          });
          expect(verifiedReplies).toHaveLength(1);
          expect(verifiedReplies[0]).toMatchObject({
            replayed: false,
            entries: [
              {
                status: "sealed",
                sha256: sha256Hex(content),
                objectId: expect.any(String),
              },
            ],
          });

          // Mutate file after sealing to prove replay uses Host B's sealed receipt, not disk re-read.
          await writeFile(join(wsDir, "result.md"), "# Changed after seal\n");
          const gateway3 = createExecutionHostWssGateway(db);
          const pollAbort3 = new AbortController();
          let pollTask3: Promise<void> | undefined;

          try {
            if (transport === "wss") {
              socket = await attachOutboundWssChannel(
                db,
                httpServer,
                gateway3,
                {
                  hostId: hostIdB,
                  bootId: idB.bootId,
                  storeId: idB.storeId,
                  effectiveOperations: opsFull,
                  successorPublicKey: pubKeyB,
                  onCommand: (frame, sock) =>
                    handleReplica2Frame(frame, async (reply) => {
                      sock.send(JSON.stringify(reply));
                    }),
                },
              );
            } else {
              pollTask3 = (async () => {
                let prevNonce: string | undefined;

                while (!pollAbort3.signal.aborted) {
                  const pollNonce = randomUUID();
                  const poll = {
                    sessionId: sessionB,
                    generation: "1",
                    pollNonce,
                    ...(prevNonce ? { previousPollNonce: prevNonce } : {}),
                  };

                  try {
                    const { frames } = await receiveHttpsFrames(
                      db,
                      deliveryAuthorization(
                        poll,
                        "receive",
                        Date.now(),
                        poll,
                        keyB,
                      ),
                      poll,
                      pollAbort3.signal,
                    );

                    prevNonce = pollNonce;
                    for (const frame of frames) {
                      if (frame.kind === "command") {
                        await handleReplica2Frame(frame, async (reply) => {
                          const send = {
                            sessionId: sessionB,
                            generation: "1",
                            frames: [reply],
                          };

                          await acceptHttpsFrames(
                            db,
                            deliveryAuthorization(
                              send,
                              "send",
                              Date.now(),
                              send,
                              keyB,
                            ),
                            send,
                          );
                        });
                      }
                    }
                  } catch {
                    if (pollAbort3.signal.aborted) break;
                    await new Promise((r) => setTimeout(r, 25));
                  }
                }
              })();
            }
            const replayTransport = createOutboundExecutionHostTransport(
              hostIdB,
              gateway3,
            );

            await expect(
              replayTransport.verifyWorkspaceOutputs!(
                executionWorkspaceId,
                verifyRequest,
              ),
            ).resolves.toEqual({ ...verifiedReplies[0], replayed: true });
          } finally {
            pollAbort3.abort();
            await pollTask3?.catch(() => undefined);
            await gateway3.shutdown();
          }
        }

        // --- Phase B (direct): Drop file verification reply -> 2nd replica replay ---
        if (transport === "local_direct" || transport === "addressed_direct") {
          const content = Buffer.from("# Sealed on Direct Host B\n");

          await writeFile(join(wsDir, "result.md"), content);
          const capsB = await directB.capabilities();

          if (!capsB?.storeId) throw new Error("Missing B storeId");
          const verifyRequest: WorkspaceOutputVerificationRequest = {
            commandId: outputVerificationCommandId({
              nodeAttemptId,
              mode: "verify",
              promptOrdinal: 0,
            }),
            runId,
            assignmentId: boundAssignment.id,
            assignmentEpoch: boundAssignment.epoch,
            storeId: capsB.storeId,
            payload: {
              mode: "verify",
              workspaceGeneration: 1,
              nodeAttemptId,
              promptOrdinal: 0,
              files: [
                {
                  id: "result",
                  path: "result.md",
                  allowEmpty: false,
                  baselineSha256: null,
                },
              ],
            },
          };
          const transport1 = createLocalDirectTransport({
            endpoint: { url: forwarderB!.url, hostKey: idB.hostKey },
          });
          const realFetch = globalThis.fetch;
          const sealedReplies: WorkspaceOutputVerificationResponse[] = [];
          const dropVerifySpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(async (...args) => {
              const res = await realFetch(...args);

              sealedReplies.push(
                (await res.json()) as WorkspaceOutputVerificationResponse,
              );
              throw new TypeError("lost file verification reply");
            });

          try {
            await expect(
              transport1.verifyWorkspaceOutputs!(
                executionWorkspaceId,
                verifyRequest,
              ),
            ).rejects.toThrow();
          } finally {
            dropVerifySpy.mockRestore();
          }
          expect(sealedReplies).toHaveLength(1);
          expect(sealedReplies[0]).toMatchObject({
            replayed: false,
            entries: [
              {
                status: "sealed",
                sha256: sha256Hex(content),
                objectId: expect.any(String),
              },
            ],
          });

          await writeFile(
            join(wsDir, "result.md"),
            "# Changed after sealing\n",
          );
          const transport2 = createLocalDirectTransport({
            endpoint: { url: forwarderB!.url, hostKey: idB.hostKey },
          });

          await expect(
            transport2.verifyWorkspaceOutputs!(
              executionWorkspaceId,
              verifyRequest,
            ),
          ).resolves.toEqual({ ...sealedReplies[0], replayed: true });
        }

        // --- Topology Invariants: 1 effect on B, 0 on A and C, 0 duplicate charges, 0 unverified releases ---
        expect(await directB.listSessionsForRun(runId)).toHaveLength(1);
        expect(await directA.listSessions()).toEqual([]);
        expect(await directC.listSessions()).toEqual([]);
        expect(
          await db
            .select()
            .from(executionCommands)
            .where(eq(executionCommands.executionHostId, hostIdA)),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(executionCommands)
            .where(eq(executionCommands.executionHostId, hostIdC)),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(executionHostReadRelays)
            .where(eq(executionHostReadRelays.hostId, hostIdA)),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(executionHostReadRelays)
            .where(eq(executionHostReadRelays.hostId, hostIdC)),
        ).toEqual([]);

        // Zero duplicate charges.
        expect(
          await db
            .select()
            .from(taskLaunchHostReservations)
            .where(eq(taskLaunchHostReservations.runId, runId)),
        ).toMatchObject([{ hostId: hostIdB, state: "transferred" }]);
        expect(
          await db
            .select()
            .from(executionHostSlotReservations)
            .where(
              eq(
                executionHostSlotReservations.assignmentId,
                boundAssignment.id,
              ),
            ),
        ).toHaveLength(1);

        // Zero unverified releases: workspace remains retained and unverified disposal is rejected by DB guard.
        const [wsRow] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.id, wsRowId));

        expect(wsRow?.removedAt).toBeNull();
        await expect(
          db
            .update(workspaces)
            .set({ removedAt: new Date(), removalKind: "retention_gc" })
            .where(eq(workspaces.id, wsRowId)),
        ).rejects.toMatchObject({
          cause: {
            constraint: "addressed_workspace_disposal_receipt",
          },
        });
      } finally {
        await stopRuntimeEventConsumers().catch(() => undefined);
        pollAbort1.abort();
        pollAbort2.abort();
        await Promise.allSettled([pollTask1, pollTask2]);
        socket?.terminate();
        await Promise.allSettled([gateway1?.shutdown(), gateway2?.shutdown()]);
        if (httpServer.listening) {
          await new Promise<void>((resolve) =>
            httpServer.close(() => resolve()),
          );
        }
        await forwarderA?.close();
        await forwarderB?.close();
        await forwarderC?.close();
        await Promise.all(supervisors.map((s) => s.kill()));
        await rm(root, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
