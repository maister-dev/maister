import type { Db } from "@/lib/execution-host/db";
import type { CommandReceipt } from "@/lib/execution-host/contracts";
import type {
  IsolationCapability,
  IsolationIntent,
} from "../../../../runtime/execution-isolation";
import type { EffectiveIsolationPolicy } from "../../../../runtime/isolation-access-policy";

import { randomUUID } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  executionAssignments,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  platformRuntimeSettings,
  projectMembers,
  projects,
  runs,
  users,
  workspaces,
} from "@/lib/db/schema";
import { mintAssignment } from "@/lib/execution-host/assignments";
import {
  createReceiptRequestDigest,
  normalizeCommandReceiptV2,
} from "@/lib/execution-host/command-receipt";
import { storeCreateIntent } from "@/lib/execution-host/create-intent";
import { redactPayload } from "@/lib/execution-host/redact";
import { persistSessionIsolation } from "@/lib/execution-host/session-isolation";
import {
  asAssignmentId,
  asCommandId,
  asExecutionWorkspaceId,
} from "@/lib/execution-host/types";
import { retryRunIsolationVerification } from "@/lib/execution-isolation/retry-verification";
import { readRunIsolationProjection } from "@/lib/execution-isolation/run-projection";
import { applyWorkspaceEvidence } from "@/lib/execution-host/events/workspace-prepare-projector";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { claimAddressedRunStop } from "@/lib/execution-host/workspace-stop";
import { seedLocalHost, seedProjectRow } from "@/test-support/execution-host-seed";
import { createFakeExecutionHost } from "@/test-support/fake-execution-host";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { isolationCapabilityDigest } from "../../../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../../../runtime/isolation-access-policy";
import {
  WORKSPACE_RUN_OPERATION,
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
} from "../../../../runtime/workspace-prepare";
import { commandRequestDigest } from "../../../../supervisor/src/command-receipts";

const origin = "http://localhost:3999";

const sessionRef = vi.hoisted((): { value: { user: { id: string; role: string } } | null } => ({
  value: null,
}));
const transportRef = vi.hoisted((): {
  getCommandReceipt: ((id: string) => Promise<CommandReceipt | null>) | null;
  getWorkspaceCommandReceipt: ((id: string) => Promise<any>) | null;
} => ({
  getCommandReceipt: null,
  getWorkspaceCommandReceipt: null,
}));

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => sessionRef.value),
  signIn: vi.fn(),
  signOut: vi.fn(),
  handlers: {},
}));

let database: StartedPostgresTestDb;
vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

vi.mock("@/lib/execution-host/default-transport", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/execution-host/default-transport")>();

  return {
    ...actual,
    transportForExecutionHost: (host: Parameters<typeof actual.transportForExecutionHost>[0]) => {
      const base = actual.transportForExecutionHost(host);

      return {
        ...base,
        getCommandReceipt: async (commandId: string) =>
          transportRef.getCommandReceipt
            ? transportRef.getCommandReceipt(commandId)
            : base.getCommandReceipt(commandId),
        getWorkspaceCommandReceipt: async (commandId: string) =>
          transportRef.getWorkspaceCommandReceipt
            ? transportRef.getWorkspaceCommandReceipt(commandId)
            : base.getWorkspaceCommandReceipt?.(commandId) ?? null,
      };
    },
  };
});

const memberUserId = randomUUID();
const viewerUserId = randomUUID();
const outsiderUserId = randomUUID();

beforeAll(async () => {
  vi.stubEnv("AUTH_URL", origin);
  database = await startMainPostgresTestDb({
    databaseName: "retry_verification_route",
    poolMax: 4,
  });
  await declareCurrentTestDatabaseWriter(database);

  await database.db.insert(users).values([
    {
      id: memberUserId,
      email: "member@retry.test",
      role: "member",
      accountStatus: "active",
    },
    {
      id: viewerUserId,
      email: "viewer@retry.test",
      role: "member",
      accountStatus: "active",
    },
    {
      id: outsiderUserId,
      email: "outsider@retry.test",
      role: "member",
      accountStatus: "active",
    },
  ]);

  await database.db
    .insert(platformRuntimeSettings)
    .values({ id: "singleton" })
    .onConflictDoNothing();
  await database.db
    .update(platformRuntimeSettings)
    .set({ isolationAdmissionState: "active" });
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.stop();
});

