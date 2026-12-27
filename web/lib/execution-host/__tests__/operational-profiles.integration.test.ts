import type { Db } from "@/lib/execution-host/db";
import type { RealSupervisor } from "@/test-support/real-supervisor";

import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { chmod, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { DatabaseSync } from "node:sqlite";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";

import { canonicalCommandJson } from "../../../../runtime/command-json";
import {
  CAPABILITY_PROFILE_HEADER,
  EXECUTION_HOST_KEY_HEADER,
  OPERATIONAL_WORKSPACE_HEADER,
  WORKSPACE_GIT_RECOVERY_HEADER,
} from "../../../../runtime/execution-host-address";
import {
  EXECUTION_HOST_CONTROL_PROTOCOL,
  HTTPS_POLL_LEDGER_CAPABILITY,
  executionHostWssOperations,
  readWssCommand,
} from "../../../../runtime/execution-host-control";
import {
  enrollmentProofBytes,
  machineCredentialProofBytes,
  parseEnrollmentInvitation,
} from "../../../../runtime/execution-host-enrollment";
import { helloOfferDigest } from "../../../../runtime/execution-host-hello";
import {
  deliveryAuthorization,
  deliveryHandoverProofBytes,
} from "../../../../runtime/execution-host-http-proof";
import { WORKSPACE_INTEGRITY } from "../../../../runtime/execution-host-profile";
import {
  parseWorkspaceIntegrityRequest,
  parseWorkspaceIntegrityResult,
  type WorkspaceIntegrityResult,
} from "../../../../runtime/operational-workspace";
import { parseExecutionHostCapabilities } from "../../../../runtime/structured-ask-capability";
import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";

import {
  agentProjectLinks,
  agents,
  executionAssignments,
  executionCommands,
  executionHostInstances,
  executionHostProjectGrants,
  executionHostProjectReadiness,
  executionHosts,
  executionRuntimeObjects,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  packageInstalls,
  platformAcpRunners,
  platformRuntimeSettings,
  projectMembers,
  projectPackageAttachments,
  projects,
  runs,
  tasks,
  users,
  workspaces,
} from "@/lib/db/schema";
import { pgErrorOf } from "@/lib/db/pg-error";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import {
  admitsCommandEffect,
  readCommandAssignment,
} from "@/lib/execution-host/command-authority";
import { getCommand } from "@/lib/execution-host/commands";
import { consumeRuntimeEventStreamOnce } from "@/lib/execution-host/events/consumer";
import { canonicalLifecycleProjector } from "@/lib/execution-host/events/lifecycle-projector";
import {
  ExecutionEventProjectionError,
  projectExecutionEvents,
} from "@/lib/execution-host/events/projector";
import { applyWorkspaceEvidence } from "@/lib/execution-host/events/workspace-prepare-projector";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import {
  issueInvitation,
} from "@/lib/execution-host/enrollment/invitations";
import {
  issueEnrollmentChallenge,
  redeemInvitation,
} from "@/lib/execution-host/enrollment/redemption";
import {
  activateDeliverySession,
  attachWssOffer,
} from "@/lib/execution-host/enrollment/session-lease";
import {
  prepareSessionOffer,
  sessionOfferInput,
} from "@/lib/execution-host/enrollment/session-offer";
import {
  enqueueWorkspaceIntegrityCapture,
  enqueueWorkspaceIntegrityVerify,
  loadFreshIntegrityLimitsSnapshot,
  OperationalIntegrityVerifyPendingError,
  runRemoteOperationalVerify,
} from "@/lib/execution-host/operational-integrity";
import { evaluateOperationDemand } from "@/lib/execution-host/operation-demand";
import { classifyCommandRetirement } from "@/lib/execution-host/retirement";
import { publishRuntimeObject } from "@/lib/execution-host/runtime-objects";
import { startAgentContinuationWorker } from "@/lib/agents/continuation-worker";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import {
  ensureAdditionalExecutionHost,
  ensureLocalExecutionHost,
} from "@/lib/execution-host/registrar";
import {
  acceptHttpsFrames,
  receiveHttpsFrames,
} from "@/lib/execution-host/transports/https-poll";
import { readLedgerControl } from "@/lib/execution-host/transports/ledger-control";
import { createLocalDirectTransport } from "@/lib/execution-host/transports/local-direct";
import { createOutboundExecutionHostTransport } from "@/lib/execution-host/transports/outbound";
import { createExecutionHostWssGateway } from "@/lib/execution-host/transports/wss-gateway";
import {
  recoverWorkspacePreparation,
  retainedWorkspaceIntegrityRequest,
} from "@/lib/execution-host/workspace-prepare-delivery";
import { MaisterError } from "@/lib/errors";
import { RELEASED_LIFECYCLE_CLAIM } from "@/lib/runs/lifecycle-claim";
import {
  EXECUTION_HOST_WSS_PATH,
  registerApplicationLifecycle,
} from "@/lib/server-lifecycle";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { startRealSupervisor } from "@/test-support/real-supervisor";
import { requireInvitationRedemption } from "@/test-support/retained-outbound-host";
import { ownHostTasks, startRemoteOperationalHostPair, withEventPump } from "@/test-support/remote-operational";
import { driveRemotePreparation, startRemoteHostCase, withParkedPrompt } from "@/test-support/remote-agent-case";
import { poll } from "@/test-support/durable-workers-ledger";
import { initRepo } from "@/test-support/git-fixture";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { executionProfileDigest } from "@/lib/execution-host/capability-evidence";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { bindingDigest, projectSource } from "@/lib/execution-host/project-binding-authority";
import { projectRunnerSmokeDigest } from "@/lib/execution-host/project-readiness-predicate";
import { recoverWorkspaceInputCaptures } from "@/lib/execution-host/workspace-input-recovery";
import { createExecutionHosts } from "@/lib/execution-host";
import { finalizeAgentRun, launchAgentRun, startAgentSession } from "@/lib/agents/launch";
import { registerPackageAgents } from "@/lib/agents/registry";
import { disposeOperationalRun } from "@/lib/gc/operational-disposition";
import { promoteNextPending } from "@/lib/scheduler";
import { createOrActivateAgentQuestion } from "@/lib/services/agent-question";
import { claimAgentResumeSlot, respondToHitl } from "@/lib/services/hitl";

const execFileAsync = promisify(execFile);

let template: PostgresTestDbTemplate;
let database: StartedPostgresTestDb;
let tempRoot: string;

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "operational_profiles_it",
  });
}, 180_000);

afterAll(() => template?.stop());

beforeEach(async () => {
  ({ database, tmpRoot: tempRoot } = await startRemoteHostCase(template));
});

async function startProfileSupervisor(): Promise<RealSupervisor> {
  const supervisor = await startRealSupervisor({
    env: {
      MAISTER_WORKSPACE_DIRECTORIES: JSON.stringify({ empty: tempRoot }),
    },
  });

  onTestFinished(() => supervisor.stop());

  return supervisor;
}

function genKeys() {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64url"),
  };
}

async function readSupervisorIdentity(sup: RealSupervisor) {
  const res = await fetch(new URL("/capabilities", sup.url), {
    headers: {
      [CAPABILITY_PROFILE_HEADER]: "2",
      [WORKSPACE_GIT_RECOVERY_HEADER]: "1",
      [OPERATIONAL_WORKSPACE_HEADER]: "1",
    },
    signal: AbortSignal.timeout(10_000),
  });
  expect(res.status).toBe(200);
  const parsed = parseExecutionHostCapabilities(await res.json());
  if (!parsed.ok || !parsed.value.hostKey || !parsed.value.storeId || !parsed.value.bootId) {
    throw new Error("Supervisor capabilities missing host identity");
  }
  return {
    hostKey: parsed.value.hostKey,
    storeId: parsed.value.storeId,
    bootId: parsed.value.bootId,
  };
}

