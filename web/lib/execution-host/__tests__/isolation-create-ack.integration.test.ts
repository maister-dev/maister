import type { Db } from "@/lib/execution-host/db";
import {
  registerWorkspaceRetirementReceiptReader,
  type CommandReceipt,
  type CommandRetirementAck,
  type ExecutionHostTransport,
} from "@/lib/execution-host/contracts";
import type { CommandReceiptV2 } from "../../../../runtime/command-evidence";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { commandRequestDigest } from "../../../../supervisor/src/command-receipts";
import {
  isolationCapabilityDigest,
  type IsolationApplied,
  type IsolationCapability,
  type IsolationIntent,
  type IsolationRetirement,
} from "../../../../runtime/execution-isolation";
import {
  isolationPolicyDigest,
  type EffectiveIsolationPolicy,
} from "../../../../runtime/isolation-access-policy";
import {
  WORKSPACE_RUN_OPERATION,
  workspaceCommandRequestDigest,
  workspaceEvidenceDigest,
} from "../../../../runtime/workspace-prepare";

import {
  executionCommands,
  executionAssignments,
  executionEvents,
  executionHosts,
  executionIsolationBindings,
  operationalCleanupProgress,
  platformRuntimeSettings,
  projects,
  runs,
  runSessionIncarnations,
  runSessions,
  runTranscriptStates,
  scratchRuns,
  workspaces,
} from "@/lib/db/schema";
import { readRunIsolationProjection } from "@/lib/execution-isolation/run-projection";
import { RUN_ISOLATION_CHANGED } from "@/lib/execution-isolation/run-projection-contract";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { markFailed } from "@/lib/execution-host/commands";
import { applyCreateAck } from "@/lib/execution-host/create-ack";
import { normalizeCommandReceiptV2 } from "@/lib/execution-host/command-receipt";
import {
  readCreateIntent,
  storeCreateIntent,
} from "@/lib/execution-host/create-intent";
import { deliverCommand } from "@/lib/execution-host/deliverer";
import { ingestRuntimeEvent } from "@/lib/execution-host/events/ingest";
import { projectCanonicalSessionLifecycle } from "@/lib/execution-host/events/lifecycle-projector";
import { projectCanonicalPromptCommands } from "@/lib/execution-host/events/prompt-projector";
import { CANONICAL_PROJECTION_CONSUMERS } from "@/lib/execution-host/events/projection-consumers";
import { projectExecutionEvents } from "@/lib/execution-host/events/projector";
import { canonicalTranscriptProjector } from "@/lib/execution-host/events/transcript-projector";
import { redactPayload } from "@/lib/execution-host/redact";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { claimTerminalIsolationRetirements } from "@/lib/execution-host/isolation-retirement-claims";
import { foldSessionIsolationRetirement } from "@/lib/execution-host/isolation-retirement";
import { retireEligibleCommands } from "@/lib/execution-host/retirement";
import {
  primeResolverForTests,
  resetResolverForTests,
} from "@/lib/execution-host/resolver";
import { persistSessionIsolation } from "@/lib/execution-host/session-isolation";
import {
  asAssignmentId,
  asCommandId,
  asExecutionWorkspaceId,
} from "@/lib/execution-host/types";
import { admitScratchPrompt } from "@/lib/scratch-runs/prompt-owner";
import {
  seedLocalHost,
  seedProjectRow,
} from "@/test-support/execution-host-seed";
import { createFakeExecutionHost } from "@/test-support/fake-execution-host";
import { insertActivePrincipal } from "@/test-support/active-principal";
import { startIsolationDatabaseCase } from "@/test-support/isolation-case";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let template: PostgresTestDbTemplate;
let database: StartedPostgresTestDb;
let db: Db;
let hostId: string;
const streamId = randomUUID();
const storeId = randomUUID();

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "isolation_create_ack",
  });
}, 180_000);

afterAll(() => template?.stop());

beforeEach(async () => {
  const current = await startIsolationDatabaseCase(template);

  database = current.database;
  db = database.db;
  hostId = (await seedLocalHost(database.db)).id;
});

async function incarnation(hostSessionId: string) {
  const [row] = await db
    .select()
    .from(runSessionIncarnations)
    .where(eq(runSessionIncarnations.hostSessionId, hostSessionId));

  return row;
}

it("IT-EDGE-ISO-15 refuses an unexpected native proof before binding a legacy create", async () => {
  const runId = randomUUID();
  const sessionId = randomUUID();

  await db.insert(runs).values({
    id: runId,
    runKind: "flow",
    flowVersion: "fixture",
    flowRevision: "fixture",
    status: "Running",
  });
  const assignment = await db.transaction((tx) =>
    mintAssignment(tx as unknown as Db, { runId, hostId, reason: "launch" }),
  );
  const result = {
    sessionId,
    acpSessionId: "unexpected-native-handle",
    steeringSupported: null,
    isolationApplied: { version: 1 },
  };

  await expect(
    db.transaction((tx) =>
      applyCreateAck(tx as unknown as Db, {
        runId,
        sessionName: "default",
        assignmentId: assignment.id,
        nodeAttemptId: null,
        result,
      }),
    ),
  ).rejects.toMatchObject({
    details: { invariant: "isolation_ack_unexpected" },
  });
  expect(await incarnation(sessionId)).toBeUndefined();
});

async function seedProtectedCreate(
  originalStoreId = storeId,
  createdAt = new Date(),
  options?: { workspacePolicy?: EffectiveIsolationPolicy },
) {
  const runId = randomUUID();
  const commandId = asCommandId(randomUUID());
  const workspaceId = randomUUID();
  const handle = asExecutionWorkspaceId(
    `ws_${workspaceId.replaceAll("-", "")}`,
  );
  const project = await seedProjectRow(database.db);
  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId));
  const bootId = host.lastBootId!;
  const expiresAt = new Date(createdAt.getTime() + 60_000);
  const authorityDigest = "a".repeat(64);
  const capability: IsolationCapability = {
    version: 1,
    hostKey: host.hostKey,
    storeId: originalStoreId,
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
      ...(options?.workspacePolicy
        ? [
            {
              workloadClass: "workspace_command" as const,
              workspace: options.workspacePolicy.workspace,
              network: options.workspacePolicy.network,
              hardLimits: [],
            },
          ]
        : []),
    ],
  };
  const capabilityDigest = isolationCapabilityDigest(capability);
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
    limits: {
      timeoutMs: 60_000,
      memoryBytes: 1_073_741_824,
      cpuMillicores: 1000,
      processes: 16,
    },
    hardLimits: [],
  };
  const policyDigest = isolationPolicyDigest(policy);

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
    .where(eq(projects.id, project.id));
  await db
    .update(executionHosts)
    .set({
      capabilities: {
        isolation: capability,
        capabilityEvidence: {
          evidenceVersion: 1,
          sourceMode: "direct",
          storeId: originalStoreId,
          bootId,
          observedAt: createdAt.toISOString(),
        },
      },
    })
    .where(eq(executionHosts.id, host.id));
  const { id: userId } = await insertActivePrincipal(db, { role: "member" });

  await db.insert(runs).values({
    id: runId,
    projectId: project.id,
    runKind: "scratch",
    status: "Pending",
    flowVersion: "scratch",
    flowRevision: "manual",
    createdByUserId: userId,
    isolationCaptureVersion: 1,
    isolationDecisions: {
      slots: [
        {
          version: 1,
          slot: "default",
          runnerId: null,
          required: true,
          policy,
          policyDigest,
          sourceRevisions: {
            platform: 0,
            project: { id: project.id, revision: 1 },
            runner: null,
            authorityDigest,
          },
        },
      ],
      workspace: options?.workspacePolicy
        ? {
            version: 1,
            slot: "workspace_command",
            runnerId: null,
            required: true,
            policy: options.workspacePolicy,
            policyDigest: isolationPolicyDigest(options.workspacePolicy),
            sourceRevisions: {
              platform: 0,
              project: { id: project.id, revision: 1 },
              runner: null,
              authorityDigest,
            },
          }
        : null,
    },
  });
  await db.insert(scratchRuns).values({
    runId,
    projectId: project.id,
    createdByUserId: userId,
    initialPrompt: "fixture",
    baseBranch: "main",
    baseCommit: "abc1234",
  });
  const assignment = await db.transaction((tx) =>
    mintAssignment(tx as unknown as Db, {
      runId,
      hostId: host.id,
      reason: "launch",
    }),
  );
  const assignmentId = asAssignmentId(assignment.id);

  await db
    .update(executionAssignments)
    .set({ executionWorkspaceId: handle })
    .where(eq(executionAssignments.id, assignmentId));
  await db.insert(workspaces).values({
    id: workspaceId,
    runId,
    projectId: project.id,
    branch: "fixture",
    ownershipKind: "host_owned",
    executionHostId: host.id,
    executionWorkspaceId: handle,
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
    targetSessionId: handle,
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
    .where(eq(workspaces.id, workspaceId));
  await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));
  const isolationIntent = {
    version: 1,
    policyDigest,
    authorityDigest,
    policy,
    expiresAt: expiresAt.toISOString(),
    owner: {
      kind: "acp_session",
      commandId,
      runId,
      assignmentId,
      assignmentEpoch: assignment.epoch,
      slot: "default",
    },
    target: {
      hostKey: host.hostKey,
      storeId: originalStoreId,
      bootId,
      capabilityDigest,
      workspace: { id: handle, generation: 1 },
    },
  } as const satisfies IsolationIntent;
  const envelope = {
    command: {
      id: commandId,
      kind: "session.create",
      issuedAt: createdAt.toISOString(),
    },
    fence: {
      hostKey: host.hostKey,
      runId,
      assignmentId,
      assignmentEpoch: assignment.epoch,
    },
    payload: {
      stepId: "scratch",
      sessionName: "default",
      executionWorkspaceId: handle,
      executor: { agent: "codex", model: "fixture" },
      isolationIntent,
    },
  } as const;
  const createIntent = storeCreateIntent({
    envelope,
    generation: 0,
    supersedesCommandId: null,
    sessionFallback: false,
    owner: {
      variant: "scratch",
      scratchRunId: runId,
      turnId: assignmentId,
      promptOrdinal: 0,
    },
    continuation: {
      version: 1,
      kind: "initial",
      sourceMessageId: null,
      payload: null,
    },
  });
  const { command, bindingId } = await db.transaction(async (tx) => {
    const [command] = await tx
      .insert(executionCommands)
      .values({
        id: commandId,
        runId,
        executionAssignmentId: assignmentId,
        executionHostId: host.id,
        assignmentEpoch: assignment.epoch,
        kind: "session.create",
        attempts: 1,
        maxAttempts: 3,
        createdAt,
        payload: redactPayload("session.create", envelope.payload),
        createIntent,
      })
      .returning();

    const bindingId = await persistSessionIsolation(
      tx as unknown as Db,
      command,
    );

    if (!bindingId) throw new Error("Expected a protected create reservation");

    return { command, bindingId };
  });

  return {
    runId,
    commandId,
    host,
    bootId,
    createdAt,
    expiresAt,
    authorityDigest,
    assignment,
    assignmentId,
    isolationIntent,
    envelope,
    command,
    bindingId,
    capability,
    policyDigest,
    createIntent,
  };
}