beforeEach(() => {
  sessionRef.value = { user: { id: memberUserId, role: "member" } };
  transportRef.getCommandReceipt = null;
  transportRef.getWorkspaceCommandReceipt = null;
});

function postRetry(runId: string, requestOrigin: string | null = origin): NextRequest {
  return new NextRequest(
    `${origin}/api/runs/${runId}/isolation/retry-verification`,
    {
      method: "POST",
      headers: {
        ...(requestOrigin === null ? {} : { origin: requestOrigin }),
      },
    },
  );
}

async function seedHeldRunFixture() {
  const db = database.db as unknown as Db;
  const project = await seedProjectRow(database.db);
  const storeId = randomUUID();
  const bootId = randomUUID();

  await db
    .update(executionHosts)
    .set({ retiredAt: new Date() })
    .where(and(eq(executionHosts.kind, "local_direct"), isNull(executionHosts.retiredAt)));
  const host = await seedLocalHost(database.db, { bootId });
  const createdAt = new Date("2026-12-23T12:00:00.000Z");

  await db.insert(projectMembers).values([
    {
      id: randomUUID(),
      projectId: project.id,
      userId: memberUserId,
      role: "member",
    },
    {
      id: randomUUID(),
      projectId: project.id,
      userId: viewerUserId,
      role: "viewer",
    },
  ]);
  await db
    .update(projects)
    .set({ isolationRevision: 1n, isolationPolicy: { required: true } })
    .where(eq(projects.id, project.id));

  const sessionPolicy: EffectiveIsolationPolicy = {
    version: 1,
    workspace: "none",
    network: "none",
    destinationIds: [],
    serviceIds: [],
    toolIds: [],
    mcpIds: [],
    readOnlyRootIds: [],
    writableRootIds: [],
    limits: {
      timeoutMs: 60_000,
      memoryBytes: 1_073_741_824,
      cpuMillicores: 1000,
      processes: 16,
    },
    hardLimits: [],
  };
  const wsPolicy: EffectiveIsolationPolicy = {
    ...sessionPolicy,
    workspace: "worktree",
  };
  const sessionPolicyDigest = isolationPolicyDigest(sessionPolicy);
  const wsPolicyDigest = isolationPolicyDigest(wsPolicy);
  const authorityDigest = "a".repeat(64);
  const capability: IsolationCapability = {
    version: 1,
    hostKey: host.hostKey,
    storeId,
    bootId,
    build: "fixture",
    os: "darwin",
    osVersion: "26.6.2",
    arch: "arm64",
    driver: "darwin_seatbelt",
    driverVersion: "1",
    profiles: [
      {
        workloadClass: "acp_session",
        workspace: "none",
        network: "none",
        hardLimits: [],
      },
      {
        workloadClass: "workspace_command",
        workspace: "worktree",
        network: "none",
        hardLimits: [],
      },
    ],
  };
  const capabilityDigest = isolationCapabilityDigest(capability);

  await db
    .update(executionHosts)
    .set({
      capabilities: {
        isolation: capability,
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          storeId,
          bootId,
          observedAt: createdAt.toISOString(),
        },
      },
    })
    .where(eq(executionHosts.id, host.id));

  const runId = randomUUID();

  await db.insert(runs).values({
    id: runId,
    projectId: project.id,
    runKind: "flow",
    flowVersion: "fixture",
    flowRevision: "fixture",
    status: "Pending",
    isolationCaptureVersion: 1,
    isolationDecisions: {
      slots: [
        {
          version: 1,
          slot: "default",
          runnerId: null,
          required: true,
          policy: sessionPolicy,
          policyDigest: sessionPolicyDigest,
          sourceRevisions: {
            platform: 0,
            project: { id: project.id, revision: 1 },
            runner: null,
            authorityDigest,
          },
        },
      ],
      workspace: {
        version: 1,
        slot: "workspace_command",
        runnerId: null,
        required: true,
        policy: wsPolicy,
        policyDigest: wsPolicyDigest,
        sourceRevisions: {
          platform: 0,
          project: { id: project.id, revision: 1 },
          runner: null,
          authorityDigest,
        },
      },
    },
  });

  const assignment = await db.transaction((tx) =>
    mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }),
  );
  const assignmentId = asAssignmentId(assignment.id);
  const wsHandle = asExecutionWorkspaceId(
    `ws_${randomUUID().replaceAll("-", "")}`,
  );
  const wsRowId = randomUUID();

  await db
    .update(executionAssignments)
    .set({ executionWorkspaceId: wsHandle })
    .where(eq(executionAssignments.id, assignmentId));
  await db.insert(workspaces).values({
    id: wsRowId,
    runId,
    projectId: project.id,
    branch: "fixture",
    ownershipKind: "host_owned",
    executionHostId: host.id,
    executionWorkspaceId: wsHandle,
    preparationAssignmentId: assignmentId,
    workspaceGeneration: 1,
    workspaceInputDigest: authorityDigest,
  });
  await db.insert(executionCommands).values({
    id: randomUUID(),
    runId,
    executionAssignmentId: assignmentId,
    executionHostId: host.id,
    assignmentEpoch: assignment.epoch,
    kind: "workspace.materialize",
    targetSessionId: wsHandle,
    state: "succeeded",
    maxAttempts: 3,
    completedAt: createdAt,
    payload: { generation: 1, manifestDigest: authorityDigest, objects: [] },
    result: {
      generation: 1,
      inputGeneration: 1,
      manifestDigest: authorityDigest,
    },
  });
  await db
    .update(workspaces)
    .set({ workspaceMaterializationGeneration: 1 })
    .where(eq(workspaces.id, wsRowId));
  await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));

  const sessionCommandId = asCommandId(randomUUID());
  const sessionIntent: IsolationIntent = {
    version: 1,
    policy: sessionPolicy,
    policyDigest: sessionPolicyDigest,
    authorityDigest,
    expiresAt: new Date(createdAt.getTime() + 60_000).toISOString(),
    owner: {
      kind: "acp_session",
      commandId: sessionCommandId,
      runId,
      assignmentId,
      assignmentEpoch: assignment.epoch,
      slot: "default",
    },
    target: {
      hostKey: host.hostKey,
      storeId,
      bootId,
      capabilityDigest,
      workspace: { id: wsHandle, generation: 1 },
    },
  };
  const sessionEnvelope = {
    command: {
      id: sessionCommandId,
      kind: "session.create" as const,
      issuedAt: createdAt.toISOString(),
    },
    fence: {
      hostKey: host.hostKey,
      runId,
      assignmentId,
      assignmentEpoch: assignment.epoch,
    },
    payload: {
      stepId: "implement",
      sessionName: "default",
      executionWorkspaceId: wsHandle,
      executor: { agent: "codex" as const, model: "fixture" },
      isolationIntent: sessionIntent,
    },
  };
  const createIntent = storeCreateIntent({
    envelope: sessionEnvelope,
    generation: 0,
    supersedesCommandId: null,
    sessionFallback: false,
    owner: { variant: "agent", turnId: "turn-1", promptOrdinal: 0 },
  });

  const sessionBindingId = await db.transaction(async (tx) => {
    const [cmd] = await tx
      .insert(executionCommands)
      .values({
        id: sessionCommandId,
        runId,
        executionAssignmentId: assignmentId,
        executionHostId: host.id,
        assignmentEpoch: assignment.epoch,
        kind: "session.create",
        targetSessionId: "sess-1",
        state: "failed",
        attempts: 1,
        maxAttempts: 3,
        createdAt,
        completedAt: createdAt,
        payload: redactPayload("session.create", sessionEnvelope.payload),
        createIntent,
      })
      .returning();

    const bindingId = await persistSessionIsolation(tx, cmd);

    if (!bindingId) throw new Error("Expected protected create binding");
    await tx
      .update(executionIsolationBindings)
      .set({ state: "held", holdReason: "receipt_unavailable" })
      .where(eq(executionIsolationBindings.id, bindingId));

    return bindingId;
  });

  const fake = createFakeExecutionHost({
    hostKey: host.hostKey,
    bootId,
    storeId,
  });
  const retiredAt = new Date(createdAt.getTime() + 1_000).toISOString();
  const sessionReceipt = normalizeCommandReceiptV2({
    receiptVersion: 2,
    commandId: sessionCommandId,
    kind: "session.create",
    hostKey: host.hostKey,
    runId,
    assignmentId,
    assignmentEpoch: assignment.epoch,
    hostSessionId: null,
    requestSchema: "maister.command.request.v2",
    requestSha256: createReceiptRequestDigest(sessionEnvelope),
    receivedAt: createdAt.toISOString(),
    phase: "rejected",
    httpStatus: 409,
    terminal: {
      outcomeVersion: 2,
      status: "failed",
      eventId: randomUUID(),
      streamId: randomUUID(),
      sequence: "1",
      result: null,
      error: { code: "PRECONDITION", message: "fixture refused" },
    },
    isolationRetirement: {
      version: 1,
      owner: sessionIntent.owner,
      target: sessionIntent.target,
      policyDigest: sessionPolicyDigest,
      reason: "no_start",
      evidenceDigest: "b".repeat(64),
      observedAt: retiredAt,
    },
  });

  return {
    db,
    project,
    host,
    storeId,
    bootId,
    createdAt,
    runId,
    assignmentId,
    assignmentEpoch: assignment.epoch,
    wsHandle,
    wsPolicy,
    wsPolicyDigest,
    authorityDigest,
    capabilityDigest,
    sessionCommandId,
    sessionBindingId,
    sessionReceipt,
    fake,
  };
}