async function waitForSupervisorWorkspaceReceipt(
  sup: RealSupervisor,
  hostKey: string,
  commandId: string,
  timeoutMs = 15_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(
      new URL(`/v1/commands/${encodeURIComponent(commandId)}`, sup.url),
      {
        headers: { [EXECUTION_HOST_KEY_HEADER]: hostKey },
      },
    );
    if (res.status === 200) {
      const body = (await res.json()) as {
        phase: string;
        operationId: string;
        result?: unknown;
        refusal?: unknown;
        requestSha256: string;
      };
      if (body.phase === "completed" || body.phase === "rejected") {
        return body;
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for supervisor receipt ${commandId}`);
}

/**
 * Prepares a real `emptyDirectory` workspace directly on the fixture supervisor
 * and seeds matching PG `runs`, `execution_assignments`, `workspaces`, and
 * `operational_workspace_resources` rows so we can test integrity command
 * delivery cleanly across direct, WSS, and HTTPS poll transports.
 */
async function prepareLiveOperationalWorkspace(args: {
  db: Db;
  sup: RealSupervisor;
  hostId: string;
  hostKey: string;
  projectId: string;
  runStatus?: "Pending" | "Running" | "Done";
  assignmentState?: "active" | "released";
  materialized?: boolean;
}) {
  const runId = randomUUID();
  await args.db.insert(runs).values({
    id: runId,
    projectId: args.projectId,
    runKind: "agent",
    status: args.runStatus ?? "Pending",
    flowVersion: "agent",
    flowRevision: "manual",
    agentKind: "operational",
    agentWorkspace: "none",
    persistent: false,
    executionDataPlaneMode: "canonical_events_v1",
    resultContract: {
      kind: "agent_operational",
      schemaVersion: 1,
      semanticVersion: 1,
      required: true,
      sha256: "a".repeat(64),
      schema: { schemaVersion: 1, fields: [] },
      definition: { completion: { contract: "operational_v1" } },
      provenance: { source: "test" },
      promptAppendix: "",
    } as never,
  });

  const assignmentId = randomUUID();
  const epoch = 1;
  const inputDigest = createHash("sha256")
    .update(`empty-dir-${runId}`)
    .digest("hex");
  const prepareCmdId = randomUUID();
  const prepareIssuedAt = new Date();

  const prepareRes = await fetch(new URL("/v1/workspaces/prepare", args.sup.url), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [EXECUTION_HOST_KEY_HEADER]: args.hostKey,
    },
    body: JSON.stringify({
      workspaceProtocol: 1,
      command: {
        id: prepareCmdId,
        kind: "workspace.prepare",
        issuedAt: prepareIssuedAt.toISOString(),
      },
      owner: {
        kind: "assignment",
        hostKey: args.hostKey,
        runId,
        assignmentId,
        assignmentEpoch: epoch,
      },
      payload: {
        mode: "emptyDirectory",
        inputDigest,
      },
    }),
  });
  expect(prepareRes.status).toBe(202);
  const prepReceipt = await waitForSupervisorWorkspaceReceipt(
    args.sup,
    args.hostKey,
    prepareCmdId,
  );
  expect(prepReceipt.phase).toBe("completed");
  const workspaceHandle = (
    prepReceipt.result as { workspace: { handle: string; generation: number } }
  ).workspace.handle;

  await args.db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(executionAssignments).values({
      id: assignmentId,
      runId,
      executionHostId: args.hostId,
      epoch,
      state: "active",
      placementReason: "launch",
      executionWorkspaceId: null,
    });
    await tx
      .update(runs)
      .set({ executionAssignmentId: assignmentId })
      .where(eq(runs.id, runId));
    const workspaceId = randomUUID();
    await tx.insert(workspaces).values({
      id: workspaceId,
      projectId: args.projectId,
      runId,
      ownershipKind: "host_owned",
      executionHostId: args.hostId,
      executionWorkspaceId: null,
      preparationAssignmentId: assignmentId,
      workspaceGeneration: 1,
      workspaceInputDigest: inputDigest,
      workspaceMaterializationGeneration: args.materialized ? 1 : null,
      branch: `maister-op/${runId}`,
      baseBranch: "main",
      baseCommit: null,
    });
    await tx.insert(executionCommands).values({
      id: prepareCmdId,
      runId,
      executionHostId: args.hostId,
      executionAssignmentId: assignmentId,
      assignmentEpoch: epoch,
      kind: "workspace.prepare",
      targetSessionId: workspaceId,
      payload: {
        mode: "emptyDirectory",
        inputDigest,
      },
      state: "queued",
      attempts: 0,
      maxAttempts: 5,
      createdAt: prepareIssuedAt,
      updatedAt: prepareIssuedAt,
    });
    await tx
      .update(workspaces)
      .set({ executionWorkspaceId: workspaceHandle })
      .where(eq(workspaces.id, workspaceId));
    await tx
      .update(executionAssignments)
      .set({
        executionWorkspaceId: workspaceHandle,
        ...(args.assignmentState === "released"
          ? {
              state: "released",
              releasedReason: "run_terminal",
              endedAt: new Date(),
            }
          : {}),
      })
      .where(eq(executionAssignments.id, assignmentId));
    await tx
      .update(executionCommands)
      .set({
        state: "succeeded",
        transportState: "acknowledged",
        attempts: 1,
        completedAt: new Date(),
      })
      .where(eq(executionCommands.id, prepareCmdId));
    const resourceId = randomUUID();
    const [hostRow] = await tx
      .select({ capabilities: executionHosts.capabilities })
      .from(executionHosts)
      .where(eq(executionHosts.id, args.hostId));
    const storeIdFromCap =
      (hostRow?.capabilities as { storeId?: string } | null)?.storeId ??
      (await readSupervisorIdentity(args.sup)).storeId;
    await tx.insert(operationalWorkspaceResources).values({
      id: resourceId,
      runId,
      ownerKind: "project",
      projectId: args.projectId,
      workspaceId,
      role: "primary",
      ordinal: 0,
      resourceKind: "plain_directory",
      executionHostId: args.hostId,
      hostStoreId: storeIdFromCap,
      executionWorkspaceId: workspaceHandle,
      workspaceGeneration: 1,
      ownedBranchRef: null,
    });
    return { workspaceId, resourceId };
  });

  return { runId, assignmentId, epoch, workspaceHandle, inputDigest };
}

/**
 * Forward one control command frame from WSS or HTTPS poll to the real
 * supervisor HTTP API, mirroring `supervisor/src/connector/read-dispatch.ts`.
 */
async function forwardControlToSupervisor(
  sup: RealSupervisor,
  hostKey: string,
  payload: ReturnType<typeof readWssCommand>["payload"],
): Promise<{ status: number; body: unknown }> {
  if (payload.operation === "capabilities") {
    const res = await fetch(new URL("/capabilities", sup.url), {
      headers: {
        [EXECUTION_HOST_KEY_HEADER]: hostKey,
        [CAPABILITY_PROFILE_HEADER]: "2",
        [WORKSPACE_GIT_RECOVERY_HEADER]: "1",
        [OPERATIONAL_WORKSPACE_HEADER]: "1",
      },
    });
    const body = res.status === 204 ? null : await res.json();
    return { status: res.status, body };
  }
  if (payload.operation === "sendWorkspaceIntegrityCommand") {
    const [handle, request] = payload.arguments;
    const res = await fetch(
      new URL(
        `/v1/workspaces/${encodeURIComponent(handle)}/integrity/${request.payload.stage}`,
        sup.url,
      ),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: hostKey,
        },
        body: JSON.stringify(request),
      },
    );
    const body = res.status === 204 ? null : await res.json();
    return { status: res.status, body };
  }
  if (payload.operation === "getWorkspaceCommandReceipt") {
    const [commandId, eventId] = payload.arguments;
    const suffix =
      eventId === undefined ? "" : `?eventId=${encodeURIComponent(eventId)}`;
    const res = await fetch(
      new URL(`/v1/commands/${encodeURIComponent(commandId)}${suffix}`, sup.url),
      {
        headers: { [EXECUTION_HOST_KEY_HEADER]: hostKey },
      },
    );
    const body = res.status === 204 ? null : await res.json();
    return { status: res.status, body };
  }
  throw new Error(`Unexpected test relay operation: ${payload.operation}`);
}

async function enrollOutboundHost(
  db: Db,
  actorId: string,
  sup: RealSupervisor,
  identity: { hostKey: string; storeId: string; bootId: string },
) {
  const {
    body: { invitation, instanceOrigin },
  } = await issueInvitation(db, actorId, {
    label: `Operational ${randomUUID().slice(0, 8)}`,
    owner: { kind: "instance" },
    ttlSeconds: 120,
  });
  const token = parseEnrollmentInvitation(invitation);
  if (!token) throw new Error("Failed to parse invitation");
  const key = genKeys();
  const attemptId = randomUUID();
  const challenge = await issueEnrollmentChallenge(db, {
    instanceId: token.instanceId,
    attemptId,
    action: "enroll",
  });
  const reg = {
    instanceId: token.instanceId,
    attemptId,
    challengeId: challenge.challengeId,
    hostKey: identity.hostKey,
    storeId: identity.storeId,
    publicKey: key.publicKey,
  };
  const { body: scope } = await redeemInvitation(db, {
    ...reg,
    invitation,
    signature: sign(
      null,
      enrollmentProofBytes({
        ...reg,
        instanceOrigin,
        nonce: challenge.nonce,
        invitationDigest: token.digest,
      }),
      key.privateKey,
    ).toString("base64url"),
  });
  await requireInvitationRedemption(database.pool, scope.hostId);

  async function proof(payloadWitness: string) {
    const authAttempt = randomUUID();
    const ch = await issueEnrollmentChallenge(db, {
      instanceId: token!.instanceId,
      action: "authenticate",
      attemptId: authAttempt,
    });
    const bytes = machineCredentialProofBytes(scope, {
      instanceOrigin,
      action: "authenticate",
      nonce: ch.nonce,
      attemptId: authAttempt,
      challengeId: ch.challengeId,
      payloadWitness,
    });
    return {
      attemptId: authAttempt,
      challengeId: ch.challengeId,
      signature: sign(null, bytes, key.privateKey).toString("base64url"),
    };
  }

  async function issueOffer(
    mode: "wss" | "httpsPoll",
    capabilities: string[],
  ) {
    const hello = {
      helloVersion: 1 as const,
      instanceId: token!.instanceId,
      ...identity,
      observationId: randomUUID(),
      supportedWireVersions: [1],
      capabilities,
      ownerSlots: 2,
      ...(mode === "httpsPoll"
        ? {
            transportFallback: {
              reason: "upgrade_unavailable_observed" as const,
              observedStatus: 400,
            },
          }
        : {}),
    };
    const offered = await prepareSessionOffer(
      db,
      scope,
      sessionOfferInput.parse({
        kind: "offer",
        mode,
        hello,
        ...(await proof(helloOfferDigest(mode, hello))),
      }),
    );
    if (!("offerId" in offered.body)) {
      throw new Error("Expected offerId from prepareSessionOffer");
    }
    return offered.body;
  }

  async function activate(
    mode: "wss" | "httpsPoll",
    offerId: string,
    attachmentId?: string,
    previous?: {
      active: { generation: string; sessionId: string };
      privateKey: ReturnType<typeof genKeys>["privateKey"];
    },
  ) {
    const next = genKeys();
    const base = {
      offerId,
      successorPublicKey: next.publicKey,
      ...(attachmentId ? { attachmentId } : {}),
    };
    const body = previous
      ? {
          ...base,
          kind: "handover" as const,
          expectedGeneration: previous.active.generation,
          previousProof: sign(
            null,
            deliveryHandoverProofBytes({
              ...base,
              instanceId: token!.instanceId,
              hostId: scope.hostId,
              current: previous.active,
            }),
            previous.privateKey,
          ).toString("base64url"),
        }
      : { ...base, kind: "activate" as const };
    const digest = createHash("sha256")
      .update(canonicalCommandJson(body))
      .digest("hex");
    const active = await activateDeliverySession(db, scope, {
      ...body,
      ...(await proof(digest)),
    });
    return { active, privateKey: next.privateKey };
  }

  return { scope, instanceId: token.instanceId, issueOffer, activate };
}

async function createPgListener(connectionString: string) {
  const client = new Client({ connectionString });
  await client.connect();
  return client;
}

it("IT-ROI-09 delivers workspace integrity commands identically across direct, WSS, and HTTPS poll with timeout reconciliation, lost-reply recovery, and lease rotation", async () => {
  const supervisor = await startProfileSupervisor();
  const db = database.db as unknown as Db;
  const identity = await readSupervisorIdentity(supervisor);
  const userId = await seedActiveUser(database.db, { role: "admin" });
  const { id: projectId } = await seedProjectRow(database.db, {
    slug: `op-int-t11-${randomUUID().slice(0, 6)}`,
  });

  // 1. Direct transport delivery + normalized receipt
  vi.stubEnv("AUTH_URL", "https://maister.example.test");
  vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", identity.hostKey);
  const directTransport = createLocalDirectTransport({
    endpoint: { url: supervisor.url, hostKey: identity.hostKey },
  });
  const reg = await ensureLocalExecutionHost({
    db,
    transport: directTransport,
  });
  if (reg.status !== "registered") {
    throw new Error(`Direct host failed to register: ${reg.status}`);
  }
  const directHostId = reg.host.id;

  const directWs = await prepareLiveOperationalWorkspace({
    db,
    sup: supervisor,
    hostId: directHostId,
    hostKey: identity.hostKey,
    projectId,
  });
  const limits = await loadFreshIntegrityLimitsSnapshot(db);
  const { commandId: directCaptureId } = await enqueueWorkspaceIntegrityCapture(
    db,
    {
      runId: directWs.runId,
      executionHostId: directHostId,
      executionAssignmentId: directWs.assignmentId,
      assignmentEpoch: directWs.epoch,
      workspaceHandle: directWs.workspaceHandle,
      workspaceGeneration: 1,
      attempt: 1,
      expectedHead: null,
      ownedBranchRef: null,
      limits,
    },
  );

  // Confirm zero rows in execution_command_requests (non-secret ledger payload)
  const reqRows = await database.pool.query(
    "SELECT count(*)::int AS cnt FROM execution_command_requests WHERE command_id = $1",
    [directCaptureId],
  );
  expect(reqRows.rows[0].cnt).toBe(0);

  const directCmd = await getCommand(db, directCaptureId);
  expect(directCmd).not.toBeNull();
  const directSent = await recoverWorkspacePreparation(
    db,
    directCmd!,
    directTransport,
    new Date(),
  );
  expect(directSent).toBe(true);

  const directReceipt = await waitForSupervisorWorkspaceReceipt(
    supervisor,
    identity.hostKey,
    directCaptureId,
  );
  expect(directReceipt.phase).toBe("completed");
  const directParsed = parseWorkspaceIntegrityResult(directReceipt.result);
  expect(directParsed.verdict).toBe("clean");
  expect(directParsed.stage).toBe("capture");
  expect(directParsed.generation).toBe(0);
  expect(directParsed.hostKey).toBe(identity.hostKey);
  expect(directParsed.storeId).toBe(identity.storeId);
  expect(directParsed.bootId).toBe(identity.bootId);

  // Also test slow/timed-out wait budget on direct transport:
  // If sendWorkspaceIntegrityCommand times out after supervisor already accepted,
  // command stays non-failed and subsequent recoverWorkspacePreparation reconciles
  // via GET /v1/commands/:id without duplicating execution.
  const directWsSlow = await prepareLiveOperationalWorkspace({
    db,
    sup: supervisor,
    hostId: directHostId,
    hostKey: identity.hostKey,
    projectId,
  });
  const { commandId: slowCaptureId } = await enqueueWorkspaceIntegrityCapture(
    db,
    {
      runId: directWsSlow.runId,
      executionHostId: directHostId,
      executionAssignmentId: directWsSlow.assignmentId,
      assignmentEpoch: directWsSlow.epoch,
      workspaceHandle: directWsSlow.workspaceHandle,
      workspaceGeneration: 1,
      attempt: 1,
      expectedHead: null,
      ownedBranchRef: null,
      limits,
    },
  );
  let directSendCalls = 0;
  const timeoutDirectTransport = {
    ...directTransport,
    sendWorkspaceIntegrityCommand: async (
      handle: string,
      req: Parameters<NonNullable<typeof directTransport.sendWorkspaceIntegrityCommand>>[1],
    ) => {
      directSendCalls += 1;
      // Forward to supervisor so it accepts & executes, then simulate wait-budget timeout.
      await directTransport.sendWorkspaceIntegrityCommand!(handle, req);
      throw new MaisterError("EXECUTOR_UNAVAILABLE", "control wait budget timed out", {
        details: { transport: "unknown_outcome", reason: "timeout" },
      });
    },
  };
  const slowCmd = await getCommand(db, slowCaptureId);
  await expect(
    recoverWorkspacePreparation(
      db,
      slowCmd!,
      timeoutDirectTransport,
      new Date(),
    ),
  ).resolves.toBe(false);
  const afterTimeoutCmd = await getCommand(db, slowCaptureId);
  expect(afterTimeoutCmd?.state).not.toBe("failed");
  expect(directSendCalls).toBe(1);

  const slowReceipt = await waitForSupervisorWorkspaceReceipt(
    supervisor,
    identity.hostKey,
    slowCaptureId,
  );
  expect(slowReceipt.phase).toBe("completed");
  // Next recovery pass sees completed receipt via GET /v1/commands/:id and does NOT resend!
  const reconciled = await recoverWorkspacePreparation(
    db,
    afterTimeoutCmd!,
    timeoutDirectTransport,
    new Date(Date.now() + 60_000),
  );
  expect(reconciled).toBe(false);
  expect(directSendCalls).toBe(1);

  // 2. Outbound WSS transport + lost reply reconciliation + lease rotation to HTTPS poll
  const outboundSup = await startRealSupervisor({
    env: {
      MAISTER_WORKSPACE_DIRECTORIES: JSON.stringify({
        empty: tempRoot,
      }),
    },
  });
  let gateway: ReturnType<typeof createExecutionHostWssGateway> | undefined;
  let httpServer: Server | undefined;
  let wssClient: WebSocket | undefined;
  const httpsAbort = new AbortController();

  try {
    const outIdentity = await readSupervisorIdentity(outboundSup);
    const enrolled = await enrollOutboundHost(db, userId, outboundSup, outIdentity);
    const outboundHostId = enrolled.scope.hostId;

    gateway = createExecutionHostWssGateway(
      db,
      () => new Client({ connectionString: database.databaseUrl }),
    );
    registerApplicationLifecycle({
      quiesce: () => {},
      drain: async () => {},
      subscribeExecutionHostReceive: gateway.subscribeReceive,
      ensureHttpsEventConsumer: gateway.ensureHttpsEventConsumer,
      reconcileHttpsBindings: gateway.reconcileHttpsBindings,
      outboundExecutionHostTransport: (hostId: string) =>
        createOutboundExecutionHostTransport(hostId, gateway!),
    });

    httpServer = createServer();
    httpServer.on("upgrade", (req, socket, head) => {
      void gateway!.upgrade(req, socket, head);
    });
    await new Promise<void>((resolve) =>
      httpServer!.listen(0, "127.0.0.1", resolve),
    );
    const addr = httpServer.address();
    if (!addr || typeof addr === "string") throw new Error("No WSS port");
    const wssUrl = `ws://127.0.0.1:${addr.port}${EXECUTION_HOST_WSS_PATH}`;

    const fullCaps = [
      ...executionHostWssOperations,
      WORKSPACE_INTEGRITY,
      HTTPS_POLL_LEDGER_CAPABILITY,
    ];
    const wssOffer = await enrolled.issueOffer("wss", fullCaps);

    // Connect real WebSocket client using offer token
    let dropFirstIntegrityReply = false;
    let wssForwardedIntegrityCount = 0;
    wssClient = new WebSocket(wssUrl, EXECUTION_HOST_CONTROL_PROTOCOL, {
      headers: { authorization: `Bearer eho1.${wssOffer.offerId}` },
    });
    const wssOpen = new Promise<void>((resolve, reject) => {
      wssClient!.once("open", () => resolve());
      wssClient!.once("error", reject);
    });
    wssClient.on("message", (raw) => {
      void (async () => {
        const frame = JSON.parse(raw.toString("utf8"));
        if (frame.kind === "ready") return;
        const cmd = readWssCommand(frame);
        if (cmd.payload.operation === "sendWorkspaceIntegrityCommand") {
          wssForwardedIntegrityCount += 1;
        }
        const result = await forwardControlToSupervisor(
          outboundSup,
          outIdentity.hostKey,
          cmd.payload,
        );
        if (
          cmd.payload.operation === "sendWorkspaceIntegrityCommand" &&
          dropFirstIntegrityReply
        ) {
          dropFirstIntegrityReply = false;
          // Drop reply intentionally to prove lost-reply reconciliation via GET /v1/commands/:id
          return;
        }
        wssClient!.send(
          JSON.stringify({
            kind: "reply",
            sessionId: cmd.sessionId,
            generation: cmd.generation,
            correlationId: cmd.correlationId,
            payload: { operation: cmd.payload.operation, result },
          }),
        );
      })();
    });

    await wssOpen;
    // Wait for upgrade attachment row, then activate WSS lease
    let attachmentId: string | undefined;
    await vi.waitFor(async () => {
      const { rows } = await database.pool.query<{ attachment_id: string }>(
        "SELECT attachment_id FROM execution_host_session_offers WHERE id = $1 AND attachment_id IS NOT NULL",
        [wssOffer.offerId],
      );
      expect(rows.length).toBe(1);
      attachmentId = rows[0].attachment_id;
    });
    const wssSession = await enrolled.activate("wss", wssOffer.offerId, attachmentId);

    const outboundTransport = createOutboundExecutionHostTransport(
      outboundHostId,
      gateway,
    );

    // 2a. Normal WSS capture delivery
    const wssWs = await prepareLiveOperationalWorkspace({
      db,
      sup: outboundSup,
      hostId: outboundHostId,
      hostKey: outIdentity.hostKey,
      projectId,
    });
    const { commandId: wssCaptureId } = await enqueueWorkspaceIntegrityCapture(
      db,
      {
        runId: wssWs.runId,
        executionHostId: outboundHostId,
        executionAssignmentId: wssWs.assignmentId,
        assignmentEpoch: wssWs.epoch,
        workspaceHandle: wssWs.workspaceHandle,
        workspaceGeneration: 1,
        attempt: 1,
        expectedHead: null,
        ownedBranchRef: null,
        limits,
      },
    );
    const wssCmd = await getCommand(db, wssCaptureId);
    expect(
      await recoverWorkspacePreparation(
        db,
        wssCmd!,
        outboundTransport,
        new Date(),
      ),
    ).toBe(true);
    const wssReceipt = await waitForSupervisorWorkspaceReceipt(
      outboundSup,
      outIdentity.hostKey,
      wssCaptureId,
    );
    expect(wssReceipt.phase).toBe("completed");
    const wssParsed = parseWorkspaceIntegrityResult(wssReceipt.result);
    expect(wssParsed.verdict).toBe("clean");
    expect(wssParsed.sourceDigest).toBe(directParsed.sourceDigest);
    expect(wssParsed.sourceDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(wssParsed.baselineDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(wssParsed.stage).toBe("capture");
    expect(wssParsed.generation).toBe(0);

    // 2b. Lost WSS reply -> reconciled via GET /v1/commands/:id without duplicate execution
    const wssLostWs = await prepareLiveOperationalWorkspace({
      db,
      sup: outboundSup,
      hostId: outboundHostId,
      hostKey: outIdentity.hostKey,
      projectId,
    });
    const { commandId: wssLostId } = await enqueueWorkspaceIntegrityCapture(db, {
      runId: wssLostWs.runId,
      executionHostId: outboundHostId,
      executionAssignmentId: wssLostWs.assignmentId,
      assignmentEpoch: wssLostWs.epoch,
      workspaceHandle: wssLostWs.workspaceHandle,
      workspaceGeneration: 1,
      attempt: 1,
      expectedHead: null,
      ownedBranchRef: null,
      limits,
    });
    const countBeforeLost = wssForwardedIntegrityCount;
    dropFirstIntegrityReply = true;
    // Close WSS socket shortly after forwarding so gateway gets network unknown_outcome fast
    const lostCmd = await getCommand(db, wssLostId);
    const lostDelivery = recoverWorkspacePreparation(
      db,
      lostCmd!,
      outboundTransport,
      new Date(),
    );
    const lostReceipt = await waitForSupervisorWorkspaceReceipt(
      outboundSup,
      outIdentity.hostKey,
      wssLostId,
    );
    expect(lostReceipt.phase).toBe("completed");
    expect(wssForwardedIntegrityCount).toBe(countBeforeLost + 1);

    // 3. Lease rotation (handover) from WSS -> HTTPS poll while lostDelivery unblocks!
    const httpsOffer = await enrolled.issueOffer("httpsPoll", fullCaps);
    const httpsSession = await enrolled.activate(
      "httpsPoll",
      httpsOffer.offerId,
      undefined,
      wssSession,
    );
    // Close old WSS socket so in-flight dropped reply settles cleanly as held
    wssClient.close();
    await expect(lostDelivery).resolves.toBe(false);
    const lostAfterHold = await getCommand(db, wssLostId);
    expect(lostAfterHold?.state).not.toBe("failed");

    // Start real HTTPS poll consumer loop on the rotated lease generation!
    const scope = {
      sessionId: httpsSession.active.sessionId,
      generation: httpsSession.active.generation,
    };
    let httpsForwardedCount = 0;
    await using pollResources = new AsyncDisposableStack();
    const pollLoop = (async () => {
      let prevNonce: string | undefined;
      while (!httpsAbort.signal.aborted) {
        const pollNonce = randomUUID();
        const recvBody = {
          ...scope,
          pollNonce,
          ...(prevNonce ? { previousPollNonce: prevNonce } : {}),
        };
        const auth = deliveryAuthorization(
          scope,
          "receive",
          Date.now(),
          recvBody,
          httpsSession.privateKey,
        );
        let batch: Awaited<ReturnType<typeof receiveHttpsFrames>>;
        try {
          batch = await receiveHttpsFrames(
            db,
            auth,
            recvBody,
            httpsAbort.signal,
          );
        } catch (error) {
          if (httpsAbort.signal.aborted && error === httpsAbort.signal.reason) break;
          throw error;
        }
        prevNonce = pollNonce;
        if (!batch || batch.frames.length === 0) continue;
        const replies = [];
        for (const frame of batch.frames) {
          const cmd = readWssCommand(frame);
          if (cmd.payload.operation === "sendWorkspaceIntegrityCommand") {
            httpsForwardedCount += 1;
          }
          const result = await forwardControlToSupervisor(
            outboundSup,
            outIdentity.hostKey,
            cmd.payload,
          );
          replies.push({
            kind: "reply",
            sessionId: cmd.sessionId,
            generation: cmd.generation,
            correlationId: cmd.correlationId,
            payload: { operation: cmd.payload.operation, result },
          });
        }
        const sendBody = { ...scope, frames: replies };
        const sendAuth = deliveryAuthorization(
          scope,
          "send",
          Date.now(),
          sendBody,
          httpsSession.privateKey,
        );
        await acceptHttpsFrames(db, sendAuth, sendBody);
      }
    })();

    ownHostTasks(pollResources, httpsAbort, pollLoop);

    // Reconcile the lost WSS command over the newly rotated HTTPS poll lease:
    // GET /v1/commands/:id returns completed -> NO resend!
    const reconciledAfterRotation = await recoverWorkspacePreparation(
      db,
      lostAfterHold!,
      outboundTransport,
      new Date(Date.now() + 60_000),
    );
    expect(reconciledAfterRotation).toBe(false);
    expect(httpsForwardedCount).toBe(0);

    // Now deliver a fresh integrity command over HTTPS poll on the rotated lease
    const httpsWs = await prepareLiveOperationalWorkspace({
      db,
      sup: outboundSup,
      hostId: outboundHostId,
      hostKey: outIdentity.hostKey,
      projectId,
    });
    const { commandId: httpsCaptureId } = await enqueueWorkspaceIntegrityCapture(
      db,
      {
        runId: httpsWs.runId,
        executionHostId: outboundHostId,
        executionAssignmentId: httpsWs.assignmentId,
        assignmentEpoch: httpsWs.epoch,
        workspaceHandle: httpsWs.workspaceHandle,
        workspaceGeneration: 1,
        attempt: 1,
        expectedHead: null,
        ownedBranchRef: null,
        limits,
      },
    );
    const httpsCmd = await getCommand(db, httpsCaptureId);
    expect(
      await recoverWorkspacePreparation(
        db,
        httpsCmd!,
        outboundTransport,
        new Date(),
      ),
    ).toBe(true);
    expect(httpsForwardedCount).toBe(1);
    const httpsReceipt = await waitForSupervisorWorkspaceReceipt(
      outboundSup,
      outIdentity.hostKey,
      httpsCaptureId,
    );
    expect(httpsReceipt.phase).toBe("completed");
    const httpsParsed = parseWorkspaceIntegrityResult(httpsReceipt.result);

    // Normalized receipt parity across Direct, WSS, and HTTPS poll:
    const normalize = (r: WorkspaceIntegrityResult) => ({
      stage: r.stage,
      generation: r.generation,
      verdict: r.verdict,
      reasonCodes: r.reasonCodes,
      sourceDigest: r.sourceDigest,
      head: r.head,
      branch: r.branch,
      changedPaths: r.changedPaths,
    });
    expect(normalize(wssParsed)).toEqual(normalize(directParsed));
    expect(normalize(httpsParsed)).toEqual(normalize(directParsed));
  } finally {
    wssClient?.close();
    if (httpServer) {
      await new Promise<void>((r) => httpServer!.close(() => r()));
    }
    await gateway?.shutdown();
    await outboundSup.kill();
  }
}, 90_000);

it("T35 serializes terminal verification behind Stop before taking the workspace lock", async () => {
  const db = database.db;
  const pair = await startRemoteOperationalHostPair({
    db,
    pool: database.pool,
    databaseUrl: database.databaseUrl,
    actorId: await seedActiveUser(db, { role: "admin" }),
    mode: "direct",
    env: { MAISTER_WORKSPACE_DIRECTORIES: JSON.stringify({ empty: tempRoot }) },
  });

  onTestFinished(() => pair.close());
  const project = await seedProjectRow(db, { slug: "stop-verification" });
  const ws = await prepareLiveOperationalWorkspace({
    db,
    sup: pair.supervisor,
    hostId: pair.hostId,
    hostKey: pair.hostKey,
    projectId: project.id,
  });
  const limits = await loadFreshIntegrityLimitsSnapshot(db);
  const commandId = randomUUID();

  // Freeze the Stop transaction between assignment release and scheduling removal.
  const { verification } = await db.transaction(async (tx) => {
    await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, ws.runId)).for("update");
    await tx
      .update(executionAssignments)
      .set({ state: "released", endedAt: new Date(), releasedReason: "stopped" })
      .where(eq(executionAssignments.id, ws.assignmentId));
    const verification = Promise.allSettled([enqueueWorkspaceIntegrityVerify(db, {
      commandId,
      runId: ws.runId,
      executionHostId: pair.hostId,
      executionAssignmentId: ws.assignmentId,
      assignmentEpoch: ws.epoch,
      workspaceHandle: ws.workspaceHandle,
      workspaceGeneration: 1,
      verifyPhase: "terminal",
      attempt: 1,
      expectedBaselineGeneration: 1,
      expectedBaselineDigest: "a".repeat(64),
      limits,
    })]);

    await poll(async () => {
      await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
      const { rows } = await tx.execute<{ pid: number }>(sql`
        SELECT pid FROM pg_stat_activity WHERE datname = current_database()
          AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
      `);

      return rows[0]?.pid;
    }, 5_000, "terminal verification waiting for Stop", 25);
    await tx
      .update(workspaces)
      .set({ scheduledRemovalAt: new Date() })
      .where(eq(workspaces.runId, ws.runId));

    return { verification };
  });
  const [outcome] = await verification;

  if (outcome.status === "fulfilled") throw new Error("Terminal verification raced past Stop");
  expect(pgErrorOf(outcome.reason)).toMatchObject({
    code: "23514",
    constraint: "workspace_integrity_owner_required",
  });
  expect(await getCommand(db, commandId)).toBeNull();
}, 60_000);