it("IT-EDGE-ISO-15 leaves host and cursor tables untouched when no isolation binding is unresolved", async () => {
  await db.transaction(async (tx) => {
    await tx.execute(sql`CREATE ROLE test_legacy_isolation_sampler NOLOGIN`);
    await tx.execute(
      sql`GRANT SELECT ON execution_isolation_bindings TO test_legacy_isolation_sampler`,
    );
    await tx.execute(sql`SET LOCAL ROLE test_legacy_isolation_sampler`);

    await expect(
      claimTerminalIsolationRetirements(tx, new Date()),
    ).resolves.toEqual({
      receiptClaims: [],
      unavailableClaims: [],
    });
    // Roles are cluster-wide and outlive the writable clone.
    await tx.execute(sql`RESET ROLE`);
    await tx.execute(
      sql`REVOKE SELECT ON execution_isolation_bindings FROM test_legacy_isolation_sampler`,
    );
    await tx.execute(sql`DROP ROLE test_legacy_isolation_sampler`);
  });
});

it("IT-EDGE-ISO-15 recovers ordinary commands while the first discovery cursor insert is locked", async () => {
  const at = new Date();
  const runId = randomUUID();
  const ordinaryCommandId = randomUUID();

  await db.insert(runs).values({
    id: runId,
    runKind: "flow",
    flowVersion: "fixture",
    flowRevision: "fixture",
    status: "Running",
  });
  const assignment = await db.transaction((tx) =>
    mintAssignment(tx, { runId, hostId, reason: "launch" }),
  );

  await db.insert(executionCommands).values({
    id: ordinaryCommandId,
    runId,
    executionAssignmentId: assignment.id,
    executionHostId: hostId,
    assignmentEpoch: assignment.epoch,
    kind: "session.cancel",
    targetSessionId: randomUUID(),
    state: "delivering",
    attempts: 1,
    maxAttempts: 3,
    createdAt: at,
    deliveringSince: at,
    payload: {},
  });
  const isolated = await seedProtectedCreate(storeId, at);

  await markFailed(
    db,
    isolated.commandId,
    1,
    { code: "fixture_failure" },
    { now: at },
  );
  const fake = createFakeExecutionHost({ hostKey: isolated.host.hostKey });
  const read = vi.fn(async (_commandId: string) => null);
  const sweep = (now: Date) =>
    recoverExecutionCommands({
      db,
      now: () => now,
      graceMs: 0,
      transport: { ...fake.transport, getCommandReceipt: read },
    });
  const locked = Promise.withResolvers<void>();
  const unlock = Promise.withResolvers<void>();
  const locker = db.transaction(async (tx) => {
    await tx
      .insert(operationalCleanupProgress)
      .values({ id: "execution-isolation-retirement:discovery" });
    locked.resolve();
    await unlock.promise;
  });

  try {
    await Promise.race([locked.promise, locker]);
    await expect(sweep(at)).resolves.toMatchObject({ orphaned: 1, errors: [] });
    expect(read.mock.calls).toEqual([[ordinaryCommandId]]);
    const [ordinary] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, ordinaryCommandId));

    expect(ordinary).toMatchObject({
      state: "failed",
      lastError: { reason: "ORPHANED" },
    });
  } finally {
    unlock.resolve();
    await locker;
  }

  read.mockClear();
  await sweep(new Date(isolated.expiresAt.getTime() + 1));
  expect(read.mock.calls).toEqual([[isolated.commandId]]);
  const [binding] = await db
    .select()
    .from(executionIsolationBindings)
    .where(eq(executionIsolationBindings.id, isolated.bindingId));

  expect(binding).toMatchObject({
    state: "held",
    nextRetryAt: null,
    claimToken: null,
    physicalRetiredAt: null,
  });
});

it("IT-EDGE-ISO-15 recovers a reachable original store despite an earlier unavailable backlog", async () => {
  const at = new Date();
  const unavailableStore = randomUUID();
  const prior = new Date(at.getTime() - 10_000);
  const backlog: string[] = [];

  for (let index = 0; index < 33; index++) {
    const old = await seedProtectedCreate(unavailableStore, prior);

    await markFailed(
      db,
      old.commandId,
      1,
      { code: "fixture_failure" },
      { now: prior },
    );
    await db
      .update(executionIsolationBindings)
      .set({ nextRetryAt: prior })
      .where(eq(executionIsolationBindings.id, old.bindingId));
    backlog.push(old.bindingId);
  }
  const reachable = await seedProtectedCreate(storeId, at);

  await markFailed(
    db,
    reachable.commandId,
    1,
    { code: "fixture_failure" },
    { now: at },
  );
  const readBinding = async (id: string) =>
    (
      await db
        .select()
        .from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.id, id))
    )[0];

  expect(await readBinding(reachable.bindingId)).toMatchObject({
    nextRetryAt: null,
  });

  const fake = createFakeExecutionHost({ hostKey: reachable.host.hostKey });
  const read = vi.fn(async (_commandId: string) => null);
  const sweep = (now: Date) =>
    recoverExecutionCommands({
      db,
      now: () => now,
      graceMs: 0,
      transport: { ...fake.transport, getCommandReceipt: read },
    });

  await sweep(at);

  expect(read.mock.calls).toEqual([[reachable.commandId]]);
  expect(await readBinding(reachable.bindingId)).toMatchObject({
    state: "held",
    holdReason: "receipt_unavailable",
    claimToken: null,
    physicalRetiredAt: null,
    retryDeadlineAt: reachable.expiresAt,
  });
  read.mockClear();
  await sweep(new Date(reachable.expiresAt.getTime() + 1));
  expect(read.mock.calls).toEqual([[reachable.commandId]]);
  expect(await readBinding(reachable.bindingId)).toMatchObject({
    state: "held",
    nextRetryAt: null,
    physicalRetiredAt: null,
  });
  const held = await Promise.all(backlog.map(readBinding));

  for (const binding of held) {
    expect(binding).toMatchObject({
      state: "held",
      holdReason: "receipt_unavailable",
      claimToken: null,
      nextRetryAt: null,
      physicalRetiredAt: null,
    });
  }
});

it("IT-EDGE-ISO-15 refreshes the original store between receipt waves", async () => {
  const at = new Date();
  const pending: Awaited<ReturnType<typeof seedProtectedCreate>>[] = [];

  for (let index = 0; index < 9; index++) {
    const create = await seedProtectedCreate(storeId, at);

    await markFailed(
      db,
      create.commandId,
      1,
      { code: "fixture_failure" },
      { now: at },
    );
    pending.push(create);
  }
  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId));
  const fake = createFakeExecutionHost({ hostKey: host.hostKey });
  const replacementBoot = randomUUID();
  const replacementStore = randomUUID();
  const read = vi.fn(async (_commandId: string) => {
    if (read.mock.calls.length === 8) {
      await db
        .update(executionHosts)
        .set({
          lastBootId: replacementBoot,
          capabilities: {
            capabilityEvidence: {
              evidenceVersion: 1,
              sourceMode: "direct",
              storeId: replacementStore,
              bootId: replacementBoot,
              observedAt: at.toISOString(),
            },
          },
        })
        .where(eq(executionHosts.id, hostId));
    }

    return null;
  });

  try {
    await recoverExecutionCommands({
      db,
      now: () => at,
      graceMs: 0,
      transport: { ...fake.transport, getCommandReceipt: read },
    });
    expect(read).toHaveBeenCalledTimes(8);
    const claimedCommands = new Set(
      pending.map(({ commandId }) => String(commandId)),
    );

    for (const [commandId] of read.mock.calls) {
      expect(claimedCommands.has(commandId)).toBe(true);
    }
    const [hostAfter] = await db
      .select()
      .from(executionHosts)
      .where(eq(executionHosts.id, hostId));

    expect(hostAfter.lastBootId).toBe(replacementBoot);
    const bindings = await db
      .select()
      .from(executionIsolationBindings)
      .where(
        inArray(
          executionIsolationBindings.id,
          pending.map(({ bindingId }) => bindingId),
        ),
      );

    expect(bindings).toHaveLength(pending.length);
    for (const binding of bindings) {
      expect(binding).toMatchObject({
        hostStoreId: storeId,
        state: "held",
        claimToken: null,
        physicalRetiredAt: null,
      });
    }
  } finally {
    await db
      .update(executionHosts)
      .set({
        lastBootId: host.lastBootId,
        capabilities: host.capabilities,
      })
      .where(eq(executionHosts.id, hostId));
  }
});

const missingProofSchedule =
  "session.created without proof, then original receipt after assignment supersession";
const retirementReplay = "IT-EDGE-ISO-22 retirement replay";

