import type { Db } from "@/lib/execution-host/db";
import type {
  IsolationCapability,
  IsolationIntent,
} from "../../../../runtime/execution-isolation";
import type { EffectiveIsolationPolicy } from "../../../../runtime/isolation-access-policy";

import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { isolationCapabilityDigest } from "../../../../runtime/execution-isolation";
import { isolationPolicyDigest } from "../../../../runtime/isolation-access-policy";
import {
  WORKSPACE_RUN_OPERATION,
  workspaceCommandRequestDigest,
} from "../../../../runtime/workspace-prepare";

import {
  companies,
  companyGrants,
  executionAssignments,
  executionCommands,
  executionHosts,
  executionIsolationBindings,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  runSessionIncarnations,
  runSessions,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { holdClaimedIsolationRetirement } from "@/lib/execution-host/isolation-retirement";
import { storeCreateIntent } from "@/lib/execution-host/create-intent";
import { redactPayload } from "@/lib/execution-host/redact";
import { persistSessionIsolation } from "@/lib/execution-host/session-isolation";
import {
  asAssignmentId,
  asCommandId,
  asExecutionWorkspaceId,
} from "@/lib/execution-host/types";
import { readRunIsolationProjection } from "@/lib/execution-isolation/run-projection";
import { readRunIsolationSnapshotForViewer } from "@/lib/execution-isolation/run-projection-access";
import { getRunDetail } from "@/lib/queries/run";
import { notifyRunIsolationChanged } from "@/lib/runs/peek-wake";
import { readAssignmentRunsIsolation } from "@/lib/specialist-assignments/workspace-view";
import {
  seedLocalHost,
  seedProjectRow,
  seedRun,
} from "@/test-support/execution-host-seed";
import { startIsolationDatabaseCase } from "@/test-support/isolation-case";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { insertActivePrincipal } from "@/test-support/active-principal";
import { seedCompanySpecialistPackage } from "@/test-support/remote-company";

const session = vi.hoisted(() => ({ id: "" }));
const getCompanyReceipt = vi.hoisted(() => vi.fn(async (): Promise<null> => null));

vi.mock("@/lib/execution-host/default-transport", async (original) => ({
  ...(await original<typeof import("@/lib/execution-host/default-transport")>()),
  transportForExecutionHost: () => ({ getCommandReceipt: getCompanyReceipt }),
}));

vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => session,
}));
vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => database.db,
  createDbNotificationClient: async () => {
    const { Client } = await import("pg");

    return new Client({ connectionString: database.databaseUrl });
  },
}));

function slotAlias(runId: string, internalSlotKey: string): string {
  const alias = createHash("sha256")
    .update(JSON.stringify([runId, internalSlotKey]))
    .digest("hex");

  return `slot-${alias}`;
}

let template: PostgresTestDbTemplate;
let database: StartedPostgresTestDb;

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "run_isolation_projection",
  });
}, 180_000);

beforeEach(async () => {
  const current = await startIsolationDatabaseCase(template);

  database = current.database;
});

afterAll(() => template?.stop());

it("retains legacy Run slots as unverified without exposing host session names", async () => {
  const { db } = database;
  const { id: projectId } = await seedProjectRow(db);
  const runId = await seedRun(db, { projectId, runKind: "agent" });

  await db.execute(sql`
    INSERT INTO run_sessions (id, run_id, session_name, host_session_id)
    VALUES ('legacy-session', ${runId}, 'default', '/private/host-session')
  `);

  expect(await readRunIsolationProjection(db, runId)).toEqual({
    version: 1,
    slots: [
      {
        slotKey: expect.stringMatching(/^slot-[a-f0-9]{64}$/u),
        class: "legacy",
        os: null,
        workspace: null,
        status: "unverified",
        retirement: "unknown",
        limitingLayer: null,
        action: null,
      },
    ],
  });
}, 60_000);