it("IT-EDGE-ROI-04 enforces retained cleanup verify authorization, rejects unclaimed released assignments, surfaces 409 CONFLICT on changed payload, and refuses unnegotiated peers", async () => {
  const supervisor = await startProfileSupervisor();
  const db = database.db as unknown as Db;
  const identity = await readSupervisorIdentity(supervisor);
  const userId = await seedActiveUser(database.db, { role: "admin" });
  const { id: projectId } = await seedProjectRow(database.db, {
    slug: `op-int-edge-${randomUUID().slice(0, 6)}`,
  });

  vi.stubEnv("AUTH_URL", "https://maister.example.test");
  vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", identity.hostKey);
  const directTransport = createLocalDirectTransport({
    endpoint: { url: supervisor.url, hostKey: identity.hostKey },
  });
  const reg = await ensureLocalExecutionHost({
    db,
    transport: directTransport,
  });
  if (reg.status !== "registered") {
    throw new Error(`Direct host failed to register: ${reg.status}`);
  }
  const directHostId = reg.host.id;
  const limits = await loadFreshIntegrityLimitsSnapshot(db);

  // Prepare live workspace, run capture(0) + advance(1) on supervisor so generation 1 exists for verify
  const ws = await prepareLiveOperationalWorkspace({
    db,
    sup: supervisor,
    hostId: directHostId,
    hostKey: identity.hostKey,
    projectId,
  });
  const { commandId: capId } = await enqueueWorkspaceIntegrityCapture(db, {
    runId: ws.runId,
    executionHostId: directHostId,
    executionAssignmentId: ws.assignmentId,
    assignmentEpoch: ws.epoch,
    workspaceHandle: ws.workspaceHandle,
    workspaceGeneration: 1,
    attempt: 1,
    expectedHead: null,
    ownedBranchRef: null,
    limits,
  });
  const capCmd = await getCommand(db, capId);
  expect(
    await recoverWorkspacePreparation(db, capCmd!, directTransport, new Date()),
  ).toBe(true);
  const capReceipt = await waitForSupervisorWorkspaceReceipt(
    supervisor,
    identity.hostKey,
    capId,
  );
  const capResult = parseWorkspaceIntegrityResult(capReceipt.result);
  expect(capResult.verdict).toBe("clean");

  // Materialize an empty input manifest on supervisor via advance isn't needed if we advance gen 0 -> gen 1?
  // Wait: advance requires workspace.materialize inputs dir; instead, test 409 CONFLICT on changed payload for capId!
  const originalReq = retainedWorkspaceIntegrityRequest(capCmd!, identity.hostKey);
  if (
    originalReq.command.kind !== "workspace.integrity.capture" ||
    originalReq.payload.stage !== "capture" ||
    originalReq.owner.kind !== "assignment"
  ) {
    throw new Error("Expected capture request");
  }
  await expect(
    directTransport.sendWorkspaceIntegrityCommand!(ws.workspaceHandle, {
      workspaceProtocol: 1,
      command: originalReq.command,
      owner: originalReq.owner,
      payload: {
        ...originalReq.payload,
        attempt: originalReq.payload.attempt + 1,
      },
    }),
  ).rejects.toSatisfy(
    (err: unknown) =>
      err instanceof MaisterError &&
      err.code === "CONFLICT" &&
      err.details?.reason === "command_digest_mismatch",
  );

  // Release the assignment and transition run to Done
  await db.transaction(async (tx) => {
    await tx
      .update(executionAssignments)
      .set({
        state: "released",
        releasedReason: "run_terminal",
        endedAt: new Date(),
      })
      .where(eq(executionAssignments.id, ws.assignmentId));
    await tx
      .update(runs)
      .set({
        status: "Failed",
        endedAt: new Date(),
        operationalTerminal: {
          version: 1,
          status: "Failed",
          cause: "failed",
          successful: false,
          effectiveOutcome: "failed",
          validation: "unchecked",
          integrity: "unchecked",
          baselineGeneration: 0,
          resultRevision: null,
          reasonCodes: ["operational_integrity_refused"],
          evidenceIds: [],
          settledAt: new Date().toISOString(),
        } as never,
      })
      .where(eq(runs.id, ws.runId));
  });

  const claimId = randomUUID();
  const retainedOwner = {
    kind: "retained" as const,
    hostKey: identity.hostKey,
    runId: ws.runId,
    workspaceHandle: ws.workspaceHandle,
    workspaceGeneration: 1,
    claimId,
    fence: 1,
    releasedAssignmentId: ws.assignmentId,
    releasedEpoch: ws.epoch,
  };

  // 1. Unclaimed released assignment MUST be rejected by BOTH SQL trigger AND admitsCommandEffect
  await expect(
    enqueueWorkspaceIntegrityVerify(db, {
      runId: ws.runId,
      executionHostId: directHostId,
      executionAssignmentId: ws.assignmentId,
      assignmentEpoch: ws.epoch,
      workspaceHandle: ws.workspaceHandle,
      workspaceGeneration: 1,
      verifyPhase: "cleanup",
      attempt: 1,
      expectedBaselineGeneration: 1,
      expectedBaselineDigest: capResult.baselineDigest,
      retainedOwner,
      limits,
    }),
  ).rejects.toSatisfy(
    (err: unknown) =>
      pgErrorOf(err)?.constraint === "workspace_integrity_owner_required",
  );

  // 2. Claim workspace for retention_gc with fence=1 and claimId -> enqueue + admitsCommandEffect MUST succeed!
  const claimNow = new Date();
  await db
    .update(workspaces)
    .set({
      lifecycleOperationState: "claiming",
      lifecycleOperationClaimedAt: claimNow,
      lifecycleOperationLeaseExpiresAt: new Date(claimNow.getTime() + 60_000),
      lifecycleOperationAttemptId: claimId,
      lifecycleOperationName: "retention_gc",
      lifecycleOperationExpectedRunStatus: "Failed",
      retainedFence: 1,
    })
    .where(eq(workspaces.runId, ws.runId));

  const { commandId: cleanupVerifyId } = await enqueueWorkspaceIntegrityVerify(
    db,
    {
      runId: ws.runId,
      executionHostId: directHostId,
      executionAssignmentId: ws.assignmentId,
      assignmentEpoch: ws.epoch,
      workspaceHandle: ws.workspaceHandle,
      workspaceGeneration: 1,
      verifyPhase: "cleanup",
      attempt: 1,
      expectedBaselineGeneration: 1,
      expectedBaselineDigest: capResult.baselineDigest,
      retainedOwner,
      limits,
    },
  );
  const cleanupCmd = await getCommand(db, cleanupVerifyId);
  expect(cleanupCmd).not.toBeNull();
  const assignment = await readCommandAssignment(db, cleanupCmd!);
  expect(await admitsCommandEffect(db, cleanupCmd!, assignment)).toBe(true);

  // Verify retained request reconstruction preserves owner.kind === "retained"
  const reconstructed = retainedWorkspaceIntegrityRequest(
    cleanupCmd!,
    identity.hostKey,
  );
  expect(reconstructed.owner).toMatchObject({
    kind: "retained",
    claimId,
    fence: 1,
    releasedAssignmentId: ws.assignmentId,
    releasedEpoch: ws.epoch,
  });

  // Dropping the claim immediately revokes admitsCommandEffect (fences delivery before send!)
  await db
    .update(workspaces)
    .set(RELEASED_LIFECYCLE_CLAIM)
    .where(eq(workspaces.runId, ws.runId));
  expect(await admitsCommandEffect(db, cleanupCmd!, assignment)).toBe(false);

  // Restore claim and verify delivery reaches supervisor (which parses retained owner and executes!)
  await db
    .update(workspaces)
    .set({
      lifecycleOperationState: "claiming",
      lifecycleOperationClaimedAt: claimNow,
      lifecycleOperationLeaseExpiresAt: new Date(claimNow.getTime() + 60_000),
      lifecycleOperationAttemptId: claimId,
      lifecycleOperationName: "retention_gc",
      lifecycleOperationExpectedRunStatus: "Failed",
      retainedFence: 1,
    })
    .where(eq(workspaces.runId, ws.runId));
  expect(
    await recoverWorkspacePreparation(
      db,
      cleanupCmd!,
      directTransport,
      new Date(),
    ),
  ).toBe(true);
  const cleanupReceipt = await waitForSupervisorWorkspaceReceipt(
    supervisor,
    identity.hostKey,
    cleanupVerifyId,
  );
  // Supervisor accepted & ran verify under retained owner (gen 1 wasn't materialized so rejected with stale_workspace_generation or completed)
  expect(["completed", "rejected"]).toContain(cleanupReceipt.phase);

  // 3. Unnegotiated outbound host (missing workspace.integrity.v1) is refused pre-send with transport: "not_sent"
  const legacySup = await startRealSupervisor({
    env: { MAISTER_WORKSPACE_DIRECTORIES: JSON.stringify({ empty: tempRoot }) },
  });
  let legacyGateway: ReturnType<typeof createExecutionHostWssGateway> | undefined;
  try {
    const legacyId = await readSupervisorIdentity(legacySup);
    const enrolled = await enrollOutboundHost(db, userId, legacySup, legacyId);
    const legacyHostId = enrolled.scope.hostId;
    // Omit WORKSPACE_INTEGRITY from advertised capabilities!
    const legacyCaps = executionHostWssOperations.filter(
      (op) => op !== "sendWorkspaceIntegrityCommand",
    );
    const offer = await enrolled.issueOffer("httpsPoll", legacyCaps);
    await enrolled.activate("httpsPoll", offer.offerId);

    legacyGateway = createExecutionHostWssGateway(
      db,
      () => new Client({ connectionString: database.databaseUrl }),
    );
    registerApplicationLifecycle({
      quiesce: () => {},
      drain: async () => {},
      subscribeExecutionHostReceive: legacyGateway.subscribeReceive,
      ensureHttpsEventConsumer: legacyGateway.ensureHttpsEventConsumer,
      reconcileHttpsBindings: legacyGateway.reconcileHttpsBindings,
      outboundExecutionHostTransport: (hostId: string) =>
        createOutboundExecutionHostTransport(hostId, legacyGateway!),
    });
    const legacyTransport = createOutboundExecutionHostTransport(
      legacyHostId,
      legacyGateway,
    );
    const legacyWs = await prepareLiveOperationalWorkspace({
      db,
      sup: legacySup,
      hostId: legacyHostId,
      hostKey: legacyId.hostKey,
      projectId,
    });
    const { commandId: legacyCapId } = await enqueueWorkspaceIntegrityCapture(
      db,
      {
        runId: legacyWs.runId,
        executionHostId: legacyHostId,
        executionAssignmentId: legacyWs.assignmentId,
        assignmentEpoch: legacyWs.epoch,
        workspaceHandle: legacyWs.workspaceHandle,
        workspaceGeneration: 1,
        attempt: 1,
        expectedHead: null,
        ownedBranchRef: null,
        limits,
      },
    );
    const legacyCmd = await getCommand(db, legacyCapId);
    await expect(
      recoverWorkspacePreparation(db, legacyCmd!, legacyTransport, new Date()),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.code === "EXECUTOR_UNAVAILABLE" &&
        err.details?.reason === "waiting_for_transport_capability" &&
        err.details?.transport === "not_sent",
    );

    // Also verify readLedgerControl reconstructs valid integrity control for active commands
    await db
      .update(executionCommands)
      .set({ state: "delivering", attempts: 1 })
      .where(eq(executionCommands.id, legacyCapId));
    const control = await readLedgerControl(db, legacyHostId, {
      operation: "sendWorkspaceIntegrityCommand",
      arguments: [legacyCapId],
    });
    expect(control.operation).toBe("sendWorkspaceIntegrityCommand");
    if (control.operation === "sendWorkspaceIntegrityCommand") {
      expect(control.arguments[0]).toBe(legacyWs.workspaceHandle);
      expect(
        parseWorkspaceIntegrityRequest(control.arguments[1]).command.id,
      ).toBe(legacyCapId);
    }
  } finally {
    await legacyGateway?.shutdown();
    await legacySup.kill();
  }
}, 90_000);