it.each([
  "event",
  "direct ACK",
  "retained receipt",
  "retired first receipt",
  "retired direct retry",
  "retired terminal receipt",
  "rejected event first",
  "rejected receipt first",
  retirementReplay,
  "terminal retirement claims",
  "terminal retirement SQL locks",
  missingProofSchedule,
  "late receipt",
  "new boot",
])(
  "IT-EDGE-ISO-15 only grants a current protected incarnation through %s",
  async (first) => {
    let sequence = 0;
    const {
      runId,
      commandId,
      host,
      bootId,
      createdAt,
      expiresAt,
      authorityDigest,
      assignment,
      assignmentId,
      isolationIntent,
      envelope,
      command,
      bindingId,
      capability,
      policyDigest,
      createIntent,
    } = await seedProtectedCreate();

    expect(await readRunIsolationProjection(db, runId)).toEqual({
      version: 1,
      slots: [{
        slotKey: expect.stringMatching(/^slot-[a-f0-9]{64}$/u), class: "isolated", os: null, workspace: "none",
        status: "requested", retirement: "pending", limitingLayer: null, action: null,
      }],
    });
    expect(readCreateIntent(command, host.hostKey).envelope).toEqual(envelope);
    const sessionId = randomUUID();
    const proof: IsolationApplied = {
      version: 1,
      owner: isolationIntent.owner,
      target: isolationIntent.target,
      policyDigest,
      authorityDigest,
      hostSessionId: sessionId,
      executionId: randomUUID(),
      driver: "darwin_seatbelt",
      class: "isolated",
      appliedAt: createdAt.toISOString(),
    };
    const result = {
      sessionId,
      acpSessionId: "fixture-acp",
      steeringSupported: false,
      isolationApplied: proof,
    };
    const bind = (tx: Db, isolationApplied: unknown) =>
      applyCreateAck(tx, {
        commandId,
        runId,
        assignmentId,
        sessionName: "default",
        nodeAttemptId: null,
        result: { ...result, isolationApplied },
      });
    const directAck = (isolationApplied: unknown) =>
      db.transaction((tx) => bind(tx as unknown as Db, isolationApplied));

    if (first === "direct ACK") {
      const withPid = { ...result, pid: 412, isolationApplied: proof };
      await expect(db.transaction((tx) => applyCreateAck(tx as unknown as Db, {
        commandId, runId, assignmentId, sessionName: "default", nodeAttemptId: null,
        result: withPid,
      }))).rejects.toMatchObject({ details: { invariant: "isolation_ack_mismatch" } });
    }
    if (first !== missingProofSchedule) {
      await expect(directAck(undefined)).rejects.toMatchObject({
        details: { invariant: "isolation_ack_required" },
      });
      if (first === "direct ACK")
        await expect(directAck({ ...proof, appliedAt: expiresAt.toISOString() }))
          .rejects.toMatchObject({ details: { invariant: "isolation_ack_mismatch" } });
      await expect(
        directAck({
          ...proof,
          target: { ...proof.target, bootId: randomUUID() },
        }),
      ).rejects.toMatchObject({
        details: { invariant: "isolation_ack_mismatch" },
      });
      expect(await incarnation(sessionId)).toBeUndefined();
      await expect(
        db.insert(executionCommands).values({
          id: randomUUID(),
          runId,
          executionAssignmentId: assignmentId,
          executionHostId: host.id,
          assignmentEpoch: assignment.epoch,
          kind: "session.prompt",
          targetSessionId: sessionId,
          payload: { stepId: "scratch" },
          maxAttempts: 3,
        }),
      ).rejects.toMatchObject({
        cause: { constraint: "isolation_binding_application_required" },
      });
    }

    const event = (
      sequence: number,
      hostSessionId: string,
      isolationApplied: unknown,
      changes: Readonly<Record<string, unknown>> = {},
    ) =>
      ingestRuntimeEvent({
        db,
        executionHostId: host.id,
        envelope: {
          envelopeVersion: 1,
          eventId: randomUUID(),
          hostKey: host.hostKey,
          hostBootId: bootId,
          streamId,
          sequence: String(sequence),
          runId,
          assignmentId,
          assignmentEpoch: assignment.epoch,
          hostSessionId,
          eventType: "session.created",
          occurredAt: createdAt.toISOString(),
          payloadSchema: "maister.session.created.v2",
          payload: {
            createdByCommandId: commandId,
            adapter: "codex",
            sessionName: "default",
            acpSessionId: result.acpSessionId,
            steeringSupported: false,
            ...(isolationApplied === undefined ? {} : { isolationApplied }),
            ...changes,
          },
        },
      });
    if (first === "event") {
      for (const changes of [{ adapter: "claude" }, { extra: true }]) {
        const refused = await event(sequence, sessionId, proof, changes);
        expect(refused.contiguousThrough).toBe(String(sequence++));
        await projectCanonicalSessionLifecycle({ db, runId });
        expect(await incarnation(sessionId)).toBeUndefined();
      }
    }
    const fake = createFakeExecutionHost({ hostKey: host.hostKey, bootId, storeId });
    const receipt = {
      commandId,
      runId,
      kind: "session.create",
      assignmentEpoch: assignment.epoch,
      phase: "completed",
      httpStatus: 201,
      receivedAt: createdAt.toISOString(),
      completedAt: createdAt.toISOString(),
      eventId: null,
      inflight: false,
    } as const;
    const evidenceIdentity = {
      receiptVersion: 2,
      commandId,
      kind: receipt.kind,
      hostKey: host.hostKey,
      runId,
      assignmentId,
      assignmentEpoch: assignment.epoch,
      hostSessionId: null,
      requestSchema: "maister.command.request.v2",
      requestSha256: commandRequestDigest(envelope, null),
      receivedAt: receipt.receivedAt,
    } as const;
    const recover = (
      body: Record<string, unknown>,
      evidenceV2?: CommandReceiptV2,
    ) =>
      recoverExecutionCommands({
        db,
        graceMs: 0,
        transport: {
          ...fake.transport,
          getCommandReceipt: async (id) =>
            id === commandId ? { ...receipt, body, evidenceV2 } : null,
        },
      });
    const readCommand = async () =>
      (
        await db
          .select()
          .from(executionCommands)
          .where(eq(executionCommands.id, commandId))
      )[0];

    if (first === missingProofSchedule) {
      const eventSequence = sequence++;
      const missing = await event(eventSequence, sessionId, undefined);

      expect(missing.contiguousThrough).toBe(String(eventSequence));
      await expect(
        projectCanonicalSessionLifecycle({ db, runId }),
      ).resolves.toMatchObject({ poisoned: false });
      const [stored] = await db
        .select()
        .from(executionEvents)
        .where(eq(executionEvents.id, missing.eventId));

      expect(stored).toMatchObject({
        ingestDisposition: "accepted",
        runSessionIncarnationId: null,
      });
      expect(stored.payload).not.toHaveProperty("isolationApplied");
      expect(await readCommand()).toEqual(command);
      expect(await incarnation(sessionId)).toBeUndefined();

      const startPrompt = vi.fn(fake.transport.startPrompt);
      const deliverInput = vi.fn(fake.transport.deliverInput);
      const steer = vi.fn(fake.transport.steer);
      const [registered] = await db
        .select()
        .from(executionHosts)
        .where(eq(executionHosts.id, host.id));
      const clients = createExecutionHosts({
        db,
        transport: { ...fake.transport, startPrompt, deliverInput, steer },
      });
      const expectNoFollowUp = async (id: string) => {
        // Keep the fixture's original verified registration during this schedule.
        primeResolverForTests(registered);
        const client = await clients.forAssignment({ id }).finally(resetResolverForTests);
        const refused = {
          details: { reason: "isolation_unavailable", transport: "not_sent" },
        };

        await expect(
          client.prompt(sessionId, { stepId: "scratch", prompt: "Fixture" }, {
            admitOwner: (tx) =>
              admitScratchPrompt(tx, client, sessionId, { variant: "initial" }),
          }),
        ).rejects.toMatchObject({
          details: { causeCode: "scratch_admission_incarnation" },
        });
        await expect(
          client.deliverInput(sessionId, {
            kind: "permission",
            action: "select",
            requestId: "fixture",
            optionId: "allow",
          }),
        ).rejects.toMatchObject(refused);
        await expect(
          db.transaction((tx) =>
            client.prepareSteer(tx, sessionId, {
              parentCommandId: randomUUID(),
              contentBlocks: [{ type: "text", text: "Fixture" }],
            }),
          ).then((prepared) => prepared.deliver()),
        ).rejects.toMatchObject(refused);
      };

      await expectNoFollowUp(assignmentId);
      const successor = await db.transaction((tx) =>
        mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }),
      );
      expect((await readRunIsolationProjection(db, runId)).slots[0]).toMatchObject({
        status: "requested", retirement: "held", action: "retry_verification",
      });
      const [logical] = await db
        .insert(runSessions)
        .values({
          id: randomUUID(),
          runId,
          sessionName: "default",
          executionAssignmentId: successor.id,
        })
        .returning();
      const late: CommandReceiptV2 = {
        ...evidenceIdentity,
        phase: "completed",
        httpStatus: 201,
        terminal: {
          outcomeVersion: 2,
          status: "succeeded",
          eventId: missing.eventId,
          streamId,
          sequence: String(eventSequence),
          result,
          error: null,
        },
      };

      expect(successor.epoch).toBe(assignment.epoch + 1);
      const [observedHost] = await db.select().from(executionHosts)
        .where(eq(executionHosts.id, host.id));

      expect(observedHost.lastBootId).toBe(bootId);
      expect(observedHost.capabilities?.isolation).toEqual(capability);
      await expect(recoverExecutionCommands({
        db,
        graceMs: 0,
        transport: {
          ...fake.transport,
          getCommandReceipt: async (id) =>
            id === commandId ? normalizeCommandReceiptV2(late) : null,
        },
      })).resolves.toMatchObject({
        folded: 1,
        errors: [],
      });
      expect(await readCommand()).toMatchObject({ state: "succeeded", result });
      expect(await incarnation(sessionId)).toBeUndefined();
      await expectNoFollowUp(successor.id);
      expect(startPrompt).not.toHaveBeenCalled();
      expect(deliverInput).not.toHaveBeenCalled();
      expect(steer).not.toHaveBeenCalled();
      expect(
        await db.select().from(runSessions).where(eq(runSessions.runId, runId)),
      ).toEqual([logical]);
      const [pending] = await db
        .select()
        .from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.id, bindingId));
      const [run] = await db.select().from(runs).where(eq(runs.id, runId));

      expect(run.executionAssignmentId).toBe(successor.id);
      expect(pending).toMatchObject({
        commandId,
        assignmentId,
        state: "pending",
        executionId: null,
        appliedDigest: null,
        incarnationId: null,
        physicalRetiredAt: null,
      });

      return;
    }

    const wrongSessionId = randomUUID();
    const wrongEvent = await event(sequence, wrongSessionId, proof);

    expect(wrongEvent.contiguousThrough).toBe(String(sequence++));
    await projectCanonicalSessionLifecycle({ db, runId });
    expect(await incarnation(wrongSessionId)).toBeUndefined();
    const [retainedEvent] = await db.select().from(executionEvents)
      .where(eq(executionEvents.id, wrongEvent.eventId));

    expect(retainedEvent.runSessionIncarnationId).toBeNull();
    await recover({ ...result, sessionId: wrongSessionId });
    expect((await readCommand()).state).toBe("queued");
    if (first === "rejected event first" || first === "rejected receipt first") {
      const error = { code: "PRECONDITION", message: "fixture admission refused" };
      const eventId = randomUUID();
      const projectTranscript = () => projectExecutionEvents({
        db, runId, projector: canonicalTranscriptProjector,
      });
      await projectTranscript();
      const [previousTranscript] = await db.update(runTranscriptStates)
        .set({ openTextSequence: 1 })
        .where(eq(runTranscriptStates.runId, runId)).returning();
      expect(previousTranscript?.openTextSequence).toBe(1);
      const observation = normalizeCommandReceiptV2({
        ...evidenceIdentity,
        phase: "rejected",
        httpStatus: 409,
        terminal: {
          outcomeVersion: 2,
          status: "failed",
          eventId,
          streamId,
          sequence: String(sequence),
          result: null,
          error,
        },
        isolationRetirement: {
          version: 1,
          owner: proof.owner,
          target: proof.target,
          policyDigest,
          reason: "no_start",
          evidenceDigest: "b".repeat(64),
          observedAt: createdAt.toISOString(),
        },
      });
      const observeReceipt = (retained = observation, when = new Date()) => recoverExecutionCommands({
        db,
        now: () => when,
        graceMs: 0,
        transport: {
          ...fake.transport,
          getCommandReceipt: async (id) => id === commandId ? retained : null,
        },
      });
      if (first === "rejected receipt first")
        await expect(observeReceipt()).resolves.toMatchObject({ folded: 1, errors: [] });
      const rejection = {
        envelopeVersion: 1,
        eventId,
        hostKey: host.hostKey,
        hostBootId: bootId,
        streamId,
        sequence: String(sequence++),
        runId,
        assignmentId,
        assignmentEpoch: assignment.epoch,
        hostSessionId: null,
        eventType: "session.command",
        occurredAt: createdAt.toISOString(),
        payloadSchema: "maister.session.command.v2",
        payload: {
          commandId,
          sourceCommandId: commandId,
          kind: "session.create",
          phase: "rejected",
          requestSchema: evidenceIdentity.requestSchema,
          requestSha256: evidenceIdentity.requestSha256,
          terminal: observation.evidenceV2!.terminal,
        },
      };
      const input = { db, executionHostId: host.id, envelope: rejection };
      await ingestRuntimeEvent(input);
      await expect(projectCanonicalPromptCommands({ db, runId })).resolves.toMatchObject({ poisoned: false });
      await expect(projectCanonicalSessionLifecycle({ db, runId })).resolves.toMatchObject({ poisoned: false });
      await expect(projectTranscript()).resolves.toMatchObject({ poisoned: false });
      const [transcript] = await db.select().from(runTranscriptStates)
        .where(eq(runTranscriptStates.runId, runId));
      expect(transcript).toEqual(previousTranscript);
      expect(await readCommand()).toMatchObject({ state: "failed", lastError: error });
      if (first === "rejected event first") {
        const divergent = normalizeCommandReceiptV2({
          ...observation.evidenceV2,
          terminal: {
            ...observation.evidenceV2?.terminal,
            error: { ...error, message: "divergent result" },
          },
        });
        await expect(observeReceipt(divergent)).resolves.toMatchObject({ folded: 0, errors: [] });
        const [unconfirmed] = await db.select().from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.id, bindingId));
        expect(unconfirmed).toMatchObject({
          state: "held",
          holdReason: "owner_conflict",
          physicalRetiredAt: null,
          nextRetryAt: expect.any(Date),
        });
        const due = unconfirmed.nextRetryAt!;
        await expect(
          observeReceipt(observation, new Date(due.getTime() - 1)),
        ).resolves.toMatchObject({ folded: 0, errors: [] });
        await expect(observeReceipt(observation, due)).resolves.toMatchObject({
          folded: 1, errors: [],
        });
      }
      await ingestRuntimeEvent(input);
      await expect(projectCanonicalSessionLifecycle({ db, runId })).resolves.toMatchObject({ poisoned: false });
      expect(await readCommand()).toMatchObject({
        state: "failed",
        lastError: error,
        receiptEvidence: observation,
        terminalEventId: eventId,
      });
      const [binding] = await db.select().from(executionIsolationBindings)
        .where(eq(executionIsolationBindings.id, bindingId));
      expect(binding).toMatchObject({
        state: "retired",
        retirementKind: "no_start",
        executionId: null,
        incarnationId: null,
      });
      expect((await readRunIsolationProjection(db, runId)).slots).toEqual([{
        slotKey: expect.stringMatching(/^slot-[a-f0-9]{64}$/u), class: "isolated", os: null, workspace: "none",
        status: "unavailable", retirement: "verified", limitingLayer: "host", action: "choose_host",
      }]);
      expect(await incarnation(sessionId)).toBeUndefined();
      expect(await db.select().from(executionCommands).where(and(
        eq(executionCommands.runId, runId),
        eq(executionCommands.kind, "session.prompt"),
      ))).toHaveLength(0);
      const [stored] = await db.select().from(executionEvents)
        .where(eq(executionEvents.id, eventId));
      expect(stored).toMatchObject({ ingestDisposition: "accepted", hostSessionId: null, runSessionIncarnationId: null });
      return;
    }
    if (first === "late receipt" || first === "new boot") {
      const clock = first === "late receipt"
        ? vi.spyOn(Date, "now").mockReturnValue(expiresAt.getTime())
        : undefined;
      try {
        if (first === "new boot")
          await db.update(executionHosts).set({ lastBootId: randomUUID() })
            .where(eq(executionHosts.id, host.id));
        await recover({ ...result, sessionId: wrongSessionId });
        expect((await readCommand()).state).toBe("queued");
        await expect(recover(result)).resolves.toMatchObject({ folded: 1 });
        expect(await readCommand()).toMatchObject({ state: "succeeded", result });
        expect(await incarnation(sessionId)).toBeUndefined();
        const [held] = await db.select().from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.id, bindingId));
        expect(held).toMatchObject({ state: "pending", executionId: null, appliedDigest: null });
      } finally {
        clock?.mockRestore();
        if (first === "new boot")
          await db.update(executionHosts).set({ lastBootId: bootId })
            .where(eq(executionHosts.id, host.id));
      }
      return;
    }
    if (first === "retired first receipt" || first === "retired direct retry" || first === "retired terminal receipt") {
      const observedAt = new Date(createdAt.getTime() + 1_000).toISOString();
      const retired: CommandReceiptV2 = {
        ...evidenceIdentity,
        phase: receipt.phase,
        httpStatus: receipt.httpStatus,
        terminal: {
          outcomeVersion: 2,
          status: "succeeded",
          eventId: randomUUID(),
          streamId,
          sequence: String(sequence),
          result,
          error: null,
        },
        isolationRetirement: {
          version: 1,
          owner: proof.owner,
          target: proof.target,
          policyDigest,
          reason: "scope_empty",
          executionId: proof.executionId,
          evidenceDigest: "b".repeat(64),
          observedAt,
        },
      };

      const readBinding = async () => (
        await db.select().from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.id, bindingId))
      )[0];
      let priorIncarnation: Awaited<ReturnType<typeof incarnation>> | undefined;
      if (first === "retired terminal receipt") {
        await recover(result);
        priorIncarnation = await incarnation(sessionId);
        expect(priorIncarnation?.state).toBe("created");
        await db.update(executionIsolationBindings)
          .set({ state: "retiring", stopRequestedAt: createdAt })
          .where(eq(executionIsolationBindings.id, bindingId));
        expect(await recover(result, retired)).toMatchObject({ folded: 1, errors: [] });
      } else if (first === "retired direct retry") {
        const createSession = vi.fn(fake.transport.createSession);
        const prepare = vi.fn(async () => envelope.payload);
        const [observedHost] = await db.select().from(executionHosts)
          .where(eq(executionHosts.id, host.id));
        primeResolverForTests(observedHost);
        try {
          const client = await createExecutionHosts({
            db,
            transport: {
              ...fake.transport,
              createSession,
              getCommandReceipt: async () => normalizeCommandReceiptV2(retired),
            },
          }).forAssignment(assignment);
          await expect(client.createOwnedSession(createIntent.owner, prepare)).rejects.toMatchObject({
            details: { reason: "assignment_fenced" },
          });
          expect(createSession).not.toHaveBeenCalled();
          expect(prepare).not.toHaveBeenCalled();
        } finally {
          resetResolverForTests();
        }
      } else {
        const target = { ...proof.target, bootId: randomUUID() };
        const divergent = {
          ...retired,
          terminal: {
            ...retired.terminal!,
            result: { ...result, isolationApplied: { ...proof, target } },
          },
          isolationRetirement: { ...retired.isolationRetirement!, target },
        };
        const observation = normalizeCommandReceiptV2(divergent);
        await recover(observation.body, observation.evidenceV2);
        expect(await incarnation(sessionId)).toBeUndefined();
        expect((await readCommand()).state).toBe("queued");
        expect(await readBinding()).toMatchObject({
          state: "held",
          holdReason: "proof_mismatch",
          executionId: null,
          retirementDigest: null,
        });
        await recover(result, retired);
      }
      expect(await incarnation(sessionId)).toEqual(priorIncarnation);
      expect(await readCommand()).toMatchObject({ state: "succeeded", result });
      expect(await readBinding()).toMatchObject({
        state: "retired",
        executionId: proof.executionId,
        retirementKind: "scope_empty",
        retirementDigest: "b".repeat(64),
        physicalRetiredAt: new Date(observedAt),
        incarnationId: priorIncarnation?.id ?? null,
      });
      if (priorIncarnation) return;
      await event(sequence++, sessionId, proof);
      await projectCanonicalSessionLifecycle({ db, runId });
      expect(await incarnation(sessionId)).toBeUndefined();
      return;
    }
    if (first === retirementReplay) {
      const requestSha256 = commandRequestDigest(envelope, null);
      const evidenceV2: CommandReceiptV2 = {
        receiptVersion: 2,
        commandId,
        kind: receipt.kind,
        hostKey: host.hostKey,
        runId,
        assignmentId,
        assignmentEpoch: assignment.epoch,
        hostSessionId: null,
        requestSchema: "maister.command.request.v2",
        requestSha256,
        phase: receipt.phase,
        httpStatus: receipt.httpStatus,
        receivedAt: receipt.receivedAt,
        terminal: {
          outcomeVersion: 2,
          status: "succeeded",
          eventId: randomUUID(),
          streamId,
          sequence: String(sequence),
          result,
          error: null,
        },
      };

      await recover(result, { ...evidenceV2, requestSha256: "d".repeat(64) });
      expect((await readCommand()).state).toBe("queued");
      expect(await incarnation(sessionId)).toBeUndefined();
      await expect(recover(result, evidenceV2)).resolves.toMatchObject({ folded: 1 });
    }
    if (
      first === "retained receipt" ||
      first === "terminal retirement claims" ||
      first === "terminal retirement SQL locks"
    )
      await expect(recover(result)).resolves.toMatchObject({ folded: 1 });
    if (first === "direct ACK")
      await expect(
        deliverCommand({
          db,
          command,
          envelope,
          send: async () => result,
          onAck: (tx, reply) => bind(tx, reply.isolationApplied),
        }),
      ).resolves.toEqual(result);
    if (first !== "event")
      expect(await incarnation(sessionId)).toMatchObject({
        state: "created",
        hostBootId: bootId,
      });

    expect((await event(sequence, sessionId, proof)).contiguousThrough).toBe(
      String(sequence++),
    );
    await projectCanonicalSessionLifecycle({ db, runId });
    const active = await incarnation(sessionId);

    expect(active).toMatchObject({
      state: "active",
      acpSessionId: result.acpSessionId,
      hostBootId: bootId,
    });
    const [binding] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, bindingId));

    expect(binding).toMatchObject({
      state: "applied",
      incarnationId: active.id,
      executionId: proof.executionId,
      appliedDigest: workspaceEvidenceDigest(proof),
    });
    if (first === "event")
      await expect(recover(result)).resolves.toMatchObject({ folded: 1 });
    expect(await readCommand()).toMatchObject({ state: "succeeded", result });
    await expect(directAck(proof)).resolves.toBe("applied");
    await expect(
      directAck({ ...proof, executionId: randomUUID() }),
    ).rejects.toMatchObject({
      details: { invariant: "isolation_ack_mismatch" },
    });
    expect((await readRunIsolationProjection(db, runId)).slots).toEqual([{
      slotKey: expect.stringMatching(/^slot-[a-f0-9]{64}$/u), class: "isolated", os: "darwin", workspace: "none",
      status: "verified", retirement: "active", limitingLayer: null, action: null,
    }]);
    const [protectedSlot] = (await readRunIsolationProjection(db, runId)).slots;
    await db.insert(runSessions).values({
      id: randomUUID(), runId, sessionName: "legacy-slot", hostSessionId: "/private/host-session",
    });
    expect((await readRunIsolationProjection(db, runId)).slots).toEqual([
      protectedSlot,
      {
        slotKey: expect.stringMatching(/^slot-[a-f0-9]{64}$/u),
        class: "legacy", status: "unverified", os: null, workspace: null,
        retirement: "unknown", action: null, limitingLayer: null,
      },
    ]);
    const pointers = await db.select({
      payload: executionEvents.payload,
      hostSessionId: executionEvents.hostSessionId,
      runSequence: executionEvents.runSequence,
    }).from(executionEvents).where(and(
      eq(executionEvents.runId, runId),
      eq(executionEvents.eventType, RUN_ISOLATION_CHANGED),
    ));
    expect(pointers).toEqual([
      { payload: {}, hostSessionId: null, runSequence: expect.any(BigInt) },
      { payload: {}, hostSessionId: null, runSequence: expect.any(BigInt) },
    ]);
    expect((await incarnation(sessionId)).id).toBe(active.id);
    expect(await incarnation(wrongSessionId)).toBeUndefined();
    if (first === "terminal retirement SQL locks") {
      const readBinding = async () =>
        (await db.select().from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.id, bindingId)))[0];
      const at = new Date(createdAt.getTime() + 1_000);
      const sweep = (
        when: Date,
        getCommandReceipt: ExecutionHostTransport["getCommandReceipt"],
      ) => recoverExecutionCommands({
        db, now: () => when, graceMs: 0,
        transport: { ...fake.transport, getCommandReceipt },
      });
      const finish = async (
        recovery: ReturnType<typeof sweep>,
        unlock: () => void,
        locker: Promise<void>,
      ) => {
        const timeout = Promise.withResolvers<never>();
        const timer = setTimeout(
          () => timeout.reject(new Error("Retirement recovery waited on a locked SQL row")),
          4_000,
        );
        try {
          return await Promise.race([recovery, timeout.promise]);
        } finally {
          clearTimeout(timer);
          unlock();
          await locker;
          await recovery;
        }
      };

      await db.update(runs).set({ status: "Done" }).where(eq(runs.id, runId));
      await db.update(executionIsolationBindings).set({ nextRetryAt: at })
        .where(eq(executionIsolationBindings.id, bindingId));
      const lockedRun = Promise.withResolvers<void>();
      const unlockRun = Promise.withResolvers<void>();
      const runLocker = db.transaction(async (tx) => {
        await tx.select({ id: runs.id }).from(runs)
          .where(eq(runs.id, runId)).for("update");
        lockedRun.resolve();
        await unlockRun.promise;
      });
      await lockedRun.promise;
      const contender = sweep(at, async () => null);
      const blockedRun = await finish(contender, unlockRun.resolve, runLocker);
      expect(blockedRun.errors).toContain(
        `session isolation retirement ${commandId}: lock_timeout`,
      );
      const held = await readBinding();
      expect(held).toMatchObject({
        state: "held",
        holdReason: "owner_conflict",
        claimToken: null,
        claimExpiresAt: null,
        nextRetryAt: expect.any(Date),
        physicalRetiredAt: null,
        retryDeadlineAt: expiresAt,
      });

      const lookupStarted = Promise.withResolvers<void>();
      const finishLookup = Promise.withResolvers<CommandReceipt | null>();
      const retry = sweep(held.nextRetryAt!, async (id) => {
        if (id !== commandId) return null;
        lookupStarted.resolve();
        return finishLookup.promise;
      });
      await lookupStarted.promise;
      const lockedBinding = Promise.withResolvers<void>();
      const unlockBinding = Promise.withResolvers<void>();
      const bindingLocker = db.transaction(async (tx) => {
        await tx.select({ id: executionIsolationBindings.id })
          .from(executionIsolationBindings).where(eq(executionIsolationBindings.id, bindingId))
          .for("update");
        lockedBinding.resolve();
        await unlockBinding.promise;
      });
      await lockedBinding.promise;
      const outstanding = await readBinding();

      finishLookup.resolve(null);
      const blockedBinding = await finish(retry, unlockBinding.resolve, bindingLocker);
      expect(blockedBinding.errors).toContain(
        `session isolation retirement ${commandId}: lock_timeout`,
      );
      expect(outstanding.claimToken).toEqual(expect.any(String));
      expect(await readBinding()).toEqual(outstanding);

      // A concurrent transcript projector holds its consumer cursor FOR UPDATE
      // and inserts a run_messages row (taking FOR KEY SHARE on runs). Terminal
      // retirement must lock runs FOR NO KEY UPDATE so seeding the consumer
      // cursor does not AB-BA deadlock (40P01 / lock_timeout) with projection.
      await db.update(executionIsolationBindings).set({
        claimToken: null,
        claimExpiresAt: null,
        nextRetryAt: at,
      }).where(eq(executionIsolationBindings.id, bindingId));
      const retiredReceipt: CommandReceipt = {
        ...receipt,
        body: result,
        evidenceV2: {
          receiptVersion: 2,
          commandId,
          kind: "session.create",
          hostKey: host.hostKey,
          runId,
          assignmentId,
          assignmentEpoch: assignment.epoch,
          hostSessionId: null,
          requestSchema: "maister.command.request.v2",
          requestSha256: commandRequestDigest(envelope, null),
          phase: "completed",
          httpStatus: 201,
          receivedAt: receipt.receivedAt,
          terminal: {
            outcomeVersion: 2,
            status: "succeeded",
            eventId: randomUUID(),
            streamId,
            sequence: String(sequence),
            result,
            error: null,
          },
          isolationRetirement: {
            version: 1,
            owner: proof.owner,
            target: proof.target,
            policyDigest: proof.policyDigest,
            executionId: proof.executionId,
            reason: "scope_empty",
            evidenceDigest: "b".repeat(64),
            observedAt: at.toISOString(),
          },
        },
      };
      const projector = await database.pool.connect();
      let concurrentRetirement: ReturnType<typeof sweep> | undefined;
      try {
        await projector.query("BEGIN");
        const { rows: [lockedCursor] } = await projector.query<{ pid: number }>(
          `SELECT pg_backend_pid() AS pid FROM execution_event_consumers
           WHERE consumer_name = $1 AND run_id = $2 FOR UPDATE`,
          [CANONICAL_PROJECTION_CONSUMERS.transcript, runId],
        );
        expect(lockedCursor?.pid).toEqual(expect.any(Number));
        concurrentRetirement = sweep(at, async (id) =>
          id === commandId ? retiredReceipt : null,
        );
        await expect.poll(async () => {
          const wait = await database.pool.query<{ blocked: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))) AS blocked`,
            [lockedCursor.pid],
          );
          return wait.rows[0].blocked;
        }, { interval: 20, timeout: 3_000 }).toBe(true);
        await projector.query(
          `INSERT INTO run_messages (id, run_id, sequence, role, content)
           VALUES ($1, $2, 0, 'assistant', 'concurrent transcript write')`,
          [randomUUID(), runId],
        );
        await projector.query("COMMIT");
      } catch (error) {
        await projector.query("ROLLBACK").catch(() => undefined);
        await concurrentRetirement?.catch(() => undefined);
        throw error;
      } finally {
        projector.release();
      }
      expect(await concurrentRetirement).toMatchObject({
        folded: 1,
        errors: [],
      });
      expect(await readBinding()).toMatchObject({
        state: "retired",
        retirementKind: "scope_empty",
        holdReason: null,
      });
    }
    if (first === "terminal retirement claims") {
      const readBinding = async () =>
        (await db.select().from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.id, bindingId)))[0];
      const at = new Date(createdAt.getTime() + 1_000);
      const received = Promise.withResolvers<void>();
      const waiting = Promise.withResolvers<CommandReceipt | null>();
      const terminal = await readCommand();

      await db.update(runs).set({ status: "Done" }).where(eq(runs.id, runId));
      await db.update(executionIsolationBindings).set({ nextRetryAt: at })
        .where(eq(executionIsolationBindings.id, bindingId));
      const receiptLookup = vi.fn(async (id: string) => {
        if (id !== commandId) return null;
        received.resolve();
        return waiting.promise;
      });
      const sweep = (when: Date, getCommandReceipt = receiptLookup) =>
        recoverExecutionCommands({
          db, now: () => when, graceMs: 0,
          transport: { ...fake.transport, getCommandReceipt },
        });
      const locked = Promise.withResolvers<void>();
      const unlock = Promise.withResolvers<void>();
      const lockingWorker = db.transaction(async (tx) => {
        await tx.select({ id: executionIsolationBindings.id })
          .from(executionIsolationBindings)
          .where(eq(executionIsolationBindings.id, bindingId))
          .for("update");
        locked.resolve();
        await unlock.promise;
      });
      const otherReceiptLookup = vi.fn(async (_id: string) => null);
      await locked.promise;
      const lockedSweep = sweep(at, otherReceiptLookup);
      const dbLockTimeout = Promise.withResolvers<never>();
      const unlockTimer = setTimeout(
        () => dbLockTimeout.reject(new Error("Sampler waited on a locked row")),
        2_000,
      );
      try {
        await Promise.race([lockedSweep, dbLockTimeout.promise]);
        expect(otherReceiptLookup).not.toHaveBeenCalledWith(commandId);
      } finally {
        clearTimeout(unlockTimer);
        unlock.resolve();
        await lockingWorker;
        await lockedSweep;
      }

      const firstWorker = sweep(at);

      try {
        await received.promise;
        expect(await readBinding()).toMatchObject({
          state: "applied",
          claimToken: expect.any(String),
          claimExpiresAt: expect.any(Date),
        });
        await sweep(at, otherReceiptLookup);
        expect(otherReceiptLookup).not.toHaveBeenCalledWith(commandId);

        const summary = await firstWorker;
        expect(summary.errors).toContain(
          `session isolation retirement ${commandId}: EXECUTOR_UNAVAILABLE`,
        );
        const closedClaim = await readBinding();
        expect(closedClaim).toMatchObject({
          state: "held",
          holdReason: "receipt_unavailable",
          claimToken: null,
          claimExpiresAt: null,
          physicalRetiredAt: null,
          retryDeadlineAt: expiresAt,
          nextRetryAt: expect.any(Date),
        });
        expect(closedClaim.nextRetryAt!.getTime()).toBeGreaterThan(at.getTime());
        await sweep(at, otherReceiptLookup);
        expect(otherReceiptLookup).not.toHaveBeenCalledWith(commandId);

        const abandonedToken = randomUUID();
        await db.update(executionIsolationBindings).set({
          claimToken: abandonedToken,
          claimExpiresAt: new Date(Date.now() - 1_000),
          nextRetryAt: at,
        }).where(eq(executionIsolationBindings.id, bindingId));
        const poll = vi.fn(async (id: string) => {
          if (id === commandId) {
            expect(await readBinding()).toMatchObject({
              claimToken: expect.any(String),
              holdReason: "receipt_unavailable",
            });
            expect((await readBinding()).claimToken).not.toBe(abandonedToken);
          }
          return null;
        });
        await sweep(new Date(expiresAt.getTime() + 1), poll);
        expect(poll).toHaveBeenCalledWith(commandId);
        expect(await readBinding()).toMatchObject({
          state: "held",
          retryDeadlineAt: expiresAt,
          nextRetryAt: null,
          claimToken: null,
          claimExpiresAt: null,
          physicalRetiredAt: null,
        });
        poll.mockClear();
        await sweep(new Date(expiresAt.getTime() + 2), poll);
        expect(poll).not.toHaveBeenCalledWith(commandId);
        expect(await readCommand()).toEqual(terminal);
      } finally {
        waiting.resolve(null);
        await firstWorker;
      }
    }
    if (first === retirementReplay) {
      const readBinding = async () =>
        (
          await db
            .select()
            .from(executionIsolationBindings)
            .where(eq(executionIsolationBindings.id, bindingId))
        )[0];
      const workspace = and(
        eq(workspaces.runId, runId),
        eq(workspaces.executionHostId, host.id),
        eq(workspaces.executionWorkspaceId, envelope.payload.executionWorkspaceId),
      );
      const tryMarkWorkspaceRemoved = () =>
        db
          .update(workspaces)
          .set({ removedAt: new Date(), removalKind: "retention_gc" })
          .where(workspace);
      const [observedHost] = await db
        .select()
        .from(executionHosts)
        .where(eq(executionHosts.id, host.id));

      primeResolverForTests(observedHost);
      const completedCommand = await readCommand();
      const completedAt = completedCommand.completedAt;

      if (!completedAt) throw new Error("Expected a completed create command");

      const now = new Date(completedAt.getTime() + 8 * 86_400_000);
      const retirementDigest = "b".repeat(64);
      const hostRequestDigest = commandRequestDigest(envelope, null);
      const ack: CommandRetirementAck = {
        commandId,
        requestSha256: hostRequestDigest,
        phase: "completed",
        retiredAt: now.toISOString(),
        compacted: false,
      };
      const retirement: IsolationRetirement = {
        version: 1,
        owner: proof.owner,
        target: proof.target,
        policyDigest: proof.policyDigest,
        executionId: proof.executionId,
        reason: "scope_empty",
        evidenceDigest: retirementDigest,
        observedAt: new Date(now.getTime() - 1_000).toISOString(),
      };
      const retiredReceipt: CommandReceipt = {
        ...receipt,
        body: result,
        evidenceV2: {
          receiptVersion: 2,
          commandId,
          kind: "session.create",
          hostKey: host.hostKey,
          runId,
          assignmentId,
          assignmentEpoch: assignment.epoch,
          hostSessionId: null,
          requestSchema: "maister.command.request.v2",
          requestSha256: hostRequestDigest,
          phase: "completed",
          httpStatus: 201,
          receivedAt: receipt.receivedAt,
          terminal: {
            outcomeVersion: 2,
            status: "succeeded",
            eventId: randomUUID(),
            streamId,
            sequence: String(sequence),
            result,
            error: null,
          },
          isolationRetirement: retirement,
        },
      };
      const retainedEvidence = retiredReceipt.evidenceV2!;
      const getCommandReceipt = vi.fn(async (): Promise<CommandReceipt | null> => null);
      const retireCommand = vi.fn(async () => ack);
      const hosts = createExecutionHosts({
        db,
        transport: { ...fake.transport, getCommandReceipt, retireCommand },
      });
      const originalStore = { id: host.id, hostKey: host.hostKey, storeId };
      const compactPass = (at = now) =>
        retireEligibleCommands({
          db,
          hosts,
          now: at,
          after: { completedAt, id: "" },
        });

      try {
        await db.update(runs).set({ status: "Done" }).where(eq(runs.id, runId));
        await expect(db.transaction((tx) => foldSessionIsolationRetirement(tx, {
          commandId, host: { ...originalStore, storeId: randomUUID() }, receipt: retiredReceipt,
        }))).resolves.toBe("superseded");
        expect(await readBinding()).toMatchObject({ state: "applied" });

        // The scope identity alone cannot reverse an acknowledged host outcome.
        const rejectedAfterSuccess = normalizeCommandReceiptV2({
          ...retainedEvidence,
          phase: "rejected",
          httpStatus: 409,
          terminal: {
            ...retainedEvidence.terminal!,
            status: "failed",
            result: null,
            error: { code: "PRECONDITION", message: "contradictory late refusal" },
          },
        });
        await expect(db.transaction((tx) => foldSessionIsolationRetirement(tx, {
          commandId, host: originalStore, receipt: rejectedAfterSuccess, now,
        }))).resolves.toBe("held");
        expect(await readBinding()).toMatchObject({
          state: "held", holdReason: "proof_mismatch", physicalRetiredAt: null,
        });
        expect((await readRunIsolationProjection(db, runId)).slots[0]).toMatchObject({
          status: "verified", retirement: "held", action: "retry_verification",
        });
        expect(await readCommand()).toEqual(completedCommand);

        await expect(db.transaction((tx) => foldSessionIsolationRetirement(tx, {
          commandId,
          host: originalStore,
          receipt: {
            ...retiredReceipt,
            evidenceV2: {
              ...retainedEvidence,
              isolationRetirement: {
                ...retirement,
                observedAt: new Date(Date.parse(receipt.receivedAt) - 1).toISOString(),
              },
            },
          },
          now,
        }))).resolves.toBe("held");
        expect(await readBinding()).toMatchObject({
          state: "held", holdReason: "proof_mismatch", retirementDigest: null,
        });

        await expect(db.transaction((tx) => foldSessionIsolationRetirement(tx, {
          commandId, host: originalStore, receipt: null, now,
        }))).resolves.toBe("held");

        const held = await readBinding();
        expect(held).toMatchObject({
          state: "held", holdReason: "receipt_unavailable", nextRetryAt: null,
          retirementDigest: null, physicalRetiredAt: null, executionId: proof.executionId,
        });

        // A held native scope and a missing disposal receipt are separate guards.
        await expect(tryMarkWorkspaceRemoved()).rejects.toMatchObject({
          cause: { constraint: "isolation_binding_retirement_required" },
        });

        await compactPass();
        expect(getCommandReceipt).not.toHaveBeenCalled();
        expect(retireCommand).not.toHaveBeenCalled();
        expect(await readCommand()).toEqual(completedCommand);
        expect(await readBinding()).toEqual(held);

        const claimToken = randomUUID();
        await db
          .update(executionIsolationBindings)
          .set({ claimToken, claimExpiresAt: new Date(Date.now() + 60_000) })
          .where(eq(executionIsolationBindings.id, bindingId));
        const fold = (token: string) =>
          db.transaction((tx) => foldSessionIsolationRetirement(tx, {
            commandId, host: originalStore, receipt: retiredReceipt, claimToken: token, now,
          }));
        await expect(fold(randomUUID())).resolves.toBe("superseded");
        expect(await readBinding()).toMatchObject({ state: "held", claimToken });
        await expect(fold(claimToken)).resolves.toBe("retired");

        const physicallyRetired = await readBinding();
        expect(physicallyRetired).toMatchObject({
          state: "retired", retirementKind: "scope_empty", retirementDigest,
          physicalRetiredAt: new Date(retirement.observedAt), claimToken: null,
        });

        await expect(tryMarkWorkspaceRemoved()).rejects.toMatchObject({
          cause: { constraint: "addressed_workspace_disposal_receipt" },
        });
        const [workspaceAfterProbe] = await db
          .select({ removedAt: workspaces.removedAt })
          .from(workspaces)
          .where(workspace);
        const [runAfterDisposalRefusals] = await db
          .select({ status: runs.status })
          .from(runs)
          .where(eq(runs.id, runId));

        expect(workspaceAfterProbe?.removedAt).toBeNull();
        expect(runAfterDisposalRefusals?.status).toBe("Done");

        const unverified = await compactPass();

        expect(unverified.reasons.host_evidence_missing).toBe(1);
        expect(retireCommand).not.toHaveBeenCalled();
        expect(await readCommand()).toEqual(completedCommand);
        expect(await readBinding()).toEqual(physicallyRetired);

        getCommandReceipt.mockResolvedValueOnce({
          ...retiredReceipt,
          evidenceV2: {
            ...retainedEvidence,
            isolationRetirement: { ...retirement, evidenceDigest: "e".repeat(64) },
          },
        });
        const mismatch = await compactPass();
        expect(mismatch.reasons.host_refused).toBe(1);
        expect(retireCommand).not.toHaveBeenCalled();
        expect(await readBinding()).toEqual(physicallyRetired);

        getCommandReceipt.mockResolvedValue(retiredReceipt);
        retireCommand.mockResolvedValueOnce({
          ...ack,
          requestSha256: "c".repeat(64),
        });
        await compactPass();
        expect(await readCommand()).toEqual(completedCommand);
        expect(await readBinding()).toEqual(physicallyRetired);

        retireCommand.mockImplementationOnce(async () => {
          await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));
          return ack;
        });
        const changedOwner = await compactPass();
        expect(changedOwner.retired).toBe(0);
        expect(await readCommand()).toEqual(completedCommand);
        expect(await readBinding()).toEqual(physicallyRetired);
        await db.update(runs).set({ status: "Done" }).where(eq(runs.id, runId));

        // Interrupt the Web write after the host has retired its receipt.
        await database.pool.query(`
          CREATE FUNCTION fail_test_isolation_compaction() RETURNS trigger
          LANGUAGE plpgsql AS $$
          BEGIN
            RAISE check_violation USING CONSTRAINT = 'test_isolation_compaction_fault';
          END $$;
          CREATE TRIGGER fail_test_isolation_compaction
            BEFORE UPDATE OF compacted_at ON execution_isolation_bindings
            FOR EACH ROW EXECUTE FUNCTION fail_test_isolation_compaction();
        `);
        try {
          retireCommand.mockResolvedValueOnce({ ...ack, compacted: true });
          const pass = await compactPass();

          expect(pass.reasons.manager_compaction_failed).toBe(1);
          expect(await readCommand()).toEqual(completedCommand);
          expect(await readBinding()).toEqual(physicallyRetired);
        } finally {
          await database.pool.query(`
            DROP TRIGGER fail_test_isolation_compaction ON execution_isolation_bindings;
            DROP FUNCTION fail_test_isolation_compaction();
          `);
        }

        getCommandReceipt.mockResolvedValue({
          ...retiredReceipt,
          evidenceV2: {
            ...retainedEvidence,
            terminal: { ...retainedEvidence.terminal!, result: { retired: true } },
          },
        });
        await compactPass();
        expect(await readCommand()).toEqual({
          ...completedCommand,
          retiredAt: now,
          updatedAt: now,
          createIntent: null,
          requestCanonicalJson: null,
          receiptEvidence: null,
          payload: {},
          result: null,
          lastError: null,
        });
        expect(await readBinding()).toEqual({
          ...physicallyRetired,
          isolationIntent: null,
          compactedAt: now,
        });
        expect(retireCommand).toHaveBeenCalledTimes(4);
        expect(retireCommand).toHaveBeenLastCalledWith(commandId, {
          expectedRequestSha256: hostRequestDigest,
          expectedPhase: "completed",
          assignmentEpoch: assignment.epoch,
        });

        const compacted = await readBinding();

        await compactPass(new Date(now.getTime() + 1_000));
        expect(retireCommand).toHaveBeenCalledTimes(4);
        expect(await readBinding()).toEqual(compacted);

        await event(sequence++, sessionId, proof);
        await projectCanonicalSessionLifecycle({ db, runId });
        expect(await incarnation(sessionId)).toEqual(active);
        expect(await readBinding()).toEqual(compacted);
      } finally {
        resetResolverForTests();
      }
    }
  },
  60_000,
);

it("M7 claims Crashed Runs and filters ownerKind='acp_session' in claimTerminalIsolationDue", async () => {
  const createdAt = new Date();
  const {
    runId,
    commandId,
    host,
    bootId,
    authorityDigest,
    assignment,
    assignmentId,
    isolationIntent,
    command,
    bindingId,
    policyDigest,
  } = await seedProtectedCreate(storeId, createdAt);
  const sessionId = randomUUID();
  const proof: IsolationApplied = {
    version: 1,
    owner: isolationIntent.owner,
    target: isolationIntent.target,
    policyDigest,
    authorityDigest,
    hostSessionId: sessionId,
    executionId: randomUUID(),
    driver: "darwin_seatbelt",
    class: "isolated",
    appliedAt: createdAt.toISOString(),
  };

  await db.transaction((tx) =>
    applyCreateAck(tx as unknown as Db, {
      commandId,
      runId,
      assignmentId,
      sessionName: "default",
      nodeAttemptId: null,
      result: {
        sessionId,
        acpSessionId: "fixture-acp",
        steeringSupported: false,
        isolationApplied: proof,
      },
    }),
  );
  await db
    .update(executionCommands)
    .set({ state: "succeeded", completedAt: createdAt })
    .where(eq(executionCommands.id, commandId));
  await db
    .update(runSessionIncarnations)
    .set({ state: "active" })
    .where(eq(runSessionIncarnations.hostSessionId, sessionId));

  // Transition Run to Crashed (assignment remains active, incarnation remains active, nextRetryAt is null).
  await db.update(runs).set({ status: "Crashed" }).where(eq(runs.id, runId));

  // Seed a due workspace_command binding on the same (host, store) to verify claimTerminalIsolationDue skips it.
  const wsProject = await seedProjectRow(database.db);
  await db
    .update(projects)
    .set({ isolationRevision: 1n, isolationPolicy: { required: true } })
    .where(eq(projects.id, wsProject.id));
  const wsRunId = randomUUID();
  const wsCommandId = randomUUID();
  const wsBindingId = randomUUID();
  const wsHandle = `ws_${randomUUID().replaceAll("-", "")}`;
  const wsPolicy = { ...isolationIntent.policy, workspace: "worktree" as const };
  const wsPolicyDigest = isolationPolicyDigest(wsPolicy);

  const wsDecision = {
    version: 1 as const,
    slot: "workspace_command",
    runnerId: null,
    required: true,
    policy: wsPolicy,
    policyDigest: wsPolicyDigest,
    sourceRevisions: {
      platform: 0,
      project: { id: wsProject.id, revision: 1 },
      runner: null,
      authorityDigest,
    },
  };

  await db.insert(runs).values({
    id: wsRunId,
    projectId: wsProject.id,
    runKind: "flow",
    flowVersion: "fixture",
    flowRevision: "fixture",
    status: "Pending",
    isolationCaptureVersion: 1,
    isolationDecisions: {
      slots: [{ ...wsDecision, slot: "default" }],
      workspace: wsDecision,
    },
  });
  const wsAssignment = await db.transaction((tx) =>
    mintAssignment(tx as unknown as Db, {
      runId: wsRunId,
      hostId: host.id,
      reason: "launch",
    }),
  );
  const wsRowId = randomUUID();

  await db
    .update(executionAssignments)
    .set({ executionWorkspaceId: wsHandle })
    .where(eq(executionAssignments.id, wsAssignment.id));
  await db.insert(workspaces).values({
    id: wsRowId,
    runId: wsRunId,
    projectId: wsProject.id,
    branch: "fixture",
    ownershipKind: "host_owned",
    executionHostId: host.id,
    executionWorkspaceId: wsHandle,
    preparationAssignmentId: wsAssignment.id,
    workspaceGeneration: 1,
    workspaceInputDigest: authorityDigest,
  });
  await db.insert(executionCommands).values({
    id: randomUUID(),
    runId: wsRunId,
    executionAssignmentId: wsAssignment.id,
    executionHostId: host.id,
    assignmentEpoch: wsAssignment.epoch,
    kind: "workspace.materialize",
    targetSessionId: wsHandle,
    state: "succeeded",
    maxAttempts: 3,
    completedAt: createdAt,
    payload: { generation: 1, manifestDigest: authorityDigest, objects: [] },
    result: { generation: 1, inputGeneration: 1, manifestDigest: authorityDigest },
  });
  await db
    .update(workspaces)
    .set({ workspaceMaterializationGeneration: 1 })
    .where(eq(workspaces.id, wsRowId));
  await db.update(runs).set({ status: "Running" }).where(eq(runs.id, wsRunId));

  const wsRequestDigest = workspaceCommandRequestDigest(
    {
      workspaceProtocol: 1,
      command: {
        id: wsCommandId,
        kind: "workspace.run",
        issuedAt: createdAt.toISOString(),
      },
      owner: {
        kind: "assignment",
        hostKey: host.hostKey,
        runId: wsRunId,
        assignmentId: wsAssignment.id,
        assignmentEpoch: wsAssignment.epoch,
      },
      payload: {
        generation: 1,
        workload: "cli",
        declarationId: "fixture:cli",
        inputGeneration: 1,
        inputDigest: authorityDigest,
        isolationIntent: {
          ...isolationIntent,
          policy: wsPolicy,
          policyDigest: wsPolicyDigest,
          owner: {
            kind: "workspace_command",
            commandId: wsCommandId,
            runId: wsRunId,
            assignmentId: wsAssignment.id,
            assignmentEpoch: wsAssignment.epoch,
          },
          target: {
            ...isolationIntent.target,
            workspace: { id: wsHandle, generation: 1 },
          },
        },
      },
    },
    {
      operationId: WORKSPACE_RUN_OPERATION,
      target: { kind: "workspace", handle: wsHandle, generation: 1 },
    },
  );

  await db.transaction(async (tx) => {
    await tx.insert(executionCommands).values({
      id: wsCommandId,
      runId: wsRunId,
      executionAssignmentId: wsAssignment.id,
      executionHostId: host.id,
      assignmentEpoch: wsAssignment.epoch,
      kind: "workspace.run",
      targetSessionId: wsHandle,
      state: "failed",
      attempts: 1,
      maxAttempts: 3,
      createdAt,
      completedAt: createdAt,
      lastError: { code: "PRECONDITION", reason: "fixture_failed" },
      payload: {
        generation: 1,
        workload: "cli",
        declarationId: "fixture:cli",
        inputGeneration: 1,
        inputDigest: authorityDigest,
        isolationIntent: {
          ...isolationIntent,
          policy: wsPolicy,
          policyDigest: wsPolicyDigest,
          owner: {
            kind: "workspace_command",
            commandId: wsCommandId,
            runId: wsRunId,
            assignmentId: wsAssignment.id,
            assignmentEpoch: wsAssignment.epoch,
          },
          target: {
            ...isolationIntent.target,
            workspace: { id: wsHandle, generation: 1 },
          },
        },
      },
    });
    // Insert pending first (guard_isolation_binding requires new bindings start pending), then move to held.
    await tx.insert(executionIsolationBindings).values({
      id: wsBindingId,
      ownerKind: "workspace_command",
      commandId: wsCommandId,
      runId: wsRunId,
      assignmentId: wsAssignment.id,
      assignmentEpoch: wsAssignment.epoch,
      executionHostId: host.id,
      hostKey: host.hostKey,
      hostStoreId: storeId,
      hostBootId: bootId,
      capabilityDigest: isolationIntent.target.capabilityDigest,
      workspaceHandle: wsHandle,
      workspaceGeneration: 1,
      policyDigest: wsPolicyDigest,
      authorityDigest,
      requestDigest: wsRequestDigest,
      isolationIntent: {
        ...isolationIntent,
        policy: wsPolicy,
        policyDigest: wsPolicyDigest,
        owner: {
          kind: "workspace_command",
          commandId: wsCommandId,
          runId: wsRunId,
          assignmentId: wsAssignment.id,
          assignmentEpoch: wsAssignment.epoch,
        },
        target: {
          ...isolationIntent.target,
          workspace: { id: wsHandle, generation: 1 },
        },
      },
      state: "pending",
      retryDeadlineAt: new Date(createdAt.getTime() + 60_000),
    });
    await tx
      .update(executionIsolationBindings)
      .set({
        state: "held",
        holdReason: "receipt_unavailable",
        nextRetryAt: new Date(createdAt.getTime() - 1_000),
      })
      .where(eq(executionIsolationBindings.id, wsBindingId));
  });
  await db.update(runs).set({ status: "Crashed" }).where(eq(runs.id, wsRunId));

  const claims = await claimTerminalIsolationRetirements(db, createdAt);

  expect(claims.receiptClaims.map((claim) => claim.bindingId)).toContain(
    bindingId,
  );
  expect(claims.receiptClaims.map((claim) => claim.bindingId)).not.toContain(
    wsBindingId,
  );
  const [wsBindingAfter] = await db
    .select()
    .from(executionIsolationBindings)
    .where(eq(executionIsolationBindings.id, wsBindingId));

  expect(wsBindingAfter.claimToken).toBeNull();
  void assignment;
  void command;
}, 60_000);

it("M7 allows delayed session.created projection to advance an already-applied binding past intent.expiresAt", async () => {
  const createdAt = new Date();
  const {
    runId,
    commandId,
    host,
    bootId,
    expiresAt,
    authorityDigest,
    assignment,
    assignmentId,
    isolationIntent,
    policyDigest,
  } = await seedProtectedCreate(storeId, createdAt);
  const sessionId = randomUUID();
  const proof: IsolationApplied = {
    version: 1,
    owner: isolationIntent.owner,
    target: isolationIntent.target,
    policyDigest,
    authorityDigest,
    hostSessionId: sessionId,
    executionId: randomUUID(),
    driver: "darwin_seatbelt",
    class: "isolated",
    appliedAt: createdAt.toISOString(),
  };

  // Direct ACK succeeds before intent.expiresAt, creating incarnation in 'created' and binding in 'applied'.
  await expect(
    db.transaction((tx) =>
      applyCreateAck(tx as unknown as Db, {
        commandId,
        runId,
        assignmentId,
        sessionName: "default",
        nodeAttemptId: null,
        result: {
          sessionId,
          acpSessionId: "fixture-acp",
          steeringSupported: false,
          isolationApplied: proof,
        },
      }),
    ),
  ).resolves.toBe("applied");

  expect(await incarnation(sessionId)).toMatchObject({ state: "created" });

  // Advance clock past intent.expiresAt and project delayed session.created event.
  const nowSpy = vi
    .spyOn(Date, "now")
    .mockReturnValue(expiresAt.getTime() + 60_000);

  try {
    const delayedEvent = await ingestRuntimeEvent({
      db,
      executionHostId: host.id,
      envelope: {
        envelopeVersion: 1,
        eventId: randomUUID(),
        hostKey: host.hostKey,
        hostBootId: bootId,
        streamId,
        sequence: "0",
        runId,
        assignmentId,
        assignmentEpoch: assignment.epoch,
        hostSessionId: sessionId,
        eventType: "session.created",
        occurredAt: createdAt.toISOString(),
        payloadSchema: "maister.session.created.v2",
        payload: {
          createdByCommandId: commandId,
          adapter: "codex",
          sessionName: "default",
          acpSessionId: "fixture-acp",
          steeringSupported: false,
          isolationApplied: proof,
        },
      },
    });

    await expect(
      projectCanonicalSessionLifecycle({ db, runId }),
    ).resolves.toMatchObject({ poisoned: false });

    expect(await incarnation(sessionId)).toMatchObject({
      state: "active",
      acpSessionId: "fixture-acp",
      hostBootId: bootId,
    });
    const [storedEvent] = await db
      .select()
      .from(executionEvents)
      .where(eq(executionEvents.id, delayedEvent.eventId));

    expect(storedEvent.runSessionIncarnationId).not.toBeNull();
  } finally {
    nowSpy.mockRestore();
  }
}, 60_000);

it("R4-10(b): compacts manager-proven unsent terminal protected session.create locally without host RPCs", async () => {
  const createdAt = new Date("2026-11-01T00:00:00.000Z");
  const { runId, commandId, bindingId, host, command } =
    await seedProtectedCreate(storeId, createdAt);
  const completedAt = new Date("2026-11-01T00:01:00.000Z");
  const observedAt = new Date("2026-11-01T00:01:01.000Z");
  const requestDigest = command.createIntent!.requestSha256;
  const noStartDigest = workspaceEvidenceDigest({
    protocol: "web-session-no-start.v1",
    bindingId,
    requestDigest,
    attempts: 0,
    observedAt: observedAt.toISOString(),
  });

  await db.transaction(async (tx) => {
    await tx
      .update(executionCommands)
      .set({
        state: "fenced",
        transportState: "not_sent",
        attempts: 0,
        acceptedAt: null,
        completedAt,
        lastError: {
          code: "CONFLICT",
          message: "fenced before wire",
          details: { reason: "assignment_fenced", transport: "not_sent" },
        },
      })
      .where(eq(executionCommands.id, commandId));
    await tx
      .update(executionIsolationBindings)
      .set({
        state: "retired",
        retirementKind: "no_start",
        executionId: null,
        appliedAt: null,
        physicalRetiredAt: observedAt,
        retirementDigest: noStartDigest,
      })
      .where(eq(executionIsolationBindings.id, bindingId));
    await tx.update(runs).set({ status: "Done" }).where(eq(runs.id, runId));
  });

  const getCommandReceipt = vi.fn(async () => {
    throw new Error("should not call host getCommandReceipt for unsent command");
  });
  const retireCommand = vi.fn(async () => {
    throw new Error("should not call host retireCommand for unsent command");
  });
  const fake = createFakeExecutionHost();
  const hosts = createExecutionHosts({
    db,
    transport: { ...fake.transport, getCommandReceipt, retireCommand },
  });
  const now = new Date("2026-12-01T00:00:00.000Z");
  const [observedHost] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, host.id));

  primeResolverForTests(observedHost);
  try {
    await retireEligibleCommands({
      db,
      hosts,
      now,
      after: { completedAt: new Date(completedAt.getTime() - 1_000), id: "" },
    });

    expect(getCommandReceipt).not.toHaveBeenCalled();
    expect(retireCommand).not.toHaveBeenCalled();

    const [compactedCmd] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, commandId));
    const [compactedBinding] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, bindingId));

    expect(compactedCmd).toMatchObject({
      retiredAt: now,
      createIntent: null,
      requestCanonicalJson: null,
      receiptEvidence: null,
      lastError: null,
      payload: {},
    });
    expect(compactedBinding).toMatchObject({
      state: "retired",
      retirementKind: "no_start",
      isolationIntent: null,
      compactedAt: now,
    });
  } finally {
    resetResolverForTests();
  }
}, 60_000);

it("R4-10(c): compacts protected workspace.run via workspace retirement, guards live payload mutation, and recovers after a crash between supervisor retirement and Postgres commit", async () => {
  const createdAt = new Date("2026-11-02T00:00:00.000Z");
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
  const {
    runId,
    host,
    bootId,
    assignment,
    assignmentId,
    envelope,
    authorityDigest,
    capability,
  } = await seedProtectedCreate(storeId, createdAt, {
    workspacePolicy: wsPolicy,
  });
  const handle = envelope.payload.executionWorkspaceId;
  const wsCmdId = randomUUID();
  const wsBindingId = randomUUID();
  const wsCompletedAt = new Date("2026-11-02T00:02:00.000Z");
  const wsRetiredAt = new Date("2026-11-02T00:02:05.000Z");
  const wsExpiresAt = new Date(createdAt.getTime() + 60_000);
  const answerObjectId = randomUUID();
  const wsCapabilityDigest = isolationCapabilityDigest(capability);
  const wsIntent: IsolationIntent = {
    version: 1,
    policyDigest: wsPolicyDigest,
    authorityDigest,
    policy: wsPolicy,
    expiresAt: wsExpiresAt.toISOString(),
    owner: {
      kind: "workspace_command",
      commandId: wsCmdId,
      runId,
      assignmentId,
      assignmentEpoch: assignment.epoch,
    },
    target: {
      hostKey: host.hostKey,
      storeId,
      bootId,
      capabilityDigest: wsCapabilityDigest,
      workspace: { id: handle, generation: 1 },
    },
  };
  const wsPayload = {
    generation: 1,
    workload: "cli" as const,
    declarationId: "fixture:cli",
    inputGeneration: 1,
    inputDigest: authorityDigest,
    answerFiles: [
      { alias: "ANS_1", objectId: answerObjectId, sha256: "d".repeat(64) },
    ],
    isolationIntent: wsIntent,
  };
  const wsTarget = {
    operationId: WORKSPACE_RUN_OPERATION,
    target: { kind: "workspace", handle, generation: 1 },
  } as const;
  const wsRequestSha256 = workspaceCommandRequestDigest(
    {
      workspaceProtocol: 1,
      command: {
        id: wsCmdId,
        kind: "workspace.run",
        issuedAt: createdAt.toISOString(),
      },
      owner: {
        kind: "assignment",
        hostKey: host.hostKey,
        runId,
        assignmentId,
        assignmentEpoch: assignment.epoch,
      },
      payload: wsPayload,
    },
    wsTarget,
  );
  const wsExecId = randomUUID();
  const retirementDigest = "e".repeat(64);
  const isolationRetirement: IsolationRetirement = {
    version: 1,
    owner: wsIntent.owner,
    target: wsIntent.target,
    policyDigest: wsPolicyDigest,
    executionId: wsExecId,
    reason: "scope_empty",
    evidenceDigest: retirementDigest,
    observedAt: wsRetiredAt.toISOString(),
  };

  await db.transaction(async (tx) => {
    await tx.insert(executionCommands).values({
      id: wsCmdId,
      runId,
      executionAssignmentId: assignmentId,
      executionHostId: host.id,
      assignmentEpoch: assignment.epoch,
      kind: "workspace.run",
      targetSessionId: handle,
      state: "succeeded",
      attempts: 1,
      maxAttempts: 3,
      createdAt,
      completedAt: wsCompletedAt,
      payload: wsPayload,
    });
    await tx.insert(executionIsolationBindings).values({
      id: wsBindingId,
      ownerKind: "workspace_command",
      commandId: wsCmdId,
      runId,
      assignmentId,
      assignmentEpoch: assignment.epoch,
      executionHostId: host.id,
      hostKey: host.hostKey,
      hostStoreId: storeId,
      hostBootId: bootId,
      capabilityDigest: wsCapabilityDigest,
      workspaceHandle: handle,
      workspaceGeneration: 1,
      policyDigest: wsPolicyDigest,
      authorityDigest,
      requestDigest: wsRequestSha256,
      isolationIntent: wsIntent as never,
      state: "pending",
      retryDeadlineAt: new Date(createdAt.getTime() + 60_000),
    });
    await tx
      .update(executionIsolationBindings)
      .set({
        state: "applied",
        executionId: wsExecId,
        driver: "darwin_seatbelt",
        appliedDigest: "c".repeat(64),
        appliedAt: createdAt,
      })
      .where(eq(executionIsolationBindings.id, wsBindingId));
    await tx
      .update(executionIsolationBindings)
      .set({
        state: "retired",
        retirementKind: "scope_empty",
        physicalRetiredAt: wsRetiredAt,
        retirementDigest,
      })
      .where(eq(executionIsolationBindings.id, wsBindingId));
    await tx.update(runs).set({ status: "Done" }).where(eq(runs.id, runId));
  });

  // Trigger guard MUST still reject unauthorized live payload mutation on workspace.run.
  await expect(
    database.pool.query(
      `UPDATE execution_commands SET payload = '{}'::jsonb WHERE id = $1`,
      [wsCmdId],
    ),
  ).rejects.toMatchObject({
    constraint: "workspace_prepare_command_immutable",
  });

  const now = new Date("2026-12-02T00:00:00.000Z");
  const ack: CommandRetirementAck = {
    commandId: wsCmdId,
    requestSha256: wsRequestSha256,
    phase: "completed",
    retiredAt: now.toISOString(),
    compacted: true,
  };
  let hostRetired = false;
  const retireCommand = vi.fn(async (_id, _proof, _options) => {
    const compacted = !hostRetired;

    hostRetired = true;

    return { ...ack, compacted };
  });
  const fake = createFakeExecutionHost();
  const transport: ExecutionHostTransport = {
    ...fake.transport,
    retireCommand,
  };

  registerWorkspaceRetirementReceiptReader(transport, async (id) => {
    if (id !== wsCmdId) return null;
    if (hostRetired) {
      return {
        commandId: wsCmdId,
        requestSha256: wsRequestSha256,
        operationId: WORKSPACE_RUN_OPERATION,
        target: wsTarget.target,
        owner: {
          kind: "assignment",
          hostKey: host.hostKey,
          runId,
          assignmentId,
          assignmentEpoch: assignment.epoch,
        },
        isolationRetirement,
        phase: "completed",
        streamId: randomUUID(),
        eventId: randomUUID(),
        retired: true,
      };
    }

    return {
      commandId: wsCmdId,
      requestSha256: wsRequestSha256,
      operationId: WORKSPACE_RUN_OPERATION,
      target: wsTarget.target,
      owner: {
        kind: "assignment",
        hostKey: host.hostKey,
        runId,
        assignmentId,
        assignmentEpoch: assignment.epoch,
      },
      isolationRetirement,
      phase: "completed",
      streamId: randomUUID(),
      eventId: randomUUID(),
      outcomeSha256: workspaceEvidenceDigest({ ok: true }),
      result: { generation: 1, exitCode: 0, quiescence: "proved" },
    } as never;
  });

  const hosts = createExecutionHosts({ db, transport });
  const compactPass = () =>
    retireEligibleCommands({
      db,
      hosts,
      now,
      after: { completedAt: new Date(wsCompletedAt.getTime() - 1_000), id: "" },
    });

  const [observedHost] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, host.id));

  primeResolverForTests(observedHost);
  try {
    // 1. Simulate a crash between supervisor retirement and Postgres commit.
    await database.pool.query(`
      CREATE OR REPLACE FUNCTION fail_test_ws_compaction() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id = '${wsBindingId}' AND NEW.compacted_at IS NOT NULL THEN
          RAISE EXCEPTION 'simulated crash before postgres commit';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER fail_test_ws_compaction BEFORE UPDATE ON execution_isolation_bindings
      FOR EACH ROW EXECUTE FUNCTION fail_test_ws_compaction();
    `);
    try {
      const firstPass = await compactPass();

      expect(firstPass.reasons.manager_compaction_failed).toBe(1);
      expect(hostRetired).toBe(true);
      expect(retireCommand).toHaveBeenCalledWith(
        wsCmdId,
        {
          expectedRequestSha256: wsRequestSha256,
          expectedPhase: "completed",
          assignmentEpoch: assignment.epoch,
        },
        { family: "workspace" },
      );
      const [uncompactedCmd] = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, wsCmdId));

      expect(uncompactedCmd.retiredAt).toBeNull();
    } finally {
      await database.pool.query(`
        DROP TRIGGER fail_test_ws_compaction ON execution_isolation_bindings;
        DROP FUNCTION fail_test_ws_compaction();
      `);
    }

    // 2. Retry against the supervisor's { retired: true } tombstone completes Postgres compaction
    //    while preserving deliveredResourceDigests and clearing isolationIntent.
    const secondPass = await compactPass();

    expect(secondPass.retired).toBeGreaterThanOrEqual(1);
    const [compactedCmd] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, wsCmdId));
    const [compactedBinding] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, wsBindingId));

    expect(compactedCmd.retiredAt).toEqual(now);
    expect(compactedCmd.payload).not.toHaveProperty("isolationIntent");
    expect(
      (compactedCmd.payload as { deliveredResourceDigests?: string[] })
        .deliveredResourceDigests,
    ).toHaveLength(1);
    expect(compactedBinding).toMatchObject({
      state: "retired",
      retirementKind: "scope_empty",
      isolationIntent: null,
      compactedAt: now,
    });
  } finally {
    resetResolverForTests();
  }
}, 60_000);