it("projects workspace_command bindings onto the workspace_command slot and never lets newer retired bindings mask unretired scopes", async () => {
  const db: Db = database.db;
    const { id: projectId } = await seedProjectRow(database.db);
    const storeId = randomUUID();
    const bootId = randomUUID();
    const host = await seedLocalHost(database.db, { bootId });
    const createdAt = new Date("2026-12-23T10:00:00.000Z");

    const wsPolicy: EffectiveIsolationPolicy = {
      version: 1,
      workspace: "worktree",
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
    const wsPolicyDigest = isolationPolicyDigest(wsPolicy);
    const sessionPolicy: EffectiveIsolationPolicy = {
      ...wsPolicy,
      workspace: "worktree",
    };
    const sessionPolicyDigest = isolationPolicyDigest(sessionPolicy);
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
          workspace: "worktree",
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
      .where(eq(projects.id, projectId));

    const runId = randomUUID();

    await db.insert(runs).values({
      id: runId,
      projectId,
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
              project: { id: projectId, revision: 1 },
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
            project: { id: projectId, revision: 1 },
            runner: null,
            authorityDigest,
          },
        },
      },
    });

    const wsHandle = asExecutionWorkspaceId(
      `ws_${randomUUID().replaceAll("-", "")}`,
    );

    const firstAssignment = await db.transaction((tx) =>
      mintAssignment(tx, {
        runId,
        hostId: host.id,
        reason: "launch",
      }),
    );

    await db
      .update(executionAssignments)
      .set({ executionWorkspaceId: wsHandle })
      .where(eq(executionAssignments.id, firstAssignment.id));
    const wsRowId = randomUUID();

    await db.insert(workspaces).values({
      id: wsRowId,
      runId,
      projectId,
      branch: "fixture",
      ownershipKind: "host_owned",
      executionHostId: host.id,
      executionWorkspaceId: wsHandle,
      preparationAssignmentId: firstAssignment.id,
      workspaceGeneration: 1,
      workspaceInputDigest: authorityDigest,
    });
    await db.insert(executionCommands).values({
      id: randomUUID(),
      runId,
      executionAssignmentId: firstAssignment.id,
      executionHostId: host.id,
      assignmentEpoch: firstAssignment.epoch,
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

    const priorWsCmd = asCommandId(randomUUID());
    const priorWsBinding = randomUUID();
    const priorWsIntent: IsolationIntent = {
      version: 1,
      policy: wsPolicy,
      policyDigest: wsPolicyDigest,
      authorityDigest,
      expiresAt: new Date(createdAt.getTime() + 60_000).toISOString(),
      owner: {
        kind: "workspace_command",
        commandId: priorWsCmd,
        runId,
        assignmentId: asAssignmentId(firstAssignment.id),
        assignmentEpoch: firstAssignment.epoch,
      },
      target: {
        hostKey: host.hostKey,
        storeId,
        bootId,
        capabilityDigest,
        workspace: { id: wsHandle, generation: 1 },
      },
    };
    const priorWsRequestDigest = workspaceCommandRequestDigest(
      {
        workspaceProtocol: 1,
        command: {
          id: priorWsCmd,
          kind: "workspace.run",
          issuedAt: createdAt.toISOString(),
        },
        owner: {
          kind: "assignment",
          hostKey: host.hostKey,
          runId,
          assignmentId: firstAssignment.id,
          assignmentEpoch: firstAssignment.epoch,
        },
        payload: {
          generation: 1,
          workload: "cli",
          declarationId: "fixture:cli",
          inputGeneration: 1,
          inputDigest: authorityDigest,
          isolationIntent: priorWsIntent,
        },
      },
      {
        operationId: WORKSPACE_RUN_OPERATION,
        target: { kind: "workspace", handle: wsHandle, generation: 1 },
      },
    );

    await db.transaction(async (tx) => {
      await tx.insert(executionCommands).values({
        id: priorWsCmd,
        runId,
        executionAssignmentId: firstAssignment.id,
        executionHostId: host.id,
        assignmentEpoch: firstAssignment.epoch,
        kind: "workspace.run",
        targetSessionId: wsHandle,
        state: "failed",
        attempts: 1,
        maxAttempts: 3,
        createdAt,
        completedAt: createdAt,
        payload: {
          generation: 1,
          workload: "cli",
          declarationId: "fixture:cli",
          inputGeneration: 1,
          inputDigest: authorityDigest,
          isolationIntent: priorWsIntent,
        },
      });
      await tx.insert(executionIsolationBindings).values({
        id: priorWsBinding,
        ownerKind: "workspace_command",
        commandId: priorWsCmd,
        runId,
        assignmentId: firstAssignment.id,
        assignmentEpoch: firstAssignment.epoch,
        executionHostId: host.id,
        hostKey: host.hostKey,
        hostStoreId: storeId,
        hostBootId: bootId,
        capabilityDigest,
        workspaceHandle: wsHandle,
        workspaceGeneration: 1,
        policyDigest: wsPolicyDigest,
        authorityDigest,
        requestDigest: priorWsRequestDigest,
        isolationIntent: priorWsIntent as never,
        state: "pending",
        retryDeadlineAt: new Date(createdAt.getTime() + 60_000),
      });
      await tx
        .update(executionIsolationBindings)
        .set({
          executionId: randomUUID(),
          driver: "darwin_seatbelt",
          appliedDigest: "e".repeat(64),
          appliedAt: new Date(createdAt.getTime() + 5_000),
          state: "applied",
        })
        .where(eq(executionIsolationBindings.id, priorWsBinding));
      await tx
        .update(executionIsolationBindings)
        .set({
          state: "held",
          holdReason: "receipt_unavailable",
        })
        .where(eq(executionIsolationBindings.id, priorWsBinding));
    });

    const initialProjection = await readRunIsolationProjection(db, runId);

    expect(initialProjection.slots).toContainEqual({
      slotKey: slotAlias(runId, "workspace_command"),
      class: "isolated",
      os: "darwin",
      workspace: "worktree",
      status: "verified",
      retirement: "held",
      limitingLayer: null,
      action: "retry_verification",
    });

    // Add a newer retired workspace_command binding on firstAssignment — it must NOT mask the older held workspace_command binding.
    const sameAssignRetiredWsCmd = asCommandId(randomUUID());
    const sameAssignWsAt = new Date(createdAt.getTime() + 30_000);
    const sameAssignWsIntent: IsolationIntent = {
      ...priorWsIntent,
      expiresAt: new Date(sameAssignWsAt.getTime() + 60_000).toISOString(),
      owner: {
        kind: "workspace_command",
        commandId: sameAssignRetiredWsCmd,
        runId,
        assignmentId: firstAssignment.id,
        assignmentEpoch: firstAssignment.epoch,
      },
    };
    const sameAssignWsDigest = workspaceCommandRequestDigest(
      {
        workspaceProtocol: 1,
        command: {
          id: sameAssignRetiredWsCmd,
          kind: "workspace.run",
          issuedAt: sameAssignWsAt.toISOString(),
        },
        owner: {
          kind: "assignment",
          hostKey: host.hostKey,
          runId,
          assignmentId: firstAssignment.id,
          assignmentEpoch: firstAssignment.epoch,
        },
        payload: {
          generation: 1,
          workload: "cli",
          declarationId: "fixture:cli",
          inputGeneration: 1,
          inputDigest: authorityDigest,
          isolationIntent: sameAssignWsIntent,
        },
      },
      {
        operationId: WORKSPACE_RUN_OPERATION,
        target: { kind: "workspace", handle: wsHandle, generation: 1 },
      },
    );

    await db.transaction(async (tx) => {
      await tx.insert(executionCommands).values({
        id: sameAssignRetiredWsCmd,
        runId,
        executionAssignmentId: firstAssignment.id,
        executionHostId: host.id,
        assignmentEpoch: firstAssignment.epoch,
        kind: "workspace.run",
        targetSessionId: wsHandle,
        state: "failed",
        attempts: 1,
        maxAttempts: 3,
        createdAt: sameAssignWsAt,
        completedAt: sameAssignWsAt,
        payload: {
          generation: 1,
          workload: "cli",
          declarationId: "fixture:cli",
          inputGeneration: 1,
          inputDigest: authorityDigest,
          isolationIntent: sameAssignWsIntent,
        },
      });
      const bindingId = randomUUID();

      await tx.insert(executionIsolationBindings).values({
        id: bindingId,
        ownerKind: "workspace_command",
        commandId: sameAssignRetiredWsCmd,
        runId,
        assignmentId: firstAssignment.id,
        assignmentEpoch: firstAssignment.epoch,
        executionHostId: host.id,
        hostKey: host.hostKey,
        hostStoreId: storeId,
        hostBootId: bootId,
        capabilityDigest,
        workspaceHandle: wsHandle,
        workspaceGeneration: 1,
        policyDigest: wsPolicyDigest,
        authorityDigest,
        requestDigest: sameAssignWsDigest,
        isolationIntent: sameAssignWsIntent as never,
        state: "pending",
        retryDeadlineAt: new Date(sameAssignWsAt.getTime() + 60_000),
      });
      await tx
        .update(executionIsolationBindings)
        .set({
          state: "retired",
          retirementKind: "no_start",
          retirementDigest: "e".repeat(64),
          physicalRetiredAt: sameAssignWsAt,
        })
        .where(eq(executionIsolationBindings.id, bindingId));
    });

    const sameAssignProjection = await readRunIsolationProjection(db, runId);

    expect(sameAssignProjection.slots).toContainEqual({
      slotKey: slotAlias(runId, "workspace_command"),
      class: "isolated",
      os: "darwin",
      workspace: "worktree",
      status: "verified",
      retirement: "held",
      limitingLayer: null,
      action: "retry_verification",
    });

    // Supersede with a newer assignment and verify prior-assignment held workspace_command + same-assignment held default session both surface cleanly.
    const secondAssignment = await db.transaction((tx) =>
      mintAssignment(tx, {
        runId,
        hostId: host.id,
        reason: "launch",
      }),
    );
    const secondAssignmentId = asAssignmentId(secondAssignment.id);

    await db
      .update(executionAssignments)
      .set({ executionWorkspaceId: wsHandle })
      .where(eq(executionAssignments.id, secondAssignmentId));

    const createSessionBinding = async (
      generation: number,
      cmdCreatedAt: Date,
      targetState: "held" | "retired",
    ) => {
      const cmdId = asCommandId(randomUUID());
      const intent: IsolationIntent = {
        version: 1,
        policy: sessionPolicy,
        policyDigest: sessionPolicyDigest,
        authorityDigest,
        expiresAt: new Date(cmdCreatedAt.getTime() + 60_000).toISOString(),
        owner: {
          kind: "acp_session",
          commandId: cmdId,
          runId,
          assignmentId: secondAssignmentId,
          assignmentEpoch: secondAssignment.epoch,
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
      const envelope = {
        command: {
          id: cmdId,
          kind: "session.create" as const,
          issuedAt: cmdCreatedAt.toISOString(),
        },
        fence: {
          hostKey: host.hostKey,
          runId,
          assignmentId: secondAssignmentId,
          assignmentEpoch: secondAssignment.epoch,
        },
        payload: {
          stepId: "implement",
          sessionName: "default",
          executionWorkspaceId: wsHandle,
          executor: { agent: "codex" as const, model: "fixture" },
          isolationIntent: intent,
        },
      };
      const createIntent = storeCreateIntent({
        envelope,
        generation: 0,
        supersedesCommandId: null,
        sessionFallback: false,
        owner: { variant: "agent", turnId: `turn-${generation}`, promptOrdinal: 0 },
      });

      await db.transaction(async (tx) => {
        const [command] = await tx
          .insert(executionCommands)
          .values({
            id: cmdId,
            runId,
            executionAssignmentId: secondAssignmentId,
            executionHostId: host.id,
            assignmentEpoch: secondAssignment.epoch,
            kind: "session.create",
            targetSessionId: `sess-${generation}`,
            state: "failed",
            attempts: 1,
            maxAttempts: 3,
            createdAt: cmdCreatedAt,
            completedAt: cmdCreatedAt,
            payload: redactPayload("session.create", envelope.payload),
            createIntent,
          })
          .returning();

        const bindingId = await persistSessionIsolation(
          tx,
          command,
        );

        if (!bindingId) throw new Error("Expected protected create binding");
        if (targetState === "held") {
          await tx
            .update(executionIsolationBindings)
            .set({
              state: "held",
              holdReason: "receipt_unavailable",
            })
            .where(eq(executionIsolationBindings.id, bindingId));
        } else {
          await tx
            .update(executionIsolationBindings)
            .set({
              state: "retired",
              retirementKind: "no_start",
              retirementDigest: "d".repeat(64),
              physicalRetiredAt: cmdCreatedAt,
            })
            .where(eq(executionIsolationBindings.id, bindingId));
        }
      });
    };

    await createSessionBinding(
      0,
      new Date(createdAt.getTime() + 120_000),
      "held",
    );
    await createSessionBinding(
      1,
      new Date(createdAt.getTime() + 180_000),
      "retired",
    );

    const maskedProjection = await readRunIsolationProjection(db, runId);

    // Same-assignment older held `default` binding must not be masked by newer retired `default` binding.
    expect(maskedProjection.slots).toContainEqual({
      slotKey: slotAlias(runId, "default"),
      class: "isolated",
      os: null,
      workspace: "worktree",
      status: "unavailable",
      retirement: "held",
      limitingLayer: "host",
      action: "retry_verification",
    });

    // Prior-assignment held `workspace_command` binding still surfaces cleanly as unavailable across reassignment.
    expect(maskedProjection.slots).toContainEqual({
      slotKey: slotAlias(runId, "workspace_command"),
      class: "isolated",
      os: null,
      workspace: "worktree",
      status: "unavailable",
      retirement: "held",
      limitingLayer: "host",
      action: "retry_verification",
    });
}, 120_000);

async function verifyCompanyRetryContention(runId: string, userId: string): Promise<void> {
  const { POST } = await import("@/app/api/runs/[runId]/isolation/retry-verification/route");
  const origin = "http://localhost:3999";

  session.id = userId;
  vi.stubEnv("AUTH_URL", origin);
  const retry = () => POST(
    new Request(`${origin}/api/runs/${runId}/isolation/retry-verification`, {
      method: "POST",
      headers: { origin },
    }),
    { params: Promise.resolve({ runId }) },
  );

  expect((await retry()).status).toBe(202);
  expect(getCompanyReceipt).toHaveBeenCalledOnce();
  const holder = await database.pool.connect();
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const lockRun = async (): Promise<void> => {
    await holder.query("BEGIN");
    const locked = await holder.query("SELECT id FROM runs WHERE id=$1 FOR UPDATE NOWAIT", [runId]);

    expect(locked.rowCount).toBe(1);
    // A regression must unblock the request before the test releases the pool.
    watchdog = setTimeout(() => void holder.query("ROLLBACK"), 5_000);
  };

  try {
    for (const phase of ["before lookup", "during lookup"]) {
      getCompanyReceipt.mockClear();
      if (phase === "before lookup") await lockRun();
      else getCompanyReceipt.mockImplementationOnce(async () => {
        await lockRun();

        return null;
      });

      try {
        const response = await retry();

        expect(response.status, phase).toBe(503);
        expect(await response.json()).toEqual({
          code: "EXECUTOR_UNAVAILABLE",
          reason: "isolation_verification_busy",
          message: "Run content could not be loaded",
        });
        expect(getCompanyReceipt).toHaveBeenCalledTimes(phase === "before lookup" ? 0 : 1);
      } finally {
        clearTimeout(watchdog);
        await holder.query("ROLLBACK");
      }
    }
  } finally {
    holder.release();
  }

  getCompanyReceipt.mockImplementationOnce(async () => {
    const revoked = await database.db.update(companyGrants)
      .set({ revokedAt: new Date() })
      .where(and(eq(companyGrants.principalId, userId), eq(companyGrants.action, "assignments:recover")))
      .returning({ id: companyGrants.id });

    expect(revoked).toHaveLength(1);

    return null;
  });
  const denied = await retry();

  expect(denied.status).toBe(403);
  expect(await denied.json()).not.toHaveProperty("isolation");
  const fresh = await readRunIsolationSnapshotForViewer(database.db, userId, runId);

  expect(fresh.canRetryVerification).toBe(false);
  expect(fresh.isolation.slots[0]?.retirement).toBe("held");
}

it("R2-17 authorizes and projects real projectless company specialist and company Flow Runs through the specialist assignment UI loader", async () => {
  const db: Db = database.db;
  const existingCompanies = await db.select().from(companies).limit(1);
  const company =
    existingCompanies[0] ??
    (await db.insert(companies).values({}).returning())[0]!;

  const adminUser = await insertActivePrincipal(db, { role: "admin" });
  const operatorUser = await insertActivePrincipal(db, { role: "member" });
  const viewerUser = await insertActivePrincipal(db, { role: "member" });
  const outsiderUser = await insertActivePrincipal(db, { role: "member" });

  for (const action of [
    "assignments:read",
    "assignments:recover",
    "knowledge:read",
  ] as const) {
    await db.insert(companyGrants).values({
      companyId: company.id,
      principalType: "user",
      principalId: operatorUser.id,
      action,
      createdBy: adminUser.id,
    });
  }
  for (const action of ["assignments:read", "knowledge:read"] as const) {
    await db.insert(companyGrants).values({
      companyId: company.id,
      principalType: "user",
      principalId: viewerUser.id,
      action,
      createdBy: adminUser.id,
    });
  }

  const storeId = randomUUID();
  const bootId = randomUUID();
  const { id: hostId } = await seedLocalHost(database.db, { bootId });
  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId));
  const runnerId = `codex-r217-${randomUUID().slice(0, 6)}`;

  const [initialRunner] = await db
    .insert(platformAcpRunners)
    .values({
      id: runnerId,
      adapter: "codex",
      capabilityAgent: "codex",
      model: "gpt-5.4",
      provider: { kind: "openai" },
      env: {},
      permissionPolicy: "default",
      enabled: true,
      readinessStatus: "Ready",
    })
    .returning();

  await db
    .insert(platformRuntimeSettings)
    .values({ id: "singleton", defaultRunnerId: runnerId })
    .onConflictDoNothing();
  await db
    .update(platformRuntimeSettings)
    .set({
      defaultRunnerId: runnerId,
      isolationAdmissionState: "active",
    })
    .where(eq(platformRuntimeSettings.id, "singleton"));

  const capability: IsolationCapability = {
    version: 1,
    hostKey: host!.hostKey,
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
        projectRunMcp: true,
      },
    ],
  };

  const observedAt = new Date().toISOString();
  const buildHostCapabilities = (
    runnerRow: typeof platformAcpRunners.$inferSelect,
  ) => ({
    protocolVersion: 1,
    supervisorVersion: "test",
    adapters: [],
    directProjectRunners: {
      checkedAt: observedAt,
      revisions: { [runnerRow.id]: projectRunnerRevision(runnerRow) },
    },
    capabilityEvidence: {
      evidenceVersion: 1,
      sourceMode: "direct" as const,
      storeId,
      bootId,
      observedAt,
    },
    dataPlane: {
      version: "execution-host-data-plane.v1" as const,
      eventStream: true,
      asyncPrompt: true,
      runtimeObjects: true,
    },
    workspaceProtocol: [1],
    operationalWorkspace: {
      version: 1 as const,
      diagnosticArchive: true,
      worktreeBranch: false,
      companyWorkspace: true,
    },
    isolation: capability,
  });

  const [updatedHost] = await db
    .update(executionHosts)
    .set({
      lastBootId: bootId,
      capabilities: buildHostCapabilities(initialRunner!),
    })
    .where(eq(executionHosts.id, host!.id))
    .returning();

  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host!.hostKey);
  vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:4311");
  vi.stubEnv("MAISTER_API_BASE_URL", "https://maister.invalid");

  const pkg = await seedCompanySpecialistPackage({
    db,
    companyId: company.id,
    actorId: adminUser.id,
    runnerId,
    includeFlow: true,
  });

  try {
    // 1. Reserve a real projectless company Flow Run (optional isolation -> legacy/unverified).
    const flowAssignment = await pkg.createFlowAssignment!();
    const flowReserved = await flowAssignment.reserveOnHost(updatedHost!);

    // Confirm projectless company Runs are excluded by getRunDetail (runs/[runId]),
    // proving why specialist-assignments/[assignmentId] must own their isolation UI.
    expect(await getRunDetail(flowReserved.runId)).toBeNull();

    const { isolation: flowProjectionForViewer } = await readRunIsolationSnapshotForViewer(
      db,
      viewerUser.id,
      flowReserved.runId,
    );

    expect(flowProjectionForViewer.slots).toHaveLength(1);
    expect(flowProjectionForViewer.slots[0]).toMatchObject({
      class: "legacy",
      status: "unverified",
      os: null,
      workspace: null,
      retirement: "unknown",
      limitingLayer: null,
      action: null,
    });

    // 2. Enable required workspace="none" isolation on platform + runner, reserve a real projectless
    //    company specialist Run via production admission, and attach verified Darwin evidence.
    await db
      .update(platformRuntimeSettings)
      .set({
        isolationRevision: 1n,
        isolationPolicy: {
          required: true,
          workspace: "none",
          network: "none",
          mcpIds: ["maister"],
        },
      })
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const [isolatedRunner] = await db
      .update(platformAcpRunners)
      .set({
        isolationRevision: 1n,
        isolationPolicy: {
          required: true,
          workspace: "none",
          network: "none",
          mcpIds: ["maister"],
        },
      })
      .where(eq(platformAcpRunners.id, runnerId))
      .returning();
    const [isolatedHost] = await db
      .update(executionHosts)
      .set({ capabilities: buildHostCapabilities(isolatedRunner!) })
      .where(eq(executionHosts.id, host!.id))
      .returning();

    const specialistAssignment = await pkg.createAssignment();
    const specReserved = await specialistAssignment.reserveOnHost(
      isolatedHost!,
    );

    expect(await getRunDetail(specReserved.runId)).toBeNull();

    const [specRunRow] = await db
      .select({
        isolationCaptureVersion: runs.isolationCaptureVersion,
        isolationDecisions: runs.isolationDecisions,
      })
      .from(runs)
      .where(eq(runs.id, specReserved.runId));
    const capturedDecision = specRunRow?.isolationDecisions?.slots.find(
      (slot) => slot.slot === "default",
    );

    expect(specRunRow?.isolationCaptureVersion).toBe(1);
    expect(capturedDecision?.required).toBe(true);
    expect(capturedDecision?.policy.workspace).toBe("none");

    const [execAssignment] = await db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.id, specReserved.placementId));
    const [reservedWorkspace] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, specReserved.runId));
    const [reservedResource] = await db
      .select()
      .from(operationalWorkspaceResources)
      .where(eq(operationalWorkspaceResources.runId, specReserved.runId));

    expect(execAssignment).toBeDefined();
    expect(reservedWorkspace).toBeDefined();
    expect(reservedResource).toBeDefined();

    const wsHandle = asExecutionWorkspaceId(
      `ws_${randomUUID().replaceAll("-", "")}`,
    );
    const wsGeneration = 1;
    const now = new Date();
    const baseline = {
      version: 3 as const,
      generation: wsGeneration,
      resourceKind: "plain_directory" as const,
      observationId: randomUUID(),
      baselineDigest: "b".repeat(64),
      sourceDigest: "c".repeat(64),
      sourceEntryCount: 0,
      materializationDigest: null,
      contextVectorDigest: null,
      owner: {
        kind: "execution_host" as const,
        scopeKind: "company" as const,
        scopeId: company.id,
        executionHostId: isolatedHost!.id,
        hostStoreId: storeId,
        workspaceId: reservedWorkspace!.id,
        workspaceHandle: wsHandle,
        workspaceGeneration: wsGeneration,
        resourceId: reservedResource!.id,
      },
      head: null,
      branch: null,
      gitIdentity: null,
      indexDigest: null,
      indexContentDigest: null,
      historyDigest: null,
      gitConfigDigest: null,
      worktreeConfigDigest: null,
      refs: {},
      capturedAt: observedAt,
    };

    await db.transaction(async (tx) => {
      await tx
        .update(executionAssignments)
        .set({ executionWorkspaceId: wsHandle })
        .where(eq(executionAssignments.id, execAssignment!.id));
      await tx
        .update(workspaces)
        .set({
          executionWorkspaceId: wsHandle,
          workspaceMaterializationGeneration: wsGeneration,
        })
        .where(eq(workspaces.id, reservedWorkspace!.id));
      await tx
        .update(operationalWorkspaceResources)
        .set({ executionWorkspaceId: wsHandle })
        .where(eq(operationalWorkspaceResources.id, reservedResource!.id));
      const obsCommandId = randomUUID();

      await tx.insert(executionCommands).values({
        id: obsCommandId,
        executionAssignmentId: execAssignment!.id,
        runId: specReserved.runId,
        assignmentEpoch: execAssignment!.epoch,
        executionHostId: isolatedHost!.id,
        kind: "workspace.integrity.advance",
        targetSessionId: wsHandle,
        payload: {
          stage: "advance",
          workspaceGeneration: wsGeneration,
          attempt: 1,
          limits: { digest: "e".repeat(64) },
          expectedBaselineGeneration: 0,
          expectedBaselineDigest: "a".repeat(64),
          materializationDigest: "b".repeat(64),
        },
        state: "succeeded",
        attempts: 1,
        maxAttempts: 1,
        completedAt: now,
      });
      await tx.insert(operationalIntegrityObservations).values({
        id: baseline.observationId,
        runId: specReserved.runId,
        resourceId: reservedResource!.id,
        commandId: obsCommandId,
        assignmentId: execAssignment!.id,
        assignmentEpoch: execAssignment!.epoch,
        executionHostId: isolatedHost!.id,
        hostStoreId: storeId,
        bootId,
        stage: "advance",
        verifyPhase: null,
        attempt: 1,
        priorGeneration: 0,
        generation: wsGeneration,
        baselineDigest: baseline.baselineDigest,
        materializationDigest: null,
        contextVectorDigest: null,
        limitsSnapshot: {},
        limitsDigest: "e".repeat(64),
        verdict: "clean",
        integrityLimit: null,
        counters: {},
        receiptDigest: "f".repeat(64),
        outboxSequence: 1n,
        observedAt: now,
      });
      await tx
        .update(runs)
        .set({
          status: "Running",
          operationalIntegrityBaseline: baseline as never,
        })
        .where(eq(runs.id, specReserved.runId));
    });

    const cmdId = asCommandId(randomUUID());
    const hostSessionId = randomUUID();
    const intent: IsolationIntent = {
      version: 1,
      owner: {
        kind: "acp_session",
        runId: specReserved.runId,
        commandId: cmdId,
        assignmentId: execAssignment!.id,
        assignmentEpoch: execAssignment!.epoch,
        slot: "default",
      },
      target: {
        hostKey: isolatedHost!.hostKey,
        storeId,
        bootId,
        capabilityDigest: isolationCapabilityDigest(capability),
        workspace: { id: wsHandle, generation: wsGeneration },
      },
      policy: capturedDecision!.policy,
      policyDigest: capturedDecision!.policyDigest,
      authorityDigest: capturedDecision!.sourceRevisions.authorityDigest,
      expiresAt: new Date(now.getTime() + 600_000).toISOString(),
    };
    const envelope = {
      command: {
        id: cmdId,
        kind: "session.create" as const,
        issuedAt: now.toISOString(),
      },
      fence: {
        hostKey: isolatedHost!.hostKey,
        runId: specReserved.runId,
        assignmentId: asAssignmentId(execAssignment!.id),
        assignmentEpoch: execAssignment!.epoch,
      },
      payload: {
        stepId: "agent",
        sessionName: "default",
        executionWorkspaceId: wsHandle,
        executor: { agent: "codex" as const, model: "gpt-5.4" },
        isolationIntent: intent,
      },
    };
    const createIntent = storeCreateIntent({
      envelope,
      generation: 0,
      supersedesCommandId: null,
      sessionFallback: false,
      owner: { variant: "agent", turnId: `turn-${randomUUID()}`, promptOrdinal: 0 },
    });

    let bindingId = "";

    await db.transaction(async (tx) => {
      const [command] = await tx
        .insert(executionCommands)
        .values({
          id: cmdId,
          runId: specReserved.runId,
          executionAssignmentId: execAssignment!.id,
          executionHostId: isolatedHost!.id,
          assignmentEpoch: execAssignment!.epoch,
          kind: "session.create",
          targetSessionId: hostSessionId,
          state: "succeeded",
          attempts: 1,
          maxAttempts: 3,
          createdAt: now,
          completedAt: now,
          payload: redactPayload("session.create", envelope.payload),
          createIntent,
        })
        .returning();

      const persisted = await persistSessionIsolation(
        tx,
        command!,
      );

      if (!persisted) throw new Error("Expected company isolation binding");
      bindingId = persisted;

      const [runSession] = await tx
        .update(runSessions)
        .set({ hostSessionId })
        .where(
          and(
            eq(runSessions.runId, specReserved.runId),
            eq(runSessions.sessionName, "default"),
          ),
        )
        .returning();
      const [incarnation] = await tx
        .insert(runSessionIncarnations)
        .values({
          id: randomUUID(),
          origin: "native",
          runId: specReserved.runId,
          runSessionId: runSession!.id,
          executionAssignmentId: execAssignment!.id,
          assignmentEpoch: execAssignment!.epoch,
          executionHostId: isolatedHost!.id,
          hostSessionId,
          hostBootId: bootId,
          state: "active",
        })
        .returning();

      await tx
        .update(executionIsolationBindings)
        .set({
          state: "applied",
          executionId: randomUUID(),
          incarnationId: incarnation!.id,
          driver: "darwin_seatbelt",
          appliedDigest: "f".repeat(64),
          appliedAt: now,
        })
        .where(eq(executionIsolationBindings.id, bindingId));
    });

    // Verified isolated projection for company specialist Run (workspace: "none").
    const { isolation: verifiedSpec } = await readRunIsolationSnapshotForViewer(
      db,
      operatorUser.id,
      specReserved.runId,
    );

    expect(verifiedSpec).toEqual({
      version: 1,
      slots: [
        {
          slotKey: slotAlias(specReserved.runId, "default"),
          class: "isolated",
          os: "darwin",
          workspace: "none",
          status: "verified",
          retirement: "active",
          limitingLayer: null,
          action: null,
        },
      ],
    });

    const { GET: subscribe } =
      await import("@/app/api/runs/[runId]/peek/stream/route");
    const openAssignment = (assignmentId: string) =>
      subscribe(
        new Request(
          `http://localhost/api/runs/${specReserved.runId}/peek/stream?isolation=1&isolationAssignment=${assignmentId}`,
        ),
        { params: Promise.resolve({ runId: specReserved.runId }) },
      );

    session.id = viewerUser.id;
    expect((await openAssignment(flowAssignment.assignmentId)).status).toBe(
      404,
    );
    const stream = await openAssignment(specialistAssignment.assignmentId);

    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();

    onTestFinished(async () => {
      await reader.cancel();
    });
    const frame = async (): Promise<unknown> => {
      const { done, value } = await reader.read();

      if (done) throw new Error("Assignment stream ended before expected wake");

      return JSON.parse(new TextDecoder().decode(value).replace(/^data: /, ""));
    };

    expect(await frame()).toMatchObject({
      type: "peek.ready",
      anchorRunId: specReserved.runId,
    });
    const claimToken = randomUUID();

    await db
      .update(executionIsolationBindings)
      .set({
        claimToken,
        claimExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(executionIsolationBindings.id, bindingId));
    await notifyRunIsolationChanged(db, flowReserved.runId);
    await holdClaimedIsolationRetirement(db, {
      bindingId,
      claimToken,
      holdReason: "receipt_unavailable",
      now: new Date(),
    });
    expect(await frame()).toEqual({
      type: "inspector.changed",
      kind: "isolation",
      runId: specReserved.runId,
    });

    const ownerStub = { owner: { kind: "company" as const, companyId: company.id } };
    const runIds = [specReserved.runId, flowReserved.runId];

    const operatorViews = await readAssignmentRunsIsolation(
      db,
      operatorUser.id,
      ownerStub,
      runIds,
      false,
    );

    expect(operatorViews[specReserved.runId]).toEqual({
      canRetryVerification: true,
      projection: {
        version: 1,
        slots: [
          {
            slotKey: slotAlias(specReserved.runId, "default"),
            class: "isolated",
            os: "darwin",
            workspace: "none",
            status: "verified",
            retirement: "held",
            limitingLayer: null,
            action: "retry_verification",
          },
        ],
      },
    });
    expect(operatorViews[flowReserved.runId]?.canRetryVerification).toBe(true);
    expect(operatorViews[flowReserved.runId]?.projection.slots[0]?.class).toBe(
      "legacy",
    );

    const viewerViews = await readAssignmentRunsIsolation(
      db,
      viewerUser.id,
      ownerStub,
      runIds,
      false,
    );

    expect(viewerViews[specReserved.runId]?.canRetryVerification).toBe(false);
    expect(viewerViews[specReserved.runId]?.projection).toEqual(
      operatorViews[specReserved.runId]?.projection,
    );
    expect(viewerViews[flowReserved.runId]?.canRetryVerification).toBe(false);

    const { GET: snapshot } = await import("@/app/api/runs/[runId]/isolation/route");
    const heldRun = specReserved.runId;

    for (const [userId, canRetryVerification] of [
      [operatorUser.id, true],
      [viewerUser.id, false],
    ] as const) {
      session.id = userId;
      const response = await snapshot(
        new Request(`http://localhost/api/runs/${heldRun}/isolation`),
        { params: Promise.resolve({ runId: heldRun }) },
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        isolation: viewerViews[heldRun]?.projection,
        canRetryVerification,
      });
    }

    await verifyCompanyRetryContention(specReserved.runId, operatorUser.id);
    session.id = viewerUser.id;

    // Unauthorized non-member receives zero disclosure.
    await expect(
      readRunIsolationSnapshotForViewer(
        db,
        outsiderUser.id,
        specReserved.runId,
      ),
    ).rejects.toMatchObject({ details: { reason: "run_unavailable" } });
    expect(
      await readAssignmentRunsIsolation(
        db,
        outsiderUser.id,
        ownerStub,
        runIds,
        false,
      ),
    ).toEqual({});

    // R4-11: when specialist_input_revisions.source_restrictions retains a restricted
    // project source while runs.knowledge_access carries only an assignment_input
    // restriction, a viewer with assignments:read on the company but WITHOUT access
    // to that retained project MUST receive zero disclosure from the batched reader.
    const secretProject = await seedProjectRow(database.db);
    const restrictedDigest = "f".repeat(64);
    const { rows: revRows } = await db.execute<{
      assignment_id: string;
      revision: number;
    }>(sql`
      SELECT sir.assignment_id, max(sir.revision)::int AS revision
      FROM specialist_input_revisions sir
      JOIN specialist_run_links srl ON srl.assignment_id = sir.assignment_id
      WHERE srl.run_id = ${specReserved.runId}
      GROUP BY sir.assignment_id
    `);
    const revInfo = revRows[0]!;
    const nextRevision = revInfo.revision + 1;

    await db.execute(sql`
      INSERT INTO specialist_input_revisions (
        assignment_id, revision, schema_version, objective_input, standing_definition,
        scheduled_request, authority_snapshot, source_restrictions, actor, digest
      )
      SELECT
        assignment_id, ${nextRevision}, schema_version, objective_input, standing_definition,
        scheduled_request, authority_snapshot,
        ${JSON.stringify([{ kind: "project", projectId: secretProject.id }])}::jsonb,
        actor, ${restrictedDigest}
      FROM specialist_input_revisions
      WHERE assignment_id = ${revInfo.assignment_id} AND revision = ${revInfo.revision}
    `);
    await db
      .update(runs)
      .set({
        knowledgeAccess: {
          schemaVersion: 1,
          state: "complete",
          generation: 1,
          restrictions: [
            {
              kind: "assignment_input",
              assignmentId: revInfo.assignment_id,
              inputRevision: nextRevision,
              inputSha256: restrictedDigest,
            },
          ],
        } as never,
      })
      .where(eq(runs.id, specReserved.runId));

    await expect(
      readRunIsolationSnapshotForViewer(
        db,
        viewerUser.id,
        specReserved.runId,
      ),
    ).rejects.toMatchObject({ details: { reason: "run_unavailable" } });
    const revokedViewerViews = await readAssignmentRunsIsolation(
      db,
      viewerUser.id,
      ownerStub,
      [specReserved.runId],
      false,
    );

    expect(revokedViewerViews[specReserved.runId]).toBeUndefined();
    await notifyRunIsolationChanged(db, specReserved.runId);
    expect(await frame()).toEqual({ type: "peek.resync", reason: "transport" });
    expect((await reader.read()).done).toBe(true);
  } finally {
    await rm(pkg.tmpDir, { recursive: true, force: true });
  }
}, 120_000);