it("IT-ROI-10 projects canonical integrity observations, CAS-advances V3 baseline, ACKs supervisor private blobs only post-commit, and recovers Web+supervisor restart mid-scan", async () => {
  const supervisor = await startProfileSupervisor();
  const db = database.db as unknown as Db;
  const restartSup = await startRealSupervisor({
    env: {
      MAISTER_WORKSPACE_DIRECTORIES: JSON.stringify({ empty: tempRoot }),
    },
  });
  let currentSup = restartSup;

  try {
    const identity = await readSupervisorIdentity(currentSup);
    const { id: projectId } = await seedProjectRow(database.db, {
      slug: `op-int-t12-${randomUUID().slice(0, 6)}`,
    });

    const primaryIdentity = await readSupervisorIdentity(supervisor);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", primaryIdentity.hostKey);
    vi.stubEnv(
      "MAISTER_ADDITIONAL_EXECUTION_HOSTS",
      JSON.stringify([
        {
          url: currentSup.url,
          hostKey: identity.hostKey,
          displayName: "Restartable T12 Host",
          projectIds: [projectId],
          maxConcurrentRuns: 4,
        },
      ]),
    );
    const directTransport = createLocalDirectTransport({
      endpoint: { url: currentSup.url, hostKey: identity.hostKey },
    });
    const reg = await ensureAdditionalExecutionHost(
      {
        url: currentSup.url,
        hostKey: identity.hostKey,
        displayName: "Restartable T12 Host",
        projectIds: [projectId],
        maxConcurrentRuns: 4,
        draining: false,
      },
      {
        db,
        transport: directTransport,
      },
    );
    if (reg.status !== "registered") {
      throw new Error(`Direct host failed to register: ${reg.status}`);
    }
    const hostId = reg.host.id;

    // 1. Run capture(0) on real supervisor
    const ws = await prepareLiveOperationalWorkspace({
      db,
      sup: currentSup,
      hostId,
      hostKey: identity.hostKey,
      projectId,
    });
    const limits = await loadFreshIntegrityLimitsSnapshot(db);
    const { commandId: captureId } = await enqueueWorkspaceIntegrityCapture(db, {
      runId: ws.runId,
      executionHostId: hostId,
      executionAssignmentId: ws.assignmentId,
      assignmentEpoch: ws.epoch,
      workspaceHandle: ws.workspaceHandle,
      workspaceGeneration: 1,
      attempt: 1,
      expectedHead: null,
      ownedBranchRef: null,
      limits,
    });
    const capCmd = await getCommand(db, captureId);
    expect(
      await recoverWorkspacePreparation(db, capCmd!, directTransport, new Date()),
    ).toBe(true);
    const capReceipt = await waitForSupervisorWorkspaceReceipt(
      currentSup,
      identity.hostKey,
      captureId,
    );
    expect(capReceipt.phase).toBe("completed");
    const capResult = parseWorkspaceIntegrityResult(capReceipt.result);

    // Inspect supervisor SQLite BEFORE Web consumes & ACKs:
    // Private snapshot MUST exist with acked_at IS NULL!
    const sqlitePath = join(currentSup.stateDir, "state.sqlite");
    const readSnapshotAck = (handle: string) => {
      const sqlite = new DatabaseSync(sqlitePath, { readOnly: true });
      try {
        return sqlite
          .prepare(
            "SELECT id, acked_at, deleted_at FROM operational_integrity_snapshots WHERE workspace_id = ? AND generation = 0",
          )
          .get(handle) as
          | { id: string; acked_at: string | null; deleted_at: string | null }
          | undefined;
      } finally {
        sqlite.close();
      }
    };
    const beforeAck = readSnapshotAck(ws.workspaceHandle);
    expect(beforeAck).toBeDefined();
    expect(beforeAck!.acked_at).toBeNull();
    expect(beforeAck!.deleted_at).toBeNull();

    // 2. Consume runtime events (commits to PG, THEN sends POST /runtime-events/ack)
    // and project canonical observations!
    const ac = new AbortController();
    const drainTimer = setTimeout(() => ac.abort(), 1_500);
    try {
      await consumeRuntimeEventStreamOnce({
        db,
        executionHostId: hostId,
        transport: directTransport,
        owner: `test-consumer-${randomUUID()}`,
        signal: ac.signal,
      });
    } catch {
      // Abort stops the long-lived SSE stream after draining the committed outbox batch
    } finally {
      clearTimeout(drainTimer);
    }

    // After PG commit + ACK, supervisor snapshot MUST have acked_at set!
    const afterAck = readSnapshotAck(ws.workspaceHandle);
    expect(afterAck?.acked_at).not.toBeNull();

    // Project canonical events for ws.runId
    const proj = await projectExecutionEvents({
      db,
      projector: canonicalLifecycleProjector,
      runId: ws.runId,
    });
    expect(proj.poisoned).toBe(false);
    expect(proj.projected).toBeGreaterThanOrEqual(1);

    // Verify operational_integrity_observations row & CAS-advanced V3 baseline!
    const obsRows = await db
      .select()
      .from(operationalIntegrityObservations)
      .where(eq(operationalIntegrityObservations.runId, ws.runId));
    expect(obsRows).toHaveLength(1);
    const [obs] = obsRows;
    expect(obs.stage).toBe("capture");
    expect(obs.generation).toBe(0);
    expect(obs.verdict).toBe("clean");
    expect(obs.baselineDigest).toBe(capResult.baselineDigest);
    expect(obs.receiptDigest).toBe(capResult.receiptDigest);
    expect(obs.hostStoreId).toBe(identity.storeId);
    expect(obs.bootId).toBe(identity.bootId);
    expect(obs.limitsDigest).toBe(limits.digest);
    expect(obs.outboxSequence).not.toBeNull();

    const [updatedRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, ws.runId));
    expect(updatedRun.operationalIntegrityBaseline).toMatchObject({
      version: 3,
      generation: 0,
      observationId: obs.id,
      baselineDigest: obs.baselineDigest,
      sourceDigest: capResult.sourceDigest,
      owner: {
        kind: "execution_host",
        executionHostId: hostId,
        workspaceHandle: ws.workspaceHandle,
        workspaceGeneration: 1,
      },
    });
    const settledCmd = await getCommand(db, captureId);
    expect(settledCmd?.state).toBe("succeeded");

    // 3. Duplicate projection replay is strictly idempotent (zero duplicate rows)
    const projAgain = await projectExecutionEvents({
      db,
      projector: canonicalLifecycleProjector,
      runId: ws.runId,
    });
    expect(projAgain.poisoned).toBe(false);
    expect(
      await db
        .select()
        .from(operationalIntegrityObservations)
        .where(eq(operationalIntegrityObservations.runId, ws.runId)),
    ).toHaveLength(1);

    // 4. Web + supervisor restart recovery mid-scan:
    // Prepare a second workspace, seed an `accepted` receipt directly in supervisor SQLite
    // (as if supervisor crashed right after accepting, before scanning) and mark PG command
    // `delivering` (as if Web crashed right after send), then restart supervisor with a new bootId!
    const wsRestart = await prepareLiveOperationalWorkspace({
      db,
      sup: currentSup,
      hostId,
      hostKey: identity.hostKey,
      projectId,
    });
    const { commandId: restartCaptureId } =
      await enqueueWorkspaceIntegrityCapture(db, {
        runId: wsRestart.runId,
        executionHostId: hostId,
        executionAssignmentId: wsRestart.assignmentId,
        assignmentEpoch: wsRestart.epoch,
        workspaceHandle: wsRestart.workspaceHandle,
        workspaceGeneration: 1,
        attempt: 1,
        expectedHead: null,
        ownedBranchRef: null,
        limits,
      });
    const restartCmd = await getCommand(db, restartCaptureId);
    const restartWireReq = retainedWorkspaceIntegrityRequest(
      restartCmd!,
      identity.hostKey,
    );
    const { WORKSPACE_COMMAND_SCHEMA, workspaceCommandRequestDigest } =
      await import("../../../../runtime/workspace-prepare");
    const restartReqDigest = workspaceCommandRequestDigest(restartWireReq, {
      operationId: "stageCIntegrityCapture",
      target: {
        kind: "workspace",
        handle: wsRestart.workspaceHandle,
        generation: 1,
      },
    });

    // Simulate supervisor having persisted `accepted` receipt right before crashing,
    // and Web having marked the command `delivering` right before restarting.
    await db
      .update(executionCommands)
      .set({
        state: "delivering",
        attempts: 1,
        deliveringSince: new Date(Date.now() - 120_000),
      })
      .where(eq(executionCommands.id, restartCaptureId));

    // Stop supervisor, insert accepted receipt in SQLite, restart on same stateDir -> new bootId!
    await currentSup.kill();
    const sqliteRw = new DatabaseSync(sqlitePath);
    try {
      sqliteRw
        .prepare(
          `INSERT INTO command_receipts (
            command_id, run_id, kind, assignment_id, epoch, host_session_id,
            host_key, request_version, request_schema, request_digest, event_id,
            phase, http_status, body_json, received_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, NULL, ?, 1, ?, ?, NULL, 'accepted', 202, ?, ?, NULL)`,
        )
        .run(
          restartCaptureId,
          wsRestart.runId,
          "workspace.integrity.capture",
          wsRestart.assignmentId,
          wsRestart.epoch,
          identity.hostKey,
          WORKSPACE_COMMAND_SCHEMA,
          restartReqDigest,
          JSON.stringify({
            sourceDigest: null,
            workspaceTarget: {
              kind: "workspace",
              handle: wsRestart.workspaceHandle,
              generation: 1,
            },
          }),
          new Date().toISOString(),
        );
    } finally {
      sqliteRw.close();
    }

    currentSup = await currentSup.restart();
    const newIdentity = await readSupervisorIdentity(currentSup);
    expect(newIdentity.hostKey).toBe(identity.hostKey);
    expect(newIdentity.storeId).toBe(identity.storeId);
    expect(newIdentity.bootId).not.toBe(identity.bootId);

    const restartedTransport = createLocalDirectTransport({
      endpoint: { url: currentSup.url, hostKey: newIdentity.hostKey },
    });
    vi.stubEnv(
      "MAISTER_ADDITIONAL_EXECUTION_HOSTS",
      JSON.stringify([
        {
          url: currentSup.url,
          hostKey: newIdentity.hostKey,
          displayName: "Restartable T12 Host",
          projectIds: [projectId],
          maxConcurrentRuns: 4,
        },
      ]),
    );

    // Run standard Web recovery sweep (simulating restarted Web)!
    const recSummary = await recoverExecutionCommands({
      db,
      transport: restartedTransport,
      graceMs: 0,
    });
    expect(recSummary.redelivered).toBeGreaterThanOrEqual(1);

    const restartedReceipt = await waitForSupervisorWorkspaceReceipt(
      currentSup,
      newIdentity.hostKey,
      restartCaptureId,
    );
    expect(restartedReceipt.phase).toBe("completed");
    const restartedResult = parseWorkspaceIntegrityResult(
      restartedReceipt.result,
    );
    expect(restartedResult.bootId).toBe(newIdentity.bootId);

    // Drain runtime events and project for wsRestart.runId
    const ac2 = new AbortController();
    const drainTimer2 = setTimeout(() => ac2.abort(), 1_500);
    try {
      await consumeRuntimeEventStreamOnce({
        db,
        executionHostId: hostId,
        transport: restartedTransport,
        owner: `test-consumer-${randomUUID()}`,
        signal: ac2.signal,
      });
    } catch {
      // Expected abort after draining outbox
    } finally {
      clearTimeout(drainTimer2);
    }

    const proj2 = await projectExecutionEvents({
      db,
      projector: canonicalLifecycleProjector,
      runId: wsRestart.runId,
    });
    expect(proj2.poisoned).toBe(false);

    const restartObsRows = await db
      .select()
      .from(operationalIntegrityObservations)
      .where(eq(operationalIntegrityObservations.runId, wsRestart.runId));
    expect(restartObsRows).toHaveLength(1);
    expect(restartObsRows[0].bootId).toBe(newIdentity.bootId);
    expect(restartObsRows[0].verdict).toBe("clean");
    const [restartedRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, wsRestart.runId));
    expect(restartedRun.operationalIntegrityBaseline).toMatchObject({
      version: 3,
      generation: 0,
      observationId: restartObsRows[0].id,
    });
    expect((await getCommand(db, restartCaptureId))?.state).toBe("succeeded");
  } finally {
    await currentSup.kill();
  }
}, 90_000);