describe("POST /api/runs/[runId]/isolation/retry-verification & bounded recovery", () => {
  it("enforces session, origin, UUID, concealed 404, recoverRun RBAC, 409 unheld conflict, and Cache-Control: private, no-store", async () => {
    const { POST } = await import(
      "@/app/api/runs/[runId]/isolation/retry-verification/route"
    );
    const fixture = await seedHeldRunFixture();

    sessionRef.value = null;
    const unauth = await POST(postRetry(fixture.runId), {
      params: Promise.resolve({ runId: fixture.runId }),
    });

    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("cache-control")).toBe("private, no-store");

    sessionRef.value = { user: { id: memberUserId, role: "member" } };
    const crossOrigin = await POST(
      postRetry(fixture.runId, "https://foreign.example"),
      { params: Promise.resolve({ runId: fixture.runId }) },
    );

    expect(crossOrigin.status).toBe(403);
    expect(crossOrigin.headers.get("cache-control")).toBe("private, no-store");

    const badRunId = await POST(postRetry("not-a-uuid"), {
      params: Promise.resolve({ runId: "not-a-uuid" }),
    });

    expect(badRunId.status).toBe(400);
    expect(badRunId.headers.get("cache-control")).toBe("private, no-store");

    const missingRunId = randomUUID();
    const missing = await POST(postRetry(missingRunId), {
      params: Promise.resolve({ runId: missingRunId }),
    });

    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("private, no-store");

    sessionRef.value = { user: { id: outsiderUserId, role: "member" } };
    const outsider = await POST(postRetry(fixture.runId), {
      params: Promise.resolve({ runId: fixture.runId }),
    });

    expect(outsider.status).toBe(404);
    expect(outsider.headers.get("cache-control")).toBe("private, no-store");

    sessionRef.value = { user: { id: viewerUserId, role: "member" } };
    const viewer = await POST(postRetry(fixture.runId), {
      params: Promise.resolve({ runId: fixture.runId }),
    });

    expect(viewer.status).toBe(403);
    expect(viewer.headers.get("cache-control")).toBe("private, no-store");

    // Authorized member receives 200 and verified projection once receipt returns isolationRetirement.
    sessionRef.value = { user: { id: memberUserId, role: "member" } };
    transportRef.getCommandReceipt = async (id) =>
      id === fixture.sessionCommandId ? fixture.sessionReceipt : null;

    const ok = await POST(postRetry(fixture.runId), {
      params: Promise.resolve({ runId: fixture.runId }),
    });

    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("private, no-store");
    const body = (await ok.json()) as {
      isolation: { slots: Array<{ status: string; retirement: string; action: string | null }> };
    };

    expect(body.isolation.slots[0]).toMatchObject({
      status: "unavailable",
      retirement: "verified",
      action: "choose_host",
    });

    // Calling again once no held/outstanding scope remains returns 409 conflict.
    const unheld = await POST(postRetry(fixture.runId), {
      params: Promise.resolve({ runId: fixture.runId }),
    });

    expect(unheld.status).toBe(409);
    expect(unheld.headers.get("cache-control")).toBe("private, no-store");
  }, 60_000);

  it("schedules nextRetryAt without blocking on contended runs row locks and settles workspace_command receipts without deleting unverified scopes", async () => {
    const fixture = await seedHeldRunFixture();
    const retryAt = new Date("2026-12-23T12:05:00.000Z");

    // 1. Receipt unavailable -> 202, held binding preserved, nextRetryAt scheduled to now().
    const pendingRes = await retryRunIsolationVerification(
      fixture.db,
      fixture.runId,
      {
        now: () => retryAt,
        transportForHost: () => ({
          ...fixture.fake.transport,
          getCommandReceipt: async () => null,
        }),
      },
    );

    expect(pendingRes.status).toBe(202);
    const [afterPending] = await fixture.db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, fixture.sessionBindingId));

    expect(afterPending?.state).toBe("held");
    expect(afterPending?.nextRetryAt?.toISOString()).toBe(retryAt.toISOString());

    // 2. Contended runs row lock held in another PG connection -> returns 202 immediately without blocking (FOR UPDATE SKIP LOCKED).
    const client = await database.pool.connect();

    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM runs WHERE id = $1 FOR UPDATE", [
        fixture.runId,
      ]);

      const contendedAt = new Date("2026-12-23T12:06:00.000Z");
      const contendedRes = await retryRunIsolationVerification(
        fixture.db,
        fixture.runId,
        {
          now: () => contendedAt,
          transportForHost: () => ({
            ...fixture.fake.transport,
            getCommandReceipt: async () => fixture.sessionReceipt,
          }),
        },
      );

      expect(contendedRes.status).toBe(202);
      const [stillHeld] = await fixture.db
        .select()
        .from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.id, fixture.sessionBindingId));

      expect(stillHeld?.state).toBe("held");
      expect(stillHeld?.nextRetryAt?.toISOString()).toBe(
        contendedAt.toISOString(),
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }

    // 3. Held workspace_command binding also settles on retry verification.
    const wsCmdId = asCommandId(randomUUID());
    const wsAt = new Date(fixture.createdAt.getTime() + 10_000);
    const wsIntent: IsolationIntent = {
      version: 1,
      policy: fixture.wsPolicy,
      policyDigest: fixture.wsPolicyDigest,
      authorityDigest: fixture.authorityDigest,
      expiresAt: new Date(wsAt.getTime() + 60_000).toISOString(),
      owner: {
        kind: "workspace_command",
        commandId: wsCmdId,
        runId: fixture.runId,
        assignmentId: fixture.assignmentId,
        assignmentEpoch: fixture.assignmentEpoch,
      },
      target: {
        hostKey: fixture.host.hostKey,
        storeId: fixture.storeId,
        bootId: fixture.bootId,
        capabilityDigest: fixture.capabilityDigest,
        workspace: { id: fixture.wsHandle, generation: 1 },
      },
    };
    const wsTarget = {
      operationId: WORKSPACE_RUN_OPERATION,
      target: { kind: "workspace", handle: fixture.wsHandle, generation: 1 },
    } as const;
    const wsRequestSha256 = workspaceCommandRequestDigest(
      {
        workspaceProtocol: 1,
        command: {
          id: wsCmdId,
          kind: "workspace.run",
          issuedAt: wsAt.toISOString(),
        },
        owner: {
          kind: "assignment",
          hostKey: fixture.host.hostKey,
          runId: fixture.runId,
          assignmentId: fixture.assignmentId,
          assignmentEpoch: fixture.assignmentEpoch,
        },
        payload: {
          generation: 1,
          workload: "cli",
          declarationId: "fixture:cli",
          inputGeneration: 1,
          inputDigest: fixture.authorityDigest,
          isolationIntent: wsIntent,
        },
      },
      wsTarget,
    );
    const wsBindingId = randomUUID();

    await fixture.db.transaction(async (tx) => {
      await tx.insert(executionCommands).values({
        id: wsCmdId,
        runId: fixture.runId,
        executionAssignmentId: fixture.assignmentId,
        executionHostId: fixture.host.id,
        assignmentEpoch: fixture.assignmentEpoch,
        kind: "workspace.run",
        targetSessionId: fixture.wsHandle,
        state: "failed",
        attempts: 1,
        maxAttempts: 3,
        createdAt: wsAt,
        completedAt: wsAt,
        payload: {
          generation: 1,
          workload: "cli",
          declarationId: "fixture:cli",
          inputGeneration: 1,
          inputDigest: fixture.authorityDigest,
          isolationIntent: wsIntent,
        },
      });
      await tx.insert(executionIsolationBindings).values({
        id: wsBindingId,
        ownerKind: "workspace_command",
        commandId: wsCmdId,
        runId: fixture.runId,
        assignmentId: fixture.assignmentId,
        assignmentEpoch: fixture.assignmentEpoch,
        executionHostId: fixture.host.id,
        hostKey: fixture.host.hostKey,
        hostStoreId: fixture.storeId,
        hostBootId: fixture.bootId,
        capabilityDigest: fixture.capabilityDigest,
        workspaceHandle: fixture.wsHandle,
        workspaceGeneration: 1,
        policyDigest: fixture.wsPolicyDigest,
        authorityDigest: fixture.authorityDigest,
        requestDigest: wsRequestSha256,
        isolationIntent: wsIntent as never,
        state: "pending",
        retryDeadlineAt: new Date(wsAt.getTime() + 60_000),
      });
      await tx
        .update(executionIsolationBindings)
        .set({ state: "held", holdReason: "receipt_unavailable" })
        .where(eq(executionIsolationBindings.id, wsBindingId));
    });

    const verifiedRes = await retryRunIsolationVerification(
      fixture.db,
      fixture.runId,
      {
        now: () => new Date("2026-12-23T12:07:00.000Z"),
        transportForHost: () => ({
          ...fixture.fake.transport,
          getCommandReceipt: async (id) =>
            id === fixture.sessionCommandId ? fixture.sessionReceipt : null,
          getWorkspaceCommandReceipt: async (id) => {
            if (id !== wsCmdId) return null;
            const refusal = {
              code: "PRECONDITION",
              message: "fixture failed",
              details: { reason: "no_start" },
            };

            return {
              operationId: WORKSPACE_RUN_OPERATION,
              target: wsTarget.target,
              owner: {
                kind: "assignment",
                hostKey: fixture.host.hostKey,
                runId: fixture.runId,
                assignmentId: fixture.assignmentId,
                assignmentEpoch: fixture.assignmentEpoch,
              },
              commandId: wsCmdId,
              requestSha256: wsRequestSha256,
              phase: "rejected",
              streamId: randomUUID(),
              eventId: randomUUID(),
              sequence: 1,
              outcomeSha256: workspaceEvidenceDigest({ refusal }),
              refusal,
              isolationRetirement: {
                version: 1,
                owner: wsIntent.owner,
                target: wsIntent.target,
                policyDigest: fixture.wsPolicyDigest,
                reason: "no_start",
                evidenceDigest: "f".repeat(64),
                observedAt: wsAt.toISOString(),
              },
            };
          },
        }),
      },
    );

    expect(verifiedRes.status).toBe(200);
    const [retiredSession] = await fixture.db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, fixture.sessionBindingId));
    const [retiredWs] = await fixture.db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, wsBindingId));

    expect(retiredSession?.state).toBe("retired");
    expect(retiredWs?.state).toBe("retired");
  }, 60_000);

  it("returns 503 when original host is unavailable and leaves held scope intact", async () => {
    const fixture = await seedHeldRunFixture();

    await fixture.db
      .update(executionHosts)
      .set({ retiredAt: new Date("2026-12-23T12:05:00.000Z") })
      .where(eq(executionHosts.id, fixture.host.id));

    await expect(
      retryRunIsolationVerification(fixture.db, fixture.runId),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "execution_host_unavailable" },
    });

    const [binding] = await fixture.db
      .select()
      .from(executionIsolationBindings)
      .where(
        and(
          eq(executionIsolationBindings.id, fixture.sessionBindingId),
          eq(executionIsolationBindings.state, "held"),
        ),
      );

    expect(binding?.state).toBe("held");
  }, 60_000);

  it("R4-07 & R4-05: indeterminate workspace receipt moves binding to held for operator recovery, and Web Stop issues fenced workspace.cancel for executing protected workspace.run", async () => {
    const fixture = await seedHeldRunFixture();
    const wsCmdId = randomUUID();
    const wsBindingId = randomUUID();
    const wsAt = new Date("2026-12-23T12:06:00.000Z");
    const wsIntent = {
      version: 1 as const,
      owner: {
        kind: "workspace_command" as const,
        runId: fixture.runId,
        commandId: wsCmdId,
        assignmentId: fixture.assignmentId,
        assignmentEpoch: fixture.assignmentEpoch,
      },
      target: {
        hostKey: fixture.host.hostKey,
        storeId: fixture.storeId,
        bootId: fixture.bootId,
        capabilityDigest: fixture.capabilityDigest,
        workspace: { id: fixture.wsHandle, generation: 1 },
      },
      policy: fixture.wsPolicy,
      policyDigest: fixture.wsPolicyDigest,
      authorityDigest: fixture.authorityDigest,
      expiresAt: "2026-12-23T12:07:00.000Z",
    };
    const wsRequest = {
      workspaceProtocol: 1 as const,
      command: {
        id: wsCmdId,
        kind: "workspace.run" as const,
        issuedAt: wsAt.toISOString(),
      },
      owner: {
        kind: "assignment" as const,
        hostKey: fixture.host.hostKey,
        runId: fixture.runId,
        assignmentId: fixture.assignmentId,
        assignmentEpoch: fixture.assignmentEpoch,
      },
      payload: {
        generation: 1,
        workload: "cli" as const,
        declarationId: "fixture:cli",
        inputGeneration: 1,
        inputDigest: fixture.authorityDigest,
        isolationIntent: wsIntent,
      },
    };
    const wsTarget = {
      operationId: WORKSPACE_RUN_OPERATION,
      target: { kind: "workspace", handle: fixture.wsHandle, generation: 1 },
    } as const;
    const wsRequestSha256 = workspaceCommandRequestDigest(wsRequest, wsTarget);

    await fixture.db.transaction(async (tx) => {
      await tx.insert(executionCommands).values({
        id: asCommandId(wsCmdId),
        runId: fixture.runId,
        executionAssignmentId: fixture.assignmentId,
        executionHostId: fixture.host.id,
        assignmentEpoch: fixture.assignmentEpoch,
        kind: "workspace.run",
        targetSessionId: fixture.wsHandle,
        state: "accepted",
        transportState: "acknowledged",
        attempts: 1,
        maxAttempts: 1,
        createdAt: wsAt,
        acceptedAt: wsAt,
        payload: {
          generation: 1,
          workload: "cli",
          declarationId: "fixture:cli",
          inputGeneration: 1,
          inputDigest: fixture.authorityDigest,
          isolationIntent: wsIntent,
        },
      });
      await tx.insert(executionIsolationBindings).values({
        id: wsBindingId,
        ownerKind: "workspace_command",
        commandId: wsCmdId,
        runId: fixture.runId,
        assignmentId: fixture.assignmentId,
        assignmentEpoch: fixture.assignmentEpoch,
        executionHostId: fixture.host.id,
        hostKey: fixture.host.hostKey,
        hostStoreId: fixture.storeId,
        hostBootId: fixture.bootId,
        capabilityDigest: fixture.capabilityDigest,
        workspaceHandle: fixture.wsHandle,
        workspaceGeneration: 1,
        policyDigest: fixture.wsPolicyDigest,
        authorityDigest: fixture.authorityDigest,
        requestDigest: wsRequestSha256,
        isolationIntent: wsIntent as never,
        state: "pending",
        retryDeadlineAt: new Date("2026-12-23T12:07:00.000Z"),
      });
    });

    // R4-05: claiming Stop while the protected workspace.run is executing MUST issue
    // a deterministic workspace.cancel targeting wsCmdId (instead of skipping it).
    const stopClaim = await claimAddressedRunStop(
      fixture.db,
      fixture.runId,
      memberUserId,
    );

    expect(stopClaim?.commands.length).toBeGreaterThanOrEqual(1);
    const issuedCancels = await fixture.db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, fixture.runId),
          eq(executionCommands.kind, "workspace.cancel"),
        ),
      );

    expect(
      issuedCancels.some((c) => c.payload.targetCommandId === wsCmdId),
    ).toBe(true);

    // R4-07: projecting an indeterminate workspace.command.terminal event MUST
    // transition the pending workspace_command binding to `held` (scope_unverified)
    // without manual SQL updates, exposing `retry_verification`.
    const indeterminateEventId = randomUUID();
    const indeterminateStreamId = randomUUID();

    await fixture.db.transaction(async (tx) => {
      await applyWorkspaceEvidence(
        tx as unknown as Db,
        {
          id: indeterminateEventId,
          runId: fixture.runId,
          executionAssignmentId: fixture.assignmentId,
          executionHostId: fixture.host.id,
          eventStreamId: indeterminateStreamId,
          hostSequence: 1n,
          runSequence: 1n,
          eventType: "workspace.command.terminal",
          payloadSchema: "maister.workspace.command.v1",
          occurredAt: new Date("2026-12-23T12:06:10.000Z"),
          ingestedAt: new Date("2026-12-23T12:06:10.000Z"),
          source: "host",
          ingestDisposition: "accepted",
          hostSessionId: null,
          payload: {
            workspaceReceipt: {
              commandId: wsCmdId,
              requestSha256: wsRequestSha256,
              operationId: WORKSPACE_RUN_OPERATION,
              target: wsTarget.target,
              owner: wsRequest.owner,
              phase: "indeterminate",
              streamId: indeterminateStreamId,
              eventId: indeterminateEventId,
              outcomeSha256: workspaceEvidenceDigest({
                condition: "effect_unconfirmed",
              }),
              condition: "effect_unconfirmed",
            },
          },
        } as never,
      );
    });

    const [heldWs] = await fixture.db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, wsBindingId));

    expect(heldWs).toMatchObject({
      state: "held",
      holdReason: "scope_unverified",
    });

    // Recovery sweep past retryDeadlineAt clears nextRetryAt while keeping `held`.
    await recoverExecutionCommands({
      db: fixture.db,
      transport: {
        ...fixture.fake.transport,
        getCommandReceipt: async () => null,
        getWorkspaceCommandReceipt: async () => null,
      },
      now: () => new Date("2026-12-23T12:08:00.000Z"),
    });
    const [expiredWs] = await fixture.db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, wsBindingId));

    expect(expiredWs).toMatchObject({
      state: "held",
      nextRetryAt: null,
    });

    // Operator Retry Verification settles BOTH the held workspace binding AND the
    // still-open `accepted` execution_commands row once the host returns proof.
    const terminalEventId = randomUUID();
    const refusal = {
      code: "PRECONDITION",
      message: "cancelled after stop",
      details: { reason: "no_start" },
    };
    const verifiedRes = await retryRunIsolationVerification(
      fixture.db,
      fixture.runId,
      {
        now: () => new Date("2026-12-23T12:08:30.000Z"),
        transportForHost: () => ({
          ...fixture.fake.transport,
          getCommandReceipt: async (id) =>
            id === fixture.sessionCommandId ? fixture.sessionReceipt : null,
          getWorkspaceCommandReceipt: async (id) => {
            if (id !== wsCmdId) return null;

            return {
              operationId: WORKSPACE_RUN_OPERATION,
              target: wsTarget.target,
              owner: wsRequest.owner,
              commandId: wsCmdId,
              requestSha256: wsRequestSha256,
              phase: "rejected",
              streamId: indeterminateStreamId,
              eventId: terminalEventId,
              outcomeSha256: workspaceEvidenceDigest({ refusal }),
              refusal,
              isolationRetirement: {
                version: 1,
                owner: wsIntent.owner,
                target: wsIntent.target,
                policyDigest: fixture.wsPolicyDigest,
                reason: "no_start",
                evidenceDigest: "e".repeat(64),
                observedAt: wsAt.toISOString(),
              },
            };
          },
        }),
      },
    );

    expect(verifiedRes.status).toBe(200);
    const [settledWsBinding] = await fixture.db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, wsBindingId));
    const [settledWsCmd] = await fixture.db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, wsCmdId));

    expect(settledWsBinding?.state).toBe("retired");
    expect(settledWsCmd?.state).toBe("failed");
    expect(settledWsCmd?.transportState).toBe("acknowledged");
    const projection = await readRunIsolationProjection(
      fixture.db,
      fixture.runId,
    );

    expect(projection.slots.every((slot) => slot.retirement !== "held")).toBe(
      true,
    );
  }, 60_000);
});