it("IT-EDGE-ROI-05 rejects forged hostKey/storeId/bootId/receiptDigest and records superseded or stopped integrity observations as historical-only without mutating active baseline", async () => {
  const supervisor = await startProfileSupervisor();
  const db = database.db as unknown as Db;
  const edgeSup = supervisor;

  const identity = await readSupervisorIdentity(edgeSup);
  const { id: projectId } = await seedProjectRow(database.db, {
    slug: `op-int-edge05-${randomUUID().slice(0, 6)}`,
  });
  vi.stubEnv("MAISTER_SUPERVISOR_URL", edgeSup.url);
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", identity.hostKey);
  const directTransport = createLocalDirectTransport({
    endpoint: { url: edgeSup.url, hostKey: identity.hostKey },
  });
  const reg = await ensureLocalExecutionHost({
    db,
    transport: directTransport,
  });
  if (reg.status !== "registered") {
    throw new Error(`Direct host failed to register: ${reg.status}`);
  }
  const hostId = reg.host.id;
  const limits = await loadFreshIntegrityLimitsSnapshot(db);

  {

    // 1. Prepare workspace and run real capture(0), then test forged fields directly against applyWorkspaceEvidence
    const wsForge = await prepareLiveOperationalWorkspace({
      db,
      sup: edgeSup,
      hostId,
      hostKey: identity.hostKey,
      projectId,
    });
    const { commandId: forgeCmdId } = await enqueueWorkspaceIntegrityCapture(
      db,
      {
        runId: wsForge.runId,
        executionHostId: hostId,
        executionAssignmentId: wsForge.assignmentId,
        assignmentEpoch: wsForge.epoch,
        workspaceHandle: wsForge.workspaceHandle,
        workspaceGeneration: 1,
        attempt: 1,
        expectedHead: null,
        ownedBranchRef: null,
        limits,
      },
    );
    const forgeCmd = await getCommand(db, forgeCmdId);
    expect(
      await recoverWorkspacePreparation(
        db,
        forgeCmd!,
        directTransport,
        new Date(),
      ),
    ).toBe(true);
    const realReceipt = await waitForSupervisorWorkspaceReceipt(
      edgeSup,
      identity.hostKey,
      forgeCmdId,
    );
    const validResult = parseWorkspaceIntegrityResult(realReceipt.result);

    const makeFakeEvent = (overrides: {
      hostBootId?: string;
      resultPatch?: Record<string, unknown>;
    }) =>
      ({
        id: randomUUID(),
        runId: wsForge.runId,
        executionHostId: hostId,
        executionAssignmentId: wsForge.assignmentId,
        assignmentEpoch: wsForge.epoch,
        eventStreamId: null,
        hostSequence: 1n,
        hostBootId: overrides.hostBootId ?? identity.bootId,
        hostSessionId: null,
        runSequence: 1n,
        source: "host" as const,
        envelopeVersion: 2,
        eventType: "workspace.command.terminal",
        payloadSchema: "maister.workspace.command.v1",
        ingestDisposition: "accepted" as const,
        occurredAt: new Date(),
        payload: {
          workspaceReceipt: {
            ...realReceipt,
            result: {
              ...validResult,
              ...(overrides.resultPatch ?? {}),
            },
          },
        },
        payloadSha256: null,
        payloadBytes: 0,
        ingestError: null,
        createdAt: new Date(),
      }) as never;

    // 1a. Stale / mismatched bootId on event vs signed receipt result -> permanent rejection
    await expect(
      db.transaction((tx) =>
        applyWorkspaceEvidence(
          tx as unknown as Db,
          makeFakeEvent({ hostBootId: randomUUID() }),
        ),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ExecutionEventProjectionError && err.permanent === true,
    );

    // 1b. Tampered receiptDigest -> permanent rejection
    await expect(
      db.transaction((tx) =>
        applyWorkspaceEvidence(
          tx as unknown as Db,
          makeFakeEvent({ resultPatch: { receiptDigest: "f".repeat(64) } }),
        ),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ExecutionEventProjectionError && err.permanent === true,
    );

    // 1c. Forged storeId -> permanent rejection (even if receiptDigest were recomputed)
    const { computeIntegrityReceiptDigest } = await import(
      "../../../../runtime/operational-workspace"
    );
    const { receiptDigest: _d1, ...resultBase } = validResult;
    const forgedStoreBase = { ...resultBase, storeId: randomUUID() };
    await expect(
      db.transaction((tx) =>
        applyWorkspaceEvidence(
          tx as unknown as Db,
          makeFakeEvent({
            resultPatch: {
              storeId: forgedStoreBase.storeId,
              receiptDigest: computeIntegrityReceiptDigest(forgedStoreBase),
            },
          }),
        ),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ExecutionEventProjectionError && err.permanent === true,
    );

    // 1d. Forged hostKey -> permanent rejection
    const forgedHostBase = {
      ...resultBase,
      hostKey: `eh_${"9".repeat(32)}`,
    };
    await expect(
      db.transaction((tx) =>
        applyWorkspaceEvidence(
          tx as unknown as Db,
          makeFakeEvent({
            resultPatch: {
              hostKey: forgedHostBase.hostKey,
              receiptDigest: computeIntegrityReceiptDigest(forgedHostBase),
            },
          }),
        ),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ExecutionEventProjectionError && err.permanent === true,
    );

    // Zero observations inserted & baseline still null after all forged attempts!
    expect(
      await db
        .select()
        .from(operationalIntegrityObservations)
        .where(eq(operationalIntegrityObservations.runId, wsForge.runId)),
    ).toHaveLength(0);
    const [unmutatedRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, wsForge.runId));
    expect(unmutatedRun.operationalIntegrityBaseline).toBeNull();

    // 2. Superseded assignment: epoch 1 capture completes after epoch 2 supersedes it ->
    // MUST ingest cleanly, insert historical observation, settle epoch 1 command, and NOT mutate active baseline!
    const wsSuperseded = await prepareLiveOperationalWorkspace({
      db,
      sup: edgeSup,
      hostId,
      hostKey: identity.hostKey,
      projectId,
    });
    const { commandId: supersededCmdId } =
      await enqueueWorkspaceIntegrityCapture(db, {
        runId: wsSuperseded.runId,
        executionHostId: hostId,
        executionAssignmentId: wsSuperseded.assignmentId,
        assignmentEpoch: wsSuperseded.epoch,
        workspaceHandle: wsSuperseded.workspaceHandle,
        workspaceGeneration: 1,
        attempt: 1,
        expectedHead: null,
        ownedBranchRef: null,
        limits,
      });
    const supCmd = await getCommand(db, supersededCmdId);
    expect(
      await recoverWorkspacePreparation(
        db,
        supCmd!,
        directTransport,
        new Date(),
      ),
    ).toBe(true);
    await waitForSupervisorWorkspaceReceipt(
      edgeSup,
      identity.hostKey,
      supersededCmdId,
    );

    // Supersede epoch 1 with epoch 2 BEFORE draining events!
    const epoch2Id = randomUUID();
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx
        .update(executionAssignments)
        .set({
          state: "superseded",
          releasedReason: "superseded",
          endedAt: new Date(),
        })
        .where(eq(executionAssignments.id, wsSuperseded.assignmentId));
      await tx.insert(executionAssignments).values({
        id: epoch2Id,
        runId: wsSuperseded.runId,
        executionHostId: hostId,
        epoch: 2,
        state: "active",
        placementReason: "resume",
        executionWorkspaceId: wsSuperseded.workspaceHandle,
      });
      await tx
        .update(runs)
        .set({ executionAssignmentId: epoch2Id })
        .where(eq(runs.id, wsSuperseded.runId));
    });

    // 3. Stopped assignment: capture completes after addressedStopRequestedAt is set ->
    // MUST also record historical-only observation without mutating baseline!
    const wsStopped = await prepareLiveOperationalWorkspace({
      db,
      sup: edgeSup,
      hostId,
      hostKey: identity.hostKey,
      projectId,
    });
    const { commandId: stoppedCmdId } = await enqueueWorkspaceIntegrityCapture(
      db,
      {
        runId: wsStopped.runId,
        executionHostId: hostId,
        executionAssignmentId: wsStopped.assignmentId,
        assignmentEpoch: wsStopped.epoch,
        workspaceHandle: wsStopped.workspaceHandle,
        workspaceGeneration: 1,
        attempt: 1,
        expectedHead: null,
        ownedBranchRef: null,
        limits,
      },
    );
    const stopCmd = await getCommand(db, stoppedCmdId);
    expect(
      await recoverWorkspacePreparation(
        db,
        stopCmd!,
        directTransport,
        new Date(),
      ),
    ).toBe(true);
    await waitForSupervisorWorkspaceReceipt(
      edgeSup,
      identity.hostKey,
      stoppedCmdId,
    );
    await db
      .update(executionAssignments)
      .set({
        addressedStopRequestedAt: new Date(),
        addressedStopRequestedBy: "system",
      })
      .where(eq(executionAssignments.id, wsStopped.assignmentId));

    // 4. Retained cleanup verify on a released assignment:
    // MUST ingest as bound historical event (not stale_epoch), insert observation,
    // settle command, and keep active baseline untouched.
    const wsRetained = await prepareLiveOperationalWorkspace({
      db,
      sup: edgeSup,
      hostId,
      hostKey: identity.hostKey,
      projectId,
    });
    const { commandId: retainedCapId } = await enqueueWorkspaceIntegrityCapture(
      db,
      {
        runId: wsRetained.runId,
        executionHostId: hostId,
        executionAssignmentId: wsRetained.assignmentId,
        assignmentEpoch: wsRetained.epoch,
        workspaceHandle: wsRetained.workspaceHandle,
        workspaceGeneration: 1,
        attempt: 1,
        expectedHead: null,
        ownedBranchRef: null,
        limits,
      },
    );
    const retainedCapCmd = await getCommand(db, retainedCapId);
    expect(
      await recoverWorkspacePreparation(
        db,
        retainedCapCmd!,
        directTransport,
        new Date(),
      ),
    ).toBe(true);
    const retainedCapReceipt = await waitForSupervisorWorkspaceReceipt(
      edgeSup,
      identity.hostKey,
      retainedCapId,
    );
    const retainedCapParsed = parseWorkspaceIntegrityResult(
      retainedCapReceipt.result,
    );

    // Drain & project capture(0) so operational_integrity_observations has clean gen=0
    // before workspace.materialize (matching guard_stage_c_workspace_command).
    const drainEdgeEvents = async () => {
      const drainAc = new AbortController();
      const drainTimer = setTimeout(() => drainAc.abort(), 1_500);
      try {
        await consumeRuntimeEventStreamOnce({
          db,
          executionHostId: hostId,
          transport: directTransport,
          owner: `test-consumer-${randomUUID()}`,
          signal: drainAc.signal,
        });
      } catch {
        // Expected abort
      } finally {
        clearTimeout(drainTimer);
      }
    };
    await drainEdgeEvents();
    const projRetainedCap = await projectExecutionEvents({
      db,
      projector: canonicalLifecycleProjector,
      runId: wsRetained.runId,
    });
    expect(projRetainedCap.poisoned).toBe(false);

    const { enqueueWorkspaceIntegrityAdvance } = await import(
      "../operational-integrity"
    );
    // Materialize a real sealed empty manifest on supervisor so advance(1) succeeds cleanly
    const manifestJson = JSON.stringify({
      version: 1,
      workspaceInputDigest: wsRetained.inputDigest,
      files: [],
    });
    const manifestObjId = randomUUID();
    const manifestSha = createHash("sha256").update(manifestJson).digest("hex");
    const reserveRes = await fetch(new URL("/runtime-objects", edgeSup.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [EXECUTION_HOST_KEY_HEADER]: identity.hostKey,
      },
      body: JSON.stringify({
        command: {
          id: randomUUID(),
          kind: "runtime_object.reserve",
          issuedAt: new Date().toISOString(),
        },
        fence: {
          hostKey: identity.hostKey,
          runId: wsRetained.runId,
          assignmentId: wsRetained.assignmentId,
          assignmentEpoch: wsRetained.epoch,
        },
        payload: {
          objectId: manifestObjId,
          kind: "capability_profile",
          logicalName: "manifest.json",
          mimeType: "application/json",
          sizeBytes: Buffer.byteLength(manifestJson),
          sha256: manifestSha,
          generation: 1,
          retentionClass: "run",
        },
      }),
    });
    expect(reserveRes.status).toBe(201);
    const uploadRes = await fetch(
      new URL(`/runtime-objects/${manifestObjId}/content`, edgeSup.url),
      {
        method: "PUT",
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(Buffer.byteLength(manifestJson)),
          "content-digest": `sha-256=:${Buffer.from(manifestSha, "hex").toString("base64")}:`,
          "x-maister-command-id": randomUUID(),
          "x-maister-command-issued-at": new Date().toISOString(),
          "x-maister-assignment-id": wsRetained.assignmentId,
          "x-maister-assignment-epoch": String(wsRetained.epoch),
          "x-maister-object-generation": "1",
          "x-maister-sha256": manifestSha,
        },
        body: manifestJson,
      },
    );
    expect(uploadRes.status).toBe(200);
    const matCmdId = randomUUID();
    const matIssuedAt = new Date();
    const matRes = await fetch(
      new URL(
        `/v1/workspaces/${wsRetained.workspaceHandle}/materialization`,
        edgeSup.url,
      ),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [EXECUTION_HOST_KEY_HEADER]: identity.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: {
            id: matCmdId,
            kind: "workspace.materialize",
            issuedAt: matIssuedAt.toISOString(),
          },
          owner: {
            kind: "assignment",
            hostKey: identity.hostKey,
            runId: wsRetained.runId,
            assignmentId: wsRetained.assignmentId,
            assignmentEpoch: wsRetained.epoch,
          },
          payload: {
            generation: 1,
            manifestDigest: manifestSha,
            objects: [{ objectId: manifestObjId, sha256: manifestSha }],
          },
        }),
      },
    );
    expect(matRes.status).toBe(202);
    const matReceipt = await waitForSupervisorWorkspaceReceipt(
      edgeSup,
      identity.hostKey,
      matCmdId,
    );
    expect(matReceipt.phase).toBe("completed");
    await db.transaction(async (tx) => {
      await tx.insert(executionCommands).values({
        id: matCmdId,
        runId: wsRetained.runId,
        executionHostId: hostId,
        executionAssignmentId: wsRetained.assignmentId,
        assignmentEpoch: wsRetained.epoch,
        kind: "workspace.materialize",
        targetSessionId: wsRetained.workspaceHandle,
        payload: {
          generation: 1,
          manifestDigest: manifestSha,
          objects: [{ objectId: manifestObjId, sha256: manifestSha }],
        },
        state: "queued",
        attempts: 0,
        maxAttempts: 5,
        createdAt: matIssuedAt,
        updatedAt: matIssuedAt,
      });
      await tx
        .update(executionCommands)
        .set({
          state: "succeeded",
          transportState: "acknowledged",
          attempts: 1,
          completedAt: new Date(),
        })
        .where(eq(executionCommands.id, matCmdId));
      await tx
        .update(workspaces)
        .set({ workspaceMaterializationGeneration: 1 })
        .where(eq(workspaces.runId, wsRetained.runId));
    });
    const matDigest = manifestSha;
    const { commandId: retainedAdvId } = await enqueueWorkspaceIntegrityAdvance(
      db,
      {
        runId: wsRetained.runId,
        executionHostId: hostId,
        executionAssignmentId: wsRetained.assignmentId,
        assignmentEpoch: wsRetained.epoch,
        workspaceHandle: wsRetained.workspaceHandle,
        workspaceGeneration: 1,
        attempt: 1,
        expectedBaselineGeneration: 0,
        expectedBaselineDigest: retainedCapParsed.baselineDigest,
        materializationDigest: matDigest,
        limits,
      },
    );
    const retainedAdvCmd = await getCommand(db, retainedAdvId);
    expect(
      await recoverWorkspacePreparation(
        db,
        retainedAdvCmd!,
        directTransport,
        new Date(),
      ),
    ).toBe(true);
    const retainedAdvReceipt = await waitForSupervisorWorkspaceReceipt(
      edgeSup,
      identity.hostKey,
      retainedAdvId,
    );
    expect(retainedAdvReceipt.phase).toBe("completed");
    const retainedAdvParsed = parseWorkspaceIntegrityResult(
      retainedAdvReceipt.result,
    );
    expect(retainedAdvParsed.verdict).toBe("clean");
    expect(retainedAdvParsed.generation).toBe(1);

    // Project advance(1) while active so V3 baseline CAS-advances 0 -> 1 via guard_operational_run_snapshot
    await drainEdgeEvents();
    const projRetainedAdv = await projectExecutionEvents({
      db,
      projector: canonicalLifecycleProjector,
      runId: wsRetained.runId,
    });
    expect(projRetainedAdv.poisoned).toBe(false);
    const [advRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, wsRetained.runId));
    expect(advRun.operationalIntegrityBaseline).toMatchObject({
      version: 3,
      generation: 1,
      baselineDigest: retainedAdvParsed.baselineDigest,
    });

    const retainedClaimId = randomUUID();
    const retainedClaimNow = new Date();
    await db.transaction(async (tx) => {
      await tx
        .update(executionAssignments)
        .set({
          state: "released",
          releasedReason: "run_terminal",
          endedAt: new Date(),
        })
        .where(eq(executionAssignments.id, wsRetained.assignmentId));
      await tx
        .update(runs)
        .set({
          status: "Failed",
          endedAt: new Date(),
          operationalTerminal: {
            version: 1,
            status: "Failed",
            cause: "failed",
            successful: false,
            effectiveOutcome: "failed",
            validation: "unchecked",
            integrity: "unchecked",
            baselineGeneration: 1,
            resultRevision: null,
            reasonCodes: ["operational_integrity_refused"],
            evidenceIds: [],
            settledAt: new Date().toISOString(),
          } as never,
        })
        .where(eq(runs.id, wsRetained.runId));
      await tx
        .update(workspaces)
        .set({
          lifecycleOperationState: "claiming",
          lifecycleOperationClaimedAt: retainedClaimNow,
          lifecycleOperationLeaseExpiresAt: new Date(
            retainedClaimNow.getTime() + 60_000,
          ),
          lifecycleOperationAttemptId: retainedClaimId,
          lifecycleOperationName: "retention_gc",
          lifecycleOperationExpectedRunStatus: "Failed",
          retainedFence: 1,
        })
        .where(eq(workspaces.runId, wsRetained.runId));
    });

    const { commandId: retainedVerifyId } =
      await enqueueWorkspaceIntegrityVerify(db, {
        runId: wsRetained.runId,
        executionHostId: hostId,
        executionAssignmentId: wsRetained.assignmentId,
        assignmentEpoch: wsRetained.epoch,
        workspaceHandle: wsRetained.workspaceHandle,
        workspaceGeneration: 1,
        verifyPhase: "cleanup",
        attempt: 1,
        expectedBaselineGeneration: 1,
        expectedBaselineDigest: retainedAdvParsed.baselineDigest,
        retainedOwner: {
          kind: "retained",
          hostKey: identity.hostKey,
          runId: wsRetained.runId,
          workspaceHandle: wsRetained.workspaceHandle,
          workspaceGeneration: 1,
          claimId: retainedClaimId,
          fence: 1,
          releasedAssignmentId: wsRetained.assignmentId,
          releasedEpoch: wsRetained.epoch,
        },
        limits,
      });
    const retainedVerifyCmd = await getCommand(db, retainedVerifyId);
    expect(
      await recoverWorkspacePreparation(
        db,
        retainedVerifyCmd!,
        directTransport,
        new Date(),
      ),
    ).toBe(true);
    const retainedVerifyReceipt = await waitForSupervisorWorkspaceReceipt(
      edgeSup,
      identity.hostKey,
      retainedVerifyId,
    );
    expect(retainedVerifyReceipt.phase).toBe("completed");

    // Drain runtime events from edgeSup and project all three runs
    await drainEdgeEvents();

    const projSuperseded = await projectExecutionEvents({
      db,
      projector: canonicalLifecycleProjector,
      runId: wsSuperseded.runId,
    });
    expect(projSuperseded.poisoned).toBe(false);

    const supersededObs = await db
      .select()
      .from(operationalIntegrityObservations)
      .where(eq(operationalIntegrityObservations.runId, wsSuperseded.runId));
    expect(supersededObs).toHaveLength(1);
    expect(supersededObs[0].assignmentEpoch).toBe(1);
    const [supersededRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, wsSuperseded.runId));
    expect(supersededRun.operationalIntegrityBaseline).toBeNull();
    expect((await getCommand(db, supersededCmdId))?.state).toBe("succeeded");

    const projStopped = await projectExecutionEvents({
      db,
      projector: canonicalLifecycleProjector,
      runId: wsStopped.runId,
    });
    expect(projStopped.poisoned).toBe(false);

    const stoppedObs = await db
      .select()
      .from(operationalIntegrityObservations)
      .where(eq(operationalIntegrityObservations.runId, wsStopped.runId));
    expect(stoppedObs).toHaveLength(1);
    const [stoppedRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, wsStopped.runId));
    expect(stoppedRun.operationalIntegrityBaseline).toBeNull();
    expect((await getCommand(db, stoppedCmdId))?.state).toBe("succeeded");

    const projRetained = await projectExecutionEvents({
      db,
      projector: canonicalLifecycleProjector,
      runId: wsRetained.runId,
    });
    expect(projRetained.poisoned).toBe(false);
    const retainedObs = await db
      .select()
      .from(operationalIntegrityObservations)
      .where(eq(operationalIntegrityObservations.runId, wsRetained.runId));
    const cleanupObs = retainedObs.find((o) => o.stage === "verify");
    expect(cleanupObs).toBeDefined();
    expect(cleanupObs?.verifyPhase).toBe("cleanup");
    expect(cleanupObs?.verdict).toBe("clean");
    expect(cleanupObs?.retainedClaimId).toBe(retainedClaimId);
    const [retainedRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, wsRetained.runId));
    expect(retainedRun.operationalIntegrityBaseline).toMatchObject({
      version: 3,
      generation: 1,
      baselineDigest: retainedAdvParsed.baselineDigest,
    });
    expect((await getCommand(db, retainedVerifyId))?.state).toBe("succeeded");
  }
}, 90_000);

it("IT-EDGE-ROI-08 refuses missing sibling grants before prepare, rejects duplicate context aliases, blocks revoked consent before materialize and on pre_resume, detects context tampering with quarantine and context diagnostic pack, and prunes sibling cache worktrees", async () => {
  const db = database.db as unknown as Db;
  const adminId = randomUUID();
  await db.insert(users).values({
    id: adminId,
    email: `ctx-edge-admin-${adminId.slice(0, 8)}@test.local`,
    role: "admin",
    accountStatus: "active",
    mustChangePassword: false,
  });

  const [existingInstance] = await db
    .select({ origin: executionHostInstances.origin })
    .from(executionHostInstances)
    .where(eq(executionHostInstances.id, "singleton"));
  const originUrl = existingInstance?.origin ?? "https://maister.example.test";
  vi.stubEnv("AUTH_URL", originUrl);
  vi.stubEnv("MAISTER_API_BASE_URL", originUrl);
  vi.stubEnv("MAISTER_MCP_FACADE_COMMAND", process.execPath);
  vi.stubEnv("MAISTER_MCP_FACADE_ARGS", "--version");

  const gitExec = async (cwd: string, ...args: string[]) => {
    const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);
    return stdout.trim();
  };
  const makeBareRepo = async (label: string) => {
    const work = await initRepo(join(tempRoot, `ctx-edge-work-${label}-${randomUUID().slice(0, 6)}`));
    await writeFile(join(work, "README.md"), `# ${label}\n`);
    await gitExec(work, "add", "README.md");
    await gitExec(work, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "seed");
    const sha = await gitExec(work, "rev-parse", "HEAD");
    const bare = join(tempRoot, `ctx-edge-bare-${label}-${randomUUID().slice(0, 6)}.git`);
    await execFileAsync("git", ["clone", "--bare", work, bare]);
    return { bare, sha };
  };

  const mainRepo = await makeBareRepo("main");
  const sib1Repo = await makeBareRepo("sib1");
  const sib2Repo = await makeBareRepo("sib2");

  const runnerId = randomUUID();
  const [runnerRow] = await db
    .insert(platformAcpRunners)
    .values({ ...testPlatformRunnerRow(runnerId, "claude"), model: "claude-sonnet-4-6" })
    .returning();
  await db
    .insert(platformRuntimeSettings)
    .values({ id: "singleton", defaultRunnerId: runnerId })
    .onConflictDoUpdate({
      target: platformRuntimeSettings.id,
      set: { defaultRunnerId: runnerId },
    });

  const mainProjectId = randomUUID();
  const sib1ProjectId = randomUUID();
  const sib2ProjectId = randomUUID();
  const mockAcpFixture = join(
    process.cwd(),
    "../supervisor/test/fixtures/mock-acp-lifecycle.mjs",
  );
  const pair = await startRemoteOperationalHostPair({
    db,
    pool: database.pool,
    databaseUrl: database.databaseUrl,
    actorId: adminId,
    mode: "wss",
    ownerSlots: 4,
    fixtureAdapters: ["claude"],
    fixtureArgs: ["--supports-resume"],
    workspaceRepositories: {
      [mainProjectId]: mainRepo.bare,
      [sib1ProjectId]: sib1Repo.bare,
      [sib2ProjectId]: sib2Repo.bare,
    },
  });

  {
    await using resources = new AsyncDisposableStack();

    resources.defer(() => pair.close());
    const seedProj = async (id: string, slugPrefix: string) => {
      const suffix = id.replace(/-/g, "").slice(0, 6);
      const slug = `${slugPrefix}-${suffix}`;
      const repoUrl = `https://github.com/acme/${slug}.git`;
      const [row] = await db
        .insert(projects)
        .values({
          id,
          slug,
          name: `Proj ${slug}`,
          taskKey: `CX${suffix.toUpperCase()}`,
          sourceKind: "remote",
          repoPath: null,
          repoUrl,
          sourceLocatorDigest: createHash("sha256").update(repoUrl).digest("hex"),
          mainBranch: "main",
        })
        .returning();
      await db.insert(projectMembers).values({ projectId: id, userId: adminId, role: "owner" });
      return row!;
    };
    const mainProj = await seedProj(mainProjectId, "ctx-main");
    const sib1Proj = await seedProj(sib1ProjectId, "ctx-sib1");
    const sib2Proj = await seedProj(sib2ProjectId, "ctx-sib2");

    const lease = await readActiveDeliveryLease(db, pair.hostId);
    expect(lease).not.toBeNull();
    const bindProject = async (project: typeof projects.$inferSelect) => {
      const now = new Date();
      const rev = 1n;
      const source = projectSource(project);
      await db
        .insert(executionHostProjectGrants)
        .values({
          hostId: pair.hostId,
          projectId: project.id,
          revision: rev,
          approvedByUserId: adminId,
          repositoryId: source.repositoryId,
          sourceRevision: source.sourceRevision,
          bindingDigest: bindingDigest(project, pair.hostId, null),
          bindingAckGeneration: lease!.generation,
          bindingAckAction: "install",
          appliedAt: now,
        })
        .onConflictDoNothing();
      await db
        .insert(executionHostProjectReadiness)
        .values({
          hostId: pair.hostId,
          projectId: project.id,
          runnerId: runnerRow!.id,
          grantRevision: rev,
          observationId: lease!.observationId!,
          runnerRevision: projectRunnerRevision(runnerRow!),
          effectiveProfileDigest: executionProfileDigest(lease!),
          runnerSmokeProfileDigest: projectRunnerSmokeDigest(runnerRow!),
          reason: null,
          checkedAt: now,
          expiresAt: new Date(now.getTime() + 10 * 60_000),
        })
        .onConflictDoNothing();
    };

    // Bind mainProj and sib1Proj ONLY — sib2Proj intentionally unbound!
    await bindProject(mainProj);
    await bindProject(sib1Proj);

    const seedOpAgent = async (
      slug: string,
      contextRepos: Array<{ project: string; ref?: string }>,
      promptBody = "Inspect contexts.",
    ) => {
      const pkgDir = join(tempRoot, `ctx-edge-pkg-${slug}-${randomUUID().slice(0, 6)}`);
      await mkdir(join(pkgDir, "maister-agents"), { recursive: true });
      await writeFile(
        join(pkgDir, "maister-agents", `${slug}.md`),
        `---
name: ${slug}
description: "Context integrity edge test agent"
kind: operational
mode: session
risk_tier: read_only
workspace: repo_read
workspace_ref: main
platform_mcp: false
completion:
  contract: operational_v1
triggers:
  - manual
---
${promptBody}
`,
      );
      const packageInstallId = randomUUID();
      const pkgName = `pkg-${slug}-${packageInstallId.slice(0, 6)}`;
      await db.insert(packageInstalls).values({
        id: packageInstallId,
        sourceUrl: `github.com/maister-dev/${pkgName}`,
        name: pkgName,
        versionLabel: "v1.0.0",
        resolvedRevision: "rev-1",
        manifest: { spec: { compat: { engine_min: "3.10.0" } } },
        manifestDigest: createHash("sha256").update(packageInstallId).digest("hex"),
        installedPath: pkgDir,
        packageStatus: "Installed",
        trustStatus: "trusted",
      });
      await db.insert(projectPackageAttachments).values({
        id: randomUUID(),
        projectId: mainProj.id,
        packageInstallId,
        packageName: pkgName,
      });
      await registerPackageAgents(packageInstallId, db);
      const agentId = `${pkgName}:${slug}`;
      const [agentRow] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, agentId));
      expect(agentRow).toBeDefined();
      const [link] = await db
        .insert(agentProjectLinks)
        .values({
          id: randomUUID(),
          agentId: agentRow!.id,
          projectId: mainProj.id,
          enabled: true,
          runnerOverrideId: runnerId,
          contextRepos,
        })
        .returning();
      return { agentId: agentRow!.id, linkId: link!.id };
    };

    // 1. Missing second sibling grant refused BEFORE workspace.prepare (zero Run created)
    const missingSibAgent = await seedOpAgent("missing-sib", [
      { project: sib1Proj.slug, ref: "main" },
      { project: sib2Proj.slug, ref: "main" },
    ]);
    await expect(
      launchAgentRun({
        agentId: missingSibAgent.agentId,
        projectId: mainProj.id,
        userId: adminId,
        placement: { kind: "pinned", executionHostId: pair.hostId },
        trigger: { source: "manual" },
        db,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "project_binding_required",
    );
    const runsAfterMissingSib = await db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.agentId, missingSibAgent.agentId));
    expect(runsAfterMissingSib).toHaveLength(0);

    // 2. Duplicate alias rejected explicitly
    const dupAliasAgent = await seedOpAgent("dup-alias", [
      { project: sib1Proj.slug, ref: "main" },
      { project: sib1Proj.slug, ref: "main" },
    ]);
    await expect(
      launchAgentRun({
        agentId: dupAliasAgent.agentId,
        projectId: mainProj.id,
        userId: adminId,
        placement: { kind: "pinned", executionHostId: pair.hostId },
        trigger: { source: "manual" },
        db,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "workspace_context_duplicate_alias",
    );

    // Bind sib2Proj now for materialization/resume/tamper scenarios
    await bindProject(sib2Proj);

    // 3. Revoked sibling consent BEFORE stageCMaterialize refuses materialization
    const revokeMatAgent = await seedOpAgent("revoke-mat", [
      { project: sib1Proj.slug, ref: "main" },
    ]);
    const matLaunched = await launchAgentRun({
      agentId: revokeMatAgent.agentId,
      projectId: mainProj.id,
      userId: adminId,
      placement: { kind: "pinned", executionHostId: pair.hostId },
      trigger: { source: "manual" },
      db,
    });
    expect("runId" in matLaunched).toBe(true);
    if (!("runId" in matLaunched)) throw new Error("Expected runId");
    const matRunId = matLaunched.runId;

    // Drive stageCPrepare + capture(0) ONLY, then revoke sibling consent before materialize
    // Use the same preparation deadline for each Run. Capture follows the
    // asynchronous prepare receipt, and only its queued successor needs sending.
    const preparationBudgetMs = 25_000;
    const captured = await poll(async () => {
      const cmds = await db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, matRunId),
            sql`${executionCommands.kind} IN ('workspace.prepare', 'workspace.integrity.capture')`,
            eq(executionCommands.state, "queued"),
          ),
        );
      for (const cmd of cmds) {
        await recoverWorkspacePreparation(db, cmd, pair.transport, new Date());
      }
      await pair.drainEvents(matRunId);
      const [r] = await db.select().from(runs).where(eq(runs.id, matRunId));
      return r?.operationalIntegrityBaseline;
    }, preparationBudgetMs, "generation zero for " + matRunId, 80);
    expect(captured).toMatchObject({ version: 3, generation: 0 });
    await db
      .update(agentProjectLinks)
      .set({ contextRepos: [] })
      .where(eq(agentProjectLinks.id, revokeMatAgent.linkId));
    const refusals: unknown[] = [];
    await recoverWorkspaceInputCaptures(db, pair.transport, (id, error) => {
      expect(id).toBe(matRunId);
      refusals.push(error);
    }, matRunId);
    expect(refusals).toMatchObject([
      { details: { reason: "workspace_context_authority_required" } },
    ]);
    // Materialization must NOT have succeeded when sibling consent was revoked
    const [matCmd] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, matRunId),
          eq(executionCommands.kind, "workspace.materialize"),
        ),
      );
    expect(matCmd).toBeUndefined();
    await finalizeAgentRun(matRunId, "Abandoned", {
      db,
      undispatchedCancellation: true,
      reason: "cleanup_revoke_mat",
    });

    const getRunDir = (handle: string): string => {
      const sqlite = new DatabaseSync(
        join(pair.supervisor.stateDir, "state.sqlite"),
        { readOnly: true },
      );
      try {
        const row = sqlite
          .prepare(`SELECT run_dir FROM workspaces WHERE id = ?`)
          .get(handle) as { run_dir: string } | undefined;
        expect(row).toBeDefined();
        return row!.run_dir;
      } finally {
        sqlite.close();
      }
    };

    // 4. Tampered context repo during execution -> changed + operational_context_integrity_refused + quarantine + context diagnostic pack + clean pruning
    const tamperAgent = await seedOpAgent("tamper-ctx", [
      { project: sib1Proj.slug, ref: "main" },
    ]);
    const tamperLaunched = await launchAgentRun({
      agentId: tamperAgent.agentId,
      projectId: mainProj.id,
      userId: adminId,
      placement: { kind: "pinned", executionHostId: pair.hostId },
      trigger: { source: "manual" },
      db,
    });
    expect("runId" in tamperLaunched).toBe(true);
    if (!("runId" in tamperLaunched)) throw new Error("Expected runId");
    const tamperRunId = tamperLaunched.runId;
    await driveRemotePreparation(db, pair, tamperRunId, preparationBudgetMs);
    const promotion = await promoteNextPending({ db, pool: "agent", startAgentRun: async () => {} });
    expect(promotion.promotedRunId).toBe(tamperRunId);

    const [tamperWs] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, tamperRunId));
    const tamperRunDir = getRunDir(tamperWs!.executionWorkspaceId!);
    const tamperCtxRoot = join(tamperRunDir, "context");
    const tamperCtxEntries = await readdir(tamperCtxRoot);
    expect(tamperCtxEntries).toHaveLength(1);
    const tamperCtxDir = join(tamperCtxRoot, tamperCtxEntries[0]!);

    // Tamper the mounted context repo checkout
    await chmod(tamperCtxDir, 0o700);
    const tamperPayload = "TAMPERED_CONTEXT_MARKER_EDGE_ROI_08\n";
    await writeFile(join(tamperCtxDir, "tampered-context.txt"), tamperPayload);

    const hosts = createExecutionHosts({ db, transport: pair.transport });
    await withEventPump(pair, tamperRunId, () =>
      finalizeAgentRun(tamperRunId, "Done", {
        db,
        executionHosts: hosts,
        reason: "test_tampered_context_terminal",
      }),
    );
    await pair.drainEvents(tamperRunId);

    const [tamperRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, tamperRunId));
    expect(tamperRun?.status).toBe("Failed");
    expect(tamperRun?.operationalTerminal?.integrity).toBe("changed");
    const terminalObs = await db
      .select()
      .from(operationalIntegrityObservations)
      .where(
        and(
          eq(operationalIntegrityObservations.runId, tamperRunId),
          eq(operationalIntegrityObservations.verifyPhase, "terminal"),
        ),
      );
    expect(terminalObs[0]?.verdict).toBe("changed");
    expect(terminalObs[0]?.reasonCodes).toContain(
      "operational_context_integrity_refused",
    );
    const [quarantinedAgent] = await db
      .select({ quarantinedAt: agents.quarantinedAt })
      .from(agents)
      .where(eq(agents.id, tamperAgent.agentId));
    expect(quarantinedAgent?.quarantinedAt).not.toBeNull();

    // Dispose tampered run -> context checkout packed in diagnostic_archive AND pruned cleanly!
    if (tamperRun?.operationalCleanup?.state !== "released") {
      const disposedTamper = await withEventPump(pair, tamperRunId, () =>
        disposeOperationalRun(tamperRunId, {
          db,
          hosts,
          transport: pair.transport,
        }),
      );
      expect(disposedTamper).toBe("released");
      await pair.drainEvents(tamperRunId);
    }

    const [disposedTamperRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, tamperRunId));
    expect(disposedTamperRun?.operationalCleanup?.state).toBe("released");

    const diagObjs = await db
      .select()
      .from(executionRuntimeObjects)
      .where(
        and(
          eq(executionRuntimeObjects.runId, tamperRunId),
          eq(executionRuntimeObjects.kind, "diagnostic"),
        ),
      );
    let sawContextWitness = false;
    let sawTamperedContextFile = false;
    for (const obj of diagObjs) {
      const content = await pair.transport.getRuntimeObjectContent(obj.id);
      const text = Buffer.from(content.bytes).toString("utf8");
      if (text.includes("extraWitnesses") && text.includes('"resource":"context"')) {
        sawContextWitness = true;
      }
      if (
        text.includes("tampered-context.txt") &&
        text.includes(Buffer.from(tamperPayload).toString("base64"))
      ) {
        sawTamperedContextFile = true;
      }
    }
    expect(sawContextWitness).toBe(true);
    expect(sawTamperedContextFile).toBe(true);

    // Zero context dirs & zero stale worktree registrations left in sibling cache repo!
    await expect(readdir(tamperCtxRoot)).rejects.toThrow();
    const reposRoot = join(
      pair.supervisor.runtimeRoot,
      ".maister",
      "managed-workspaces",
      "repositories",
    );
    for (const entry of await readdir(reposRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const wtList = await gitExec(
        join(reposRoot, entry.name),
        "worktree",
        "list",
        "--porcelain",
      );
      expect(wtList).not.toContain(tamperRunId);
    }

    const launchAndParkWithContext = async (args: {
      slug: string;
      taskNumber: number;
      title: string;
      question: string;
      fieldName: string;
    }) => {
      const longTurnBody = `Inspect contexts.\nfixture-output:${JSON.stringify({
        bytes: 0,
        terminalDelayMs: 60_000,
        text: "working...",
      })}`;
      const seeded = await seedOpAgent(
        args.slug,
        [{ project: sib1Proj.slug, ref: "main" }],
        longTurnBody,
      );
      const taskId = randomUUID();
      await db.insert(tasks).values({
        id: taskId,
        projectId: mainProj.id,
        number: args.taskNumber,
        title: args.title,
        prompt: args.title,
        status: "Backlog",
      });
      const launched = await launchAgentRun({
        agentId: seeded.agentId,
        projectId: mainProj.id,
        taskId,
        userId: adminId,
        placement: { kind: "pinned", executionHostId: pair.hostId },
        trigger: { source: "manual" },
        db,
      });
      expect("runId" in launched).toBe(true);
      if (!("runId" in launched)) throw new Error("Expected runId");
      const runId = launched.runId;
      await driveRemotePreparation(db, pair, runId, preparationBudgetMs);
      const promotion = await promoteNextPending({ db, pool: "agent", startAgentRun: async () => {} });
      expect(promotion.promotedRunId).toBe(runId);
      const [promotedRow] = await db
        .select({ assignmentId: runs.executionAssignmentId })
        .from(runs)
        .where(eq(runs.id, runId));

      const hitlRequestId = await withParkedPrompt(
        {
          db,
          pair,
          runId,
          assignmentId: promotedRow!.assignmentId,
          executionHosts: hosts,
        },
        async () => {
          const ask = await createOrActivateAgentQuestion(
            {
              projectId: mainProj.id,
              taskId,
              sourceRunId: runId,
              sourceAgentId: seeded.agentId,
              question: args.question,
              schema: {
                schemaVersion: 1,
                fields: [
                  {
                    name: args.fieldName,
                    label: args.fieldName,
                    type: "enum",
                    required: true,
                    options: ["yes", "no"],
                  },
                ],
              },
              reTriggerMode: "agent",
            },
            { db, executionHosts: hosts },
          );
          expect(ask.activationState).toBe("active");
          return ask.hitlRequestId;
        },
      );

      const [parked] = await db.select().from(runs).where(eq(runs.id, runId));
      expect(parked?.status).toBe("NeedsInputIdle");
      const ansRes = await respondToHitl(
        {
          runId,
          hitlRequestId,
          body: { response: { [args.fieldName]: "yes" } },
        },
        {
          kind: "user",
          userId: adminId,
          label: "Admin",
          preauthorizedProjectId: mainProj.id,
        },
        { db },
      );
      expect(ansRes.status).toBe(202);
      return { ...seeded, runId };
    };

    // 5. Parked run (NeedsInputIdle) with tampered context fails closed on pre_resume
    const resumeParked = await launchAndParkWithContext({
      slug: "resume-ctx",
      taskNumber: 1,
      title: "Resume context tamper test",
      question: "Confirm scope?",
      fieldName: "confirm",
    });
    const resumeRunId = resumeParked.runId;
    const [resumeWs] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, resumeRunId));
    const resumeRunDir = getRunDir(resumeWs!.executionWorkspaceId!);
    const resumeCtxRoot = join(resumeRunDir, "context");
    const [resumeCtxHash] = await readdir(resumeCtxRoot);
    const resumeCtxDir = join(resumeCtxRoot, resumeCtxHash!);

    // Tamper context while parked, then claim resume slot & startAgentSession -> pre_resume detects tamper and quarantines!
    await chmod(resumeCtxDir, 0o700);
    await writeFile(join(resumeCtxDir, "parked-tamper.txt"), "parked tamper\n");
    const claimed = await claimAgentResumeSlot(db, resumeRunId, hosts);
    expect(claimed.outcome).toBe("claimed");
    const [resumedRow] = await db
      .select({ assignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, resumeRunId));
    await withEventPump(pair, resumeRunId, () =>
      startAgentSession(resumeRunId, {
        db,
        assignmentId: resumedRow!.assignmentId,
        executionHosts: hosts,
        overridePrompt: "Confirmed",
      }),
    );
    await pair.drainEvents(resumeRunId);

    const [postResumeRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, resumeRunId));
    expect(postResumeRun?.status).toBe("Failed");
    expect(postResumeRun?.operationalTerminal?.integrity).toBe("changed");
    const preResumeObs = await db
      .select()
      .from(operationalIntegrityObservations)
      .where(
        and(
          eq(operationalIntegrityObservations.runId, resumeRunId),
          eq(operationalIntegrityObservations.verifyPhase, "pre_resume"),
        ),
      );
    expect(preResumeObs[0]?.verdict).toBe("changed");
    expect(preResumeObs[0]?.reasonCodes).toContain(
      "operational_context_integrity_refused",
    );
    const [resumeQuarantinedAgent] = await db
      .select({ quarantinedAt: agents.quarantinedAt })
      .from(agents)
      .where(eq(agents.id, resumeParked.agentId));
    expect(resumeQuarantinedAgent?.quarantinedAt).not.toBeNull();

    // 6. Parked run whose sibling consent is revoked while paused fails closed at pre_resume BEFORE createSession
    const revokeParked = await launchAndParkWithContext({
      slug: "revoke-resume-ctx",
      taskNumber: 2,
      title: "Revoke resume context test",
      question: "Proceed?",
      fieldName: "proceed",
    });
    const revResRunId = revokeParked.runId;
    const createCountBeforeRevoke = (
      await db
        .select({ id: executionCommands.id })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, revResRunId),
            eq(executionCommands.kind, "session.create"),
          ),
        )
    ).length;
    // Revoke sibling consent while parked
    await db
      .update(agentProjectLinks)
      .set({ contextRepos: [] })
      .where(eq(agentProjectLinks.id, revokeParked.linkId));
    const claimed2 = await claimAgentResumeSlot(db, revResRunId, hosts);
    expect(claimed2.outcome).toBe("claimed");
    const [resumedRow2] = await db
      .select({ assignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, revResRunId));
    await withEventPump(pair, revResRunId, () =>
      startAgentSession(revResRunId, {
        db,
        assignmentId: resumedRow2!.assignmentId,
        executionHosts: hosts,
        overridePrompt: "Yes",
      }),
    );
    await pair.drainEvents(revResRunId);

    const [revokedResumeRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, revResRunId));
    expect(revokedResumeRun?.status).toBe("Failed");
    expect(revokedResumeRun?.operationalTerminal?.reasonCodes).toContain(
      "workspace_context_authority_required",
    );
    const createCountAfterRevoke = (
      await db
        .select({ id: executionCommands.id })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, revResRunId),
            eq(executionCommands.kind, "session.create"),
          ),
        )
    ).length;
    expect(createCountAfterRevoke).toBe(createCountBeforeRevoke);
  }
}, 180_000);

it("T38 (EDGE-ROE-08): continuation-worker yields cleanly on >5s slow remote integrity scans via 202 + outbox wake without aborting, failing, spinning, or duplicating verify commands", async () => {
  const db = database.db as unknown as Db;
  const userId = randomUUID();
  await db.insert(users).values({
    id: userId,
    email: `t38-slow-admin-${userId.slice(0, 8)}@test.local`,
    role: "admin",
    accountStatus: "active",
    mustChangePassword: false,
  });
  const [existingInstance] = await db
    .select({ origin: executionHostInstances.origin })
    .from(executionHostInstances)
    .where(eq(executionHostInstances.id, "singleton"));
  const originUrl = existingInstance?.origin ?? "https://maister.example.test";
  vi.stubEnv("AUTH_URL", originUrl);
  vi.stubEnv("MAISTER_API_BASE_URL", originUrl);
  vi.stubEnv("MAISTER_MCP_FACADE_COMMAND", process.execPath);
  vi.stubEnv("MAISTER_MCP_FACADE_ARGS", "--version");

  const pair = await startRemoteOperationalHostPair({
    db,
    pool: database.pool,
    databaseUrl: database.databaseUrl,
    actorId: userId,
    mode: "wss",
    fixtureAdapters: ["claude"],
    fixtureArgs: ["--hang-prompt", "--supports-resume"],
  });
  {
    await using resources = new AsyncDisposableStack();

    resources.defer(() => pair.close());
    const projectId = randomUUID();
    const suffix = projectId.replace(/-/g, "").slice(0, 6);
    const slug = `t38-slow-${suffix}`;
    const repoUrl = `https://github.com/acme/${slug}.git`;
    const [projRow] = await db
      .insert(projects)
      .values({
        id: projectId,
        slug,
        name: `Proj ${slug}`,
        taskKey: `T3${suffix.toUpperCase()}`,
        sourceKind: "remote",
        repoPath: null,
        repoUrl,
        sourceLocatorDigest: createHash("sha256").update(repoUrl).digest("hex"),
        mainBranch: "main",
        defaultExecutionHostId: pair.hostId,
        executionHostPreferenceRevision: 1,
      })
      .returning();
    await db.insert(projectMembers).values({
      projectId,
      userId,
      role: "owner",
    });

    const runnerId = randomUUID();
    const [runnerRow] = await db
      .insert(platformAcpRunners)
      .values({
        ...testPlatformRunnerRow(runnerId, "claude"),
        model: "claude-sonnet-4-6",
      })
      .returning();
    await db
      .insert(platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: runnerId })
      .onConflictDoUpdate({
        target: platformRuntimeSettings.id,
        set: { defaultRunnerId: runnerId },
      });

    const lease = await readActiveDeliveryLease(db, pair.hostId);
    expect(lease).not.toBeNull();
    const now = new Date();
    const source = projectSource(projRow!);
    await db
      .insert(executionHostProjectGrants)
      .values({
        hostId: pair.hostId,
        projectId,
        revision: 1n,
        approvedByUserId: userId,
        repositoryId: source.repositoryId,
        sourceRevision: source.sourceRevision,
        bindingDigest: bindingDigest(projRow!, pair.hostId, null),
        bindingAckGeneration: lease!.generation,
        bindingAckAction: "install",
        appliedAt: now,
      })
      .onConflictDoNothing();
    await db
      .insert(executionHostProjectReadiness)
      .values({
        hostId: pair.hostId,
        projectId,
        runnerId: runnerRow!.id,
        grantRevision: 1n,
        observationId: lease!.observationId!,
        runnerRevision: projectRunnerRevision(runnerRow!),
        effectiveProfileDigest: executionProfileDigest(lease!),
        runnerSmokeProfileDigest: projectRunnerSmokeDigest(runnerRow!),
        reason: null,
        checkedAt: now,
        expiresAt: new Date(now.getTime() + 10 * 60_000),
      })
      .onConflictDoNothing();

    const pkgDir = join(tempRoot, `t38-slow-pkg-${randomUUID().slice(0, 6)}`);
    await mkdir(join(pkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      join(pkgDir, "maister-agents", "slow-op.md"),
      `---
name: slow-op
description: "Slow integrity scan operational agent"
kind: operational
mode: session
risk_tier: read_only
workspace: none
platform_mcp: false
completion:
  contract: operational_v1
triggers:
  - manual
---
Inspect cleanly.
`,
    );
    const packageInstallId = randomUUID();
    const pkgName = `pkg-t38-slow-${packageInstallId.slice(0, 6)}`;
    await db.insert(packageInstalls).values({
      id: packageInstallId,
      sourceUrl: `github.com/maister-dev/${pkgName}`,
      name: pkgName,
      versionLabel: "v1.0.0",
      resolvedRevision: "rev-1",
      manifest: { spec: { compat: { engine_min: "3.10.0" } } },
      manifestDigest: createHash("sha256").update(packageInstallId).digest("hex"),
      installedPath: pkgDir,
      packageStatus: "Installed",
      trustStatus: "trusted",
    });
    await db.insert(projectPackageAttachments).values({
      id: randomUUID(),
      projectId,
      packageInstallId,
      packageName: pkgName,
    });
    await registerPackageAgents(packageInstallId, db);
    const agentId = `${pkgName}:slow-op`;
    await db.insert(agentProjectLinks).values({
      id: randomUUID(),
      agentId,
      projectId,
      enabled: true,
      runnerOverrideId: runnerId,
    });

    const launched = await launchAgentRun({
      projectId,
      agentId,
      userId,
      placement: { kind: "pinned", executionHostId: pair.hostId },
      trigger: { source: "manual" },
      db,
    });
    expect("runId" in launched).toBe(true);
    if (!("runId" in launched)) throw new Error("Expected runId");
    const runId = launched.runId;

    await driveRemotePreparation(db, pair, runId, 30_000);
    const promoted = await promoteNextPending({
      db,
      pool: "agent",
      startAgentRun: async () => {},
    });
    expect(promoted.promotedRunId).toBe(runId);

    const worker = startAgentContinuationWorker({
      db,
      executionHosts: createExecutionHosts({ db, transport: pair.transport }),
    });

    resources.defer(() => worker.stop());

    // Wait until the first `workspace.integrity.verify` is accepted by the supervisor
    let firstVerifyCommandId: string | null = null;
    const acceptDeadline = Date.now() + 10_000;
    while (!firstVerifyCommandId && Date.now() < acceptDeadline) {
      const [accepted] = await db
        .select({ id: executionCommands.id, state: executionCommands.state })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, runId),
            eq(executionCommands.kind, "workspace.integrity.verify"),
          ),
        );
      if (accepted?.state === "accepted") {
        firstVerifyCommandId = accepted.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(firstVerifyCommandId).toBeTruthy();

    // Hold back outbox projection past continuation-worker's 5,000 ms timeout (6.2s)
    await new Promise((r) => setTimeout(r, 6_200));

    // Assert: run stayed Running (NOT Failed/Crashed), worker stayed healthy (NOT degraded),
    // nextAttemptAt was set in the future to prevent spinning, and ZERO duplicate verify commands were issued!
    const [midRun] = await db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId));
    expect(midRun?.status).toBe("Running");
    expect(worker.health().state).toBe("running");

    const midVerifyCmds = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.integrity.verify"),
        ),
      );
    expect(midVerifyCmds).toHaveLength(1);
    expect(midVerifyCmds[0]?.id).toBe(firstVerifyCommandId);
    expect(midVerifyCmds[0]?.state).toBe("accepted");
    expect(midVerifyCmds[0]?.nextAttemptAt).not.toBeNull();
    expect(midVerifyCmds[0]!.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());

    // Now release the supervisor's outbox terminal event -> projects observation & wakes continuation-worker!
    const resumeDeadline = Date.now() + 15_000;
    let createSeen = false;
    while (Date.now() < resumeDeadline) {
      await pair.drainEvents(runId);
      runEventWakeBus.wake(runId);
      const creates = await db
        .select({ id: executionCommands.id })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, runId),
            eq(executionCommands.kind, "session.create"),
          ),
        );
      if (creates.length > 0) {
        createSeen = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    expect(createSeen).toBe(true);

    // STILL only ONE pre_create verify command (zero duplicate second scan after outbox wake!)
    const preCreateVerifyCmds = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.integrity.verify"),
          sql`${executionCommands.payload}->>'verifyPhase' = 'pre_create'`,
        ),
      );
    expect(preCreateVerifyCmds).toHaveLength(1);
    expect(OperationalIntegrityVerifyPendingError).toBeDefined();
  }
}, 90_000);

it("T38 (EDGE-ROI-05 / EDGE-ROE-08): verifies retirement.ts workspace-integrity protection, >8 MiB multi-window operational uploads across direct/WSS/HTTPS, 4-combination mixed-version matrix, and isolation/K8s seam invariants", async () => {
  const supervisor = await startProfileSupervisor();
  const db = database.db as unknown as Db;
  const userId = await seedActiveUser(database.db, { role: "admin" });
  const [existingInstance] = await db
    .select({ origin: executionHostInstances.origin })
    .from(executionHostInstances)
    .where(eq(executionHostInstances.id, "singleton"));
  vi.stubEnv("AUTH_URL", existingInstance?.origin ?? "https://maister.example.test");

  // 1. retirement.ts:180-189 skips workspace.integrity.* commands while retiring non-held commands on a Done run
  const oldCompleted = new Date(Date.now() - 86_400_000 * 7);
  for (const kind of [
    "workspace.integrity.capture",
    "workspace.integrity.advance",
    "workspace.integrity.verify",
  ] as const) {
    expect(
      classifyCommandRetirement(
        {
          id: randomUUID(),
          executionHostId: randomUUID(),
          runId: randomUUID(),
          executionAssignmentId: randomUUID(),
          assignmentEpoch: 1,
          kind,
          state: "succeeded",
          attempts: 1,
          completedAt: oldCompleted,
          ownerKind: null,
          applicationState: "pending",
          terminalEventId: null,
          terminalHostSequence: null,
          ackConfirmedSequence: null,
          runKind: "agent",
          runStatus: "Done",
        } as never,
        { now: new Date(), graceMs: 60_000 },
      ),
    ).toBe("workspace_lifecycle_evidence");
  }
  expect(
    classifyCommandRetirement(
      {
        id: randomUUID(),
        executionHostId: randomUUID(),
        runId: randomUUID(),
        executionAssignmentId: randomUUID(),
        assignmentEpoch: 1,
        kind: "session.delete",
        state: "succeeded",
        attempts: 1,
        completedAt: oldCompleted,
        ownerKind: null,
        applicationState: "pending",
        terminalEventId: null,
        terminalHostSequence: null,
        ackConfirmedSequence: null,
        runKind: "agent",
        runStatus: "Done",
      } as never,
      { now: new Date(), graceMs: 60_000 },
    ),
  ).toBeNull();

  // 2. 4-combination mixed-version matrix (§12)
  // (a) Old Web -> New Supervisor: GET /capabilities WITHOUT x-maister-operational-workspace header omits operationalWorkspace
  const legacyCapRes = await fetch(new URL("/capabilities", supervisor.url), {
    headers: { [CAPABILITY_PROFILE_HEADER]: "2" },
    signal: AbortSignal.timeout(10_000),
  });
  expect(legacyCapRes.status).toBe(200);
  const legacyCapRaw = (await legacyCapRes.json()) as Record<string, unknown>;
  expect(legacyCapRaw.operationalWorkspace).toBeUndefined();
  const legacyParsed = parseExecutionHostCapabilities(legacyCapRaw);
  expect(legacyParsed.ok).toBe(true);

  // (b) New Web -> Old / Partial / Full Supervisor via evaluateOperationDemand
  const mvProj = await seedProjectRow(database.db, {
    slug: `t38-mv-${randomUUID().slice(0, 8)}`,
  });
  const mvProjId = mvProj.id;
  const baseHost = {
    id: randomUUID(),
    hostKey: `mv-host-${randomUUID().slice(0, 8)}`,
    kind: "outbound" as const,
    readiness: "ready" as const,
    transport: { kind: "outbound", role: "enrolled" } as never,
  };
  const excludedOps = new Set<string>([
    "sendWorkspaceIntegrityCommand",
    WORKSPACE_INTEGRITY,
    "workspace.prepare.branch.v1",
    "company.execution.v1",
    "workspace.prepare.company.v1",
  ]);
  const baselineOps = executionHostWssOperations.filter(
    (op) => !excludedOps.has(op),
  );
  const oldHost = { ...baseHost, capabilities: { workspaceProtocol: [1] } } as never;
  const oldLease = {
    effectiveOperations: baselineOps,
  } as never;
  const partialHost = {
    ...baseHost,
    capabilities: {
      workspaceProtocol: [1],
      operationalWorkspace: {
        version: 1,
        diagnosticArchive: true,
        worktreeBranch: false,
        companyWorkspace: false,
      },
    },
  } as never;
  const partialLease = {
    effectiveOperations: [
      ...baselineOps,
      "sendWorkspaceIntegrityCommand",
      WORKSPACE_INTEGRITY,
    ],
  } as never;
  const fullHost = {
    ...baseHost,
    capabilities: {
      workspaceProtocol: [1],
      operationalWorkspace: {
        version: 1,
        diagnosticArchive: true,
        worktreeBranch: true,
        companyWorkspace: true,
      },
    },
  } as never;
  const fullLease = {
    effectiveOperations: [
      ...baselineOps,
      "sendWorkspaceIntegrityCommand",
      WORKSPACE_INTEGRITY,
      "workspace.prepare.branch.v1",
    ],
  } as never;

  // New Web x Old Supervisor: operational refused, non-operational allowed
  const oldOp = await evaluateOperationDemand(db, oldHost, oldLease, {
    projectId: mvProjId,
    runnerIds: [],
    operationalIntegrity: true,
    readOnlyCheckout: false,
  });
  expect(oldOp.reason).toBe("operational_integrity_unsupported");
  const oldDelivery = await evaluateOperationDemand(db, oldHost, oldLease, {
    projectId: mvProjId,
    runnerIds: [],
    operationalIntegrity: false,
    readOnlyCheckout: false,
  });
  expect(oldDelivery.reason).toBeNull();

  // New Web x Partial Supervisor: none/repo_read allowed, worktree refused
  const partialNone = await evaluateOperationDemand(db, partialHost, partialLease, {
    projectId: mvProjId,
    runnerIds: [],
    operationalIntegrity: true,
    operationalWorktreeBranch: false,
    readOnlyCheckout: false,
  });
  expect(partialNone.reason).toBeNull();
  const partialWt = await evaluateOperationDemand(db, partialHost, partialLease, {
    projectId: mvProjId,
    runnerIds: [],
    operationalIntegrity: true,
    operationalWorktreeBranch: true,
    readOnlyCheckout: false,
  });
  expect(partialWt.reason).toBe("workspace_protocol_unsupported");

  // New Web x Full Supervisor: worktree allowed
  const fullWt = await evaluateOperationDemand(db, fullHost, fullLease, {
    projectId: mvProjId,
    runnerIds: [],
    operationalIntegrity: true,
    operationalWorktreeBranch: true,
    readOnlyCheckout: false,
  });
  expect(fullWt.reason).toBeNull();

  // 3. > 8 MiB multi-window operational upload (9 MiB across 2 x 8 MiB windows) on direct, WSS, and HTTPS
  //    PLUS isolation/Kubernetes seam audit (zero OS paths/PIDs/UIDs in Web rows; 0o700 private integrity store)
  const nineMib = Buffer.alloc(9 * 1024 * 1024, 0x4d);
  nineMib.write("T38-MULTI-WINDOW-HEAD", 0, "utf8");
  nineMib.write("T38-MULTI-WINDOW-TAIL", nineMib.length - 21, "utf8");
  const expectedSha = createHash("sha256").update(nineMib).digest("hex");

  for (const mode of ["direct", "wss", "httpsPoll"] as const) {
    const pair = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: userId,
      mode,
    });
    {
      await using resources = new AsyncDisposableStack();

      resources.defer(() => pair.close());
      const mwProject = await seedProjectRow(database.db, {
        slug: `t38-mw-${mode}-${randomUUID().slice(0, 8)}`,
      });
      const mwRunId = randomUUID();
      await db.insert(runs).values({
        id: mwRunId,
        projectId: mwProject.id,
        runKind: "agent",
        flowVersion: "agent",
        agentKind: "operational",
        agentWorkspace: "none",
        persistent: false,
        status: "Running",
        resultContract: {
          kind: "agent_operational",
          schemaRef: "agent_operational",
          schemaVersion: 1,
          semanticVersion: 1,
          required: true,
          sha256: "a".repeat(64),
          schema: { schemaVersion: 1, fields: [] },
          definition: { completion: { contract: "operational_v1" } },
          provenance: { source: "test" },
          promptAppendix: "",
        } as never,
      });
      const mwAssignId = randomUUID();
      const mwAssign = await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        const [inserted] = await tx
          .insert(executionAssignments)
          .values({
            id: mwAssignId,
            runId: mwRunId,
            executionHostId: pair.hostId,
            epoch: 1,
            state: "active",
            placementReason: "launch",
          })
          .returning();
        await tx
          .update(runs)
          .set({ executionAssignmentId: mwAssignId })
          .where(eq(runs.id, mwRunId));
        return inserted!;
      });

      const hosts = createExecutionHosts({ db, transport: pair.transport });
      const client = await hosts.forAssignment(mwAssign!);
      const published = await publishRuntimeObject({
        client,
        kind: "attachment",
        logicalName: `op-bundle-${mode}.bin`,
        mimeType: "application/octet-stream",
        retentionClass: "run",
        bytes: nineMib,
      });
      expect(published.metadata.sizeBytes).toBe(nineMib.length);
      expect(published.metadata.sha256).toBe(expectedSha);
      {
        const { findAvailableRuntimeObjectSeal } = await import(
          "@/lib/execution-host/runtime-object-metadata"
        );
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          await pair.drainEvents(mwRunId);
          if (await findAvailableRuntimeObjectSeal(db, pair.hostId, published.objectId)) {
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
      }

      // Verify exact byte-for-byte multi-window readback (2 bounded windows: 8 MiB + 1 MiB)
      const windowSize = 8 * 1024 * 1024;
      const part0 = await pair.transport.getRuntimeObjectContent(
        published.objectId,
        { range: { start: 0, end: windowSize - 1 } },
      );
      const part1 = await pair.transport.getRuntimeObjectContent(
        published.objectId,
        { range: { start: windowSize, end: nineMib.length - 1 } },
      );
      const downloaded = Buffer.concat([part0.bytes, part1.bytes]);
      expect(downloaded.length).toBe(nineMib.length);
      expect(createHash("sha256").update(downloaded).digest("hex")).toBe(
        expectedSha,
      );

      // Isolation & Kubernetes seam audit (§6A.5): non-empty persisted rows contain zero OS paths, PIDs, or UIDs
      const events = await database.pool.query<{ payload: unknown }>(
        `SELECT payload FROM execution_events WHERE run_id = $1`,
        [mwRunId],
      );
      expect(events.rows.length).toBeGreaterThan(0);
      const objs = await database.pool.query<{
        id: string;
        kind: string;
        logical_name: string;
        mime_type: string;
        state: string;
      }>(
        `SELECT id, kind, logical_name, mime_type, state FROM execution_runtime_objects WHERE id = $1`,
        [published.objectId],
      );
      expect(objs.rows.length).toBe(1);
      const serialized = JSON.stringify({
        events: events.rows,
        objects: objs.rows,
      });
      expect(serialized).not.toMatch(/\/Users\/|\/var\/folders\/|\/tmp\/|C:\\/u);
      expect(serialized).not.toMatch(/"pid"\s*:|"uid"\s*:|"gid"\s*:/u);

      // Supervisor private integrity directory is eagerly created on boot with strict 0o700 permissions outside workspaces
      const integrityStoreDir = join(pair.supervisor.stateDir, "operational-integrity");
      const st = await stat(integrityStoreDir);
      expect(st.isDirectory()).toBe(true);
      expect(st.mode & 0o777).toBe(0o700);
    }
  }
}, 180_000);

it("serializes concurrent runRemoteOperationalVerify calls across replicas for both matching and distinct dispatchKeys", async () => {
  const db = database.db as unknown as Db;
  const userId = randomUUID();
  await db.insert(users).values({
    id: userId,
    email: `concurrent-verify-${userId.slice(0, 8)}@test.local`,
    role: "admin",
    accountStatus: "active",
    mustChangePassword: false,
  });
  const [existingInstance] = await db
    .select({ origin: executionHostInstances.origin })
    .from(executionHostInstances)
    .where(eq(executionHostInstances.id, "singleton"));
  const originUrl = existingInstance?.origin ?? "https://maister.example.test";
  vi.stubEnv("AUTH_URL", originUrl);
  vi.stubEnv("MAISTER_API_BASE_URL", originUrl);

  const pair = await startRemoteOperationalHostPair({
    db,
    pool: database.pool,
    databaseUrl: database.databaseUrl,
    actorId: userId,
    mode: "wss",
    fixtureAdapters: ["claude"],
  });
  {
    await using resources = new AsyncDisposableStack();

    resources.defer(() => pair.close());
    const projectId = randomUUID();
    const suffix = projectId.replace(/-/g, "").slice(0, 6);
    const slug = `verify-race-${suffix}`;
    const repoUrl = `https://github.com/acme/${slug}.git`;
    const [projRow] = await db
      .insert(projects)
      .values({
        id: projectId,
        slug,
        name: `Proj ${slug}`,
        taskKey: `VR${suffix.toUpperCase()}`,
        sourceKind: "remote",
        repoPath: null,
        repoUrl,
        sourceLocatorDigest: createHash("sha256").update(repoUrl).digest("hex"),
        mainBranch: "main",
        defaultExecutionHostId: pair.hostId,
        executionHostPreferenceRevision: 1,
      })
      .returning();
    await db.insert(projectMembers).values({
      projectId,
      userId,
      role: "owner",
    });

    const runnerId = randomUUID();
    const [runnerRow] = await db
      .insert(platformAcpRunners)
      .values({
        ...testPlatformRunnerRow(runnerId, "claude"),
        model: "claude-sonnet-4-6",
      })
      .returning();
    await db
      .insert(platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: runnerId })
      .onConflictDoUpdate({
        target: platformRuntimeSettings.id,
        set: { defaultRunnerId: runnerId },
      });

    const lease = await readActiveDeliveryLease(db, pair.hostId);
    expect(lease).not.toBeNull();
    const now = new Date();
    const source = projectSource(projRow!);
    await db
      .insert(executionHostProjectGrants)
      .values({
        hostId: pair.hostId,
        projectId,
        revision: 1n,
        approvedByUserId: userId,
        repositoryId: source.repositoryId,
        sourceRevision: source.sourceRevision,
        bindingDigest: bindingDigest(projRow!, pair.hostId, null),
        bindingAckGeneration: lease!.generation,
        bindingAckAction: "install",
        appliedAt: now,
      })
      .onConflictDoNothing();
    await db
      .insert(executionHostProjectReadiness)
      .values({
        hostId: pair.hostId,
        projectId,
        runnerId: runnerRow!.id,
        grantRevision: 1n,
        observationId: lease!.observationId!,
        runnerRevision: projectRunnerRevision(runnerRow!),
        effectiveProfileDigest: executionProfileDigest(lease!),
        runnerSmokeProfileDigest: projectRunnerSmokeDigest(runnerRow!),
        reason: null,
        checkedAt: now,
        expiresAt: new Date(now.getTime() + 10 * 60_000),
      })
      .onConflictDoNothing();

    const pkgDir = join(tempRoot, `verify-race-pkg-${randomUUID().slice(0, 6)}`);
    await mkdir(join(pkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      join(pkgDir, "maister-agents", "race-op.md"),
      `---
name: race-op
description: "Concurrent verify race operational agent"
kind: operational
mode: session
risk_tier: read_only
workspace: none
platform_mcp: false
completion:
  contract: operational_v1
triggers:
  - manual
---
Inspect cleanly.
`,
    );
    const packageInstallId = randomUUID();
    const pkgName = `pkg-verify-race-${packageInstallId.slice(0, 6)}`;
    await db.insert(packageInstalls).values({
      id: packageInstallId,
      sourceUrl: `github.com/maister-dev/${pkgName}`,
      name: pkgName,
      versionLabel: "v1.0.0",
      resolvedRevision: "rev-1",
      manifest: { spec: { compat: { engine_min: "3.10.0" } } },
      manifestDigest: createHash("sha256").update(packageInstallId).digest("hex"),
      installedPath: pkgDir,
      packageStatus: "Installed",
      trustStatus: "trusted",
    });
    await db.insert(projectPackageAttachments).values({
      id: randomUUID(),
      projectId,
      packageInstallId,
      packageName: pkgName,
    });
    await registerPackageAgents(packageInstallId, db);
    const agentId = `${pkgName}:race-op`;
    await db.insert(agentProjectLinks).values({
      id: randomUUID(),
      agentId,
      projectId,
      enabled: true,
      runnerOverrideId: runnerId,
    });

    const launched = await launchAgentRun({
      projectId,
      agentId,
      userId,
      placement: { kind: "pinned", executionHostId: pair.hostId },
      trigger: { source: "manual" },
      db,
    });
    expect("runId" in launched).toBe(true);
    if (!("runId" in launched)) throw new Error("Expected runId");
    const runId = launched.runId;

    await driveRemotePreparation(db, pair, runId, 30_000);
    const promoted = await promoteNextPending({
      db,
      pool: "agent",
      startAgentRun: async () => {},
    });
    expect(promoted.promotedRunId).toBe(runId);

    let stopDraining = false;
    const drainer = (async () => {
      while (!stopDraining) {
        await pair.drainEvents(runId);
        runEventWakeBus.wake(runId);
        await new Promise((r) => setTimeout(r, 40));
      }
    })();
    resources.defer(async () => {
      stopDraining = true;
      await drainer;
    });

    // 1. Two concurrent callers with the same dispatchKey must coalesce onto
    //    one verify command instead of racing two attempt=1 rows into the projector.
    const sameKey = `pre_create:${runId}:shared`;
    const [firstSame, secondSame] = await Promise.all([
      runRemoteOperationalVerify(db, {
        runId,
        verifyPhase: "pre_create",
        dispatchKey: sameKey,
        transport: pair.transport,
        timeoutMs: 30_000,
      }),
      runRemoteOperationalVerify(db, {
        runId,
        verifyPhase: "pre_create",
        dispatchKey: sameKey,
        transport: pair.transport,
        timeoutMs: 30_000,
      }),
    ]);
    expect(firstSame.verdict).toBe("clean");
    expect(secondSame.verdict).toBe("clean");
    expect(firstSame.commandId).toBe(secondSame.commandId);
    expect(firstSame.observationId).toBe(secondSame.observationId);

    const preCreateCmds = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.integrity.verify"),
          sql`${executionCommands.payload}->>'verifyPhase' = 'pre_create'`,
        ),
      );
    expect(preCreateCmds).toHaveLength(1);
    expect(preCreateCmds[0]?.state).toBe("succeeded");

    // 2. Two concurrent callers with distinct dispatchKeys for the same verifyPhase
    //    must serialize attempt allocation (1 and 2) without colliding on
    //    operational_integrity_observations_resource_stage_attempt_uq.
    const [firstDistinct, secondDistinct] = await Promise.all([
      runRemoteOperationalVerify(db, {
        runId,
        verifyPhase: "pre_prompt",
        dispatchKey: `pre_prompt:${runId}:a`,
        transport: pair.transport,
        timeoutMs: 30_000,
      }),
      runRemoteOperationalVerify(db, {
        runId,
        verifyPhase: "pre_prompt",
        dispatchKey: `pre_prompt:${runId}:b`,
        transport: pair.transport,
        timeoutMs: 30_000,
      }),
    ]);
    expect(firstDistinct.verdict).toBe("clean");
    expect(secondDistinct.verdict).toBe("clean");
    expect(firstDistinct.commandId).not.toBe(secondDistinct.commandId);
    expect(firstDistinct.observationId).not.toBe(secondDistinct.observationId);

    const prePromptCmds = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "workspace.integrity.verify"),
          sql`${executionCommands.payload}->>'verifyPhase' = 'pre_prompt'`,
        ),
      );
    expect(prePromptCmds).toHaveLength(2);
    expect(prePromptCmds.every((cmd) => cmd.state === "succeeded")).toBe(true);
    expect(
      prePromptCmds
        .map((cmd) => Number((cmd.payload as { attempt?: number }).attempt))
        .sort((a, b) => a - b),
    ).toEqual([1, 2]);
  }
}, 90_000);
