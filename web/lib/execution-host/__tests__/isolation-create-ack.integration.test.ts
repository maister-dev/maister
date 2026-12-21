import type { Db } from "@/lib/execution-host/db";
import type { CommandRetirementAck } from "@/lib/execution-host/contracts";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { commandRequestDigest } from "../../../../supervisor/src/command-receipts";
import type { CommandReceiptV2 } from "../../../../runtime/command-evidence";
import {
  isolationCapabilityDigest,
  type IsolationApplied,
  type IsolationCapability,
  type IsolationIntent,
} from "../../../../runtime/execution-isolation";
import {
  isolationPolicyDigest,
  type EffectiveIsolationPolicy,
} from "../../../../runtime/isolation-access-policy";
import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";

import {
  executionCommands,
  executionAssignments,
  executionEvents,
  executionHosts,
  executionIsolationBindings,
  platformRuntimeSettings,
  projects,
  runs,
  runSessionIncarnations,
  scratchRuns,
  users,
  workspaces,
} from "@/lib/db/schema";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { seedNodePromptOwner } from "@/test-support/prompt-owner-fixture";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { applyCreateAck } from "@/lib/execution-host/create-ack";
import {
  readCreateIntent,
  storeCreateIntent,
} from "@/lib/execution-host/create-intent";
import { deliverCommand } from "@/lib/execution-host/deliverer";
import { ingestRuntimeEvent } from "@/lib/execution-host/events/ingest";
import { projectCanonicalSessionLifecycle } from "@/lib/execution-host/events/lifecycle-projector";
import { redactPayload } from "@/lib/execution-host/redact";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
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
import {
  seedLocalHost,
  seedProjectRow,
} from "@/test-support/execution-host-seed";
import { createFakeExecutionHost } from "@/test-support/fake-execution-host";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let db: Db;
let hostId: string;
const streamId = randomUUID();
const storeId = randomUUID();
let sequence = 0;

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "isolation_create_ack",
  });
  await declareCurrentTestDatabaseWriter(database);
  db = database.db as unknown as Db;
  hostId = (await seedLocalHost(database.db)).id;
}, 180_000);

afterAll(async () => {
  await database?.stop();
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

it.each(["event", "direct ACK", "retained receipt", "retirement replay", "late receipt", "new boot", "follow-up delivery"])(
  "IT-EDGE-ISO-15 only grants a current protected incarnation through %s",
  async (first) => {
    const runId = randomUUID();
    const userId = randomUUID();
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
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + 60_000);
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
            storeId,
            bootId,
            observedAt: createdAt.toISOString(),
          },
        },
      })
      .where(eq(executionHosts.id, host.id));
    await db
      .insert(users)
      .values({ id: userId, email: `${userId}@fixture.test` });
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
        workspace: null,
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
        storeId,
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

      if (!bindingId)
        throw new Error("Expected a protected create reservation");

      return { command, bindingId };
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
            isolationApplied,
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
    const wrongSessionId = randomUUID();
    const wrongEvent = await event(sequence, wrongSessionId, proof);

    expect(wrongEvent.contiguousThrough).toBe(String(sequence++));

    await projectCanonicalSessionLifecycle({ db, runId });
    expect(await incarnation(wrongSessionId)).toBeUndefined();
    const [retainedEvent] = await db
      .select()
      .from(executionEvents)
      .where(eq(executionEvents.id, wrongEvent.eventId));

    expect(retainedEvent.runSessionIncarnationId).toBeNull();

    const fake = createFakeExecutionHost({ hostKey: host.hostKey });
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

    await recover({ ...result, sessionId: wrongSessionId });
    expect((await readCommand()).state).toBe("queued");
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
    if (first === "retirement replay") {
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
    if (first === "retained receipt" || first === "follow-up delivery")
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
    expect((await incarnation(sessionId)).id).toBe(active.id);
    expect(await incarnation(wrongSessionId)).toBeUndefined();
    if (first === "retirement replay") {
      const readBinding = async () =>
        (
          await db
            .select()
            .from(executionIsolationBindings)
            .where(eq(executionIsolationBindings.id, bindingId))
        )[0];
      const [observedHost] = await db
        .select()
        .from(executionHosts)
        .where(eq(executionHosts.id, host.id));

      primeResolverForTests(observedHost);
      const completedCommand = await readCommand();
      const now = new Date(
        completedCommand.completedAt!.getTime() + 8 * 86_400_000,
      );
      const retirementDigest = "b".repeat(64);
      const hostRequestDigest = commandRequestDigest(envelope, null);
      const ack: CommandRetirementAck = {
        commandId,
        requestSha256: hostRequestDigest,
        phase: "completed",
        retiredAt: now.toISOString(),
        compacted: false,
      };
      const retireCommand = vi.fn(async () => ack);
      const hosts = createExecutionHosts({
        db,
        transport: { ...fake.transport, retireCommand },
      });

      try {
        await db.update(runs).set({ status: "Done" }).where(eq(runs.id, runId));
        await db
          .update(executionIsolationBindings)
          .set({ state: "held", holdReason: "scope_unverified" })
          .where(eq(executionIsolationBindings.id, bindingId));

        const held = await readBinding();

        await retireEligibleCommands({ db, hosts, now });
        expect(await readCommand()).toEqual(completedCommand);
        expect(await readBinding()).toEqual(held);

        await db
          .update(executionIsolationBindings)
          .set({
            state: "retired",
            holdReason: null,
            physicalRetiredAt: new Date(now.getTime() - 1_000),
            retirementKind: "scope_empty",
            retirementDigest,
            nextRetryAt: null,
          })
          .where(eq(executionIsolationBindings.id, bindingId));

        const physicallyRetired = await readBinding();

        retireCommand.mockResolvedValueOnce({
          ...ack,
          requestSha256: "c".repeat(64),
        });
        await retireEligibleCommands({ db, hosts, now });
        expect(await readCommand()).toEqual(completedCommand);
        expect(await readBinding()).toEqual(physicallyRetired);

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
          const pass = await retireEligibleCommands({ db, hosts, now });

          expect(pass.reasons.manager_compaction_failed).toBe(1);
          expect(await readCommand()).toEqual(completedCommand);
          expect(await readBinding()).toEqual(physicallyRetired);
        } finally {
          await database.pool.query(`
            DROP TRIGGER fail_test_isolation_compaction ON execution_isolation_bindings;
            DROP FUNCTION fail_test_isolation_compaction();
          `);
        }

        await retireEligibleCommands({ db, hosts, now });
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
        expect(retireCommand).toHaveBeenCalledTimes(3);
        expect(retireCommand).toHaveBeenLastCalledWith(commandId, {
          expectedRequestSha256: hostRequestDigest,
          expectedPhase: "completed",
          assignmentEpoch: assignment.epoch,
        });

        const compacted = await readBinding();

        await retireEligibleCommands({
          db,
          hosts,
          now: new Date(now.getTime() + 1_000),
        });
        expect(retireCommand).toHaveBeenCalledTimes(3);
        expect(await readBinding()).toEqual(compacted);

        await event(sequence++, sessionId, proof);
        await projectCanonicalSessionLifecycle({ db, runId });
        expect(await incarnation(sessionId)).toEqual(active);
        expect(await readBinding()).toEqual(compacted);
      } finally {
        resetResolverForTests();
      }
    }
    if (first === "follow-up delivery") {
      const [observedHost] = await db
        .select()
        .from(executionHosts)
        .where(eq(executionHosts.id, host.id));
      primeResolverForTests(observedHost);
      const startPrompt = vi.fn<typeof fake.transport.startPrompt>(
        async (_sessionId, request) => ({
          commandId: request.command.id,
          state: "accepted",
        }),
      );
      const deliverInput = vi.fn<typeof fake.transport.deliverInput>(
        async () => ({ ok: true, replayed: false }),
      );
      const steer = vi.fn<typeof fake.transport.steer>(
        async (_sessionId, request) => ({
          outcome: "injected",
          parentCommandId: request.payload.parentCommandId,
          latencyMs: 0,
          replayed: false,
        }),
      );
      const hosts = createExecutionHosts({
        db,
        transport: { ...fake.transport, startPrompt, deliverInput, steer },
      });
      const expectedBinding = {
        version: 1,
        createCommandId: commandId,
        executionId: proof.executionId,
        policyDigest,
      };

      try {
        const client = await hosts.forAssignment(assignment);
        const admitOwner = await seedNodePromptOwner(db, client, sessionId);
        const prompt = { stepId: "s1", prompt: "protected follow-up" };
        const promptHandle = await client.prompt(sessionId, prompt, { admitOwner });
        const promptSent = startPrompt.mock.calls[0][1];

        expect(promptSent.payload).toMatchObject({ isolationBinding: expectedBinding });
        const readEffect = async (id: string) =>
          (
            await db.select().from(executionCommands)
              .where(eq(executionCommands.id, id))
          )[0];
        const promptRow = await readEffect(promptHandle.commandId);

        expect(promptRow.requestSha256).toBe(commandRequestDigest(promptSent, sessionId));
        expect(promptRow.payload).not.toHaveProperty("isolationBinding");
        await expect(client.prompt(sessionId, prompt, { admitOwner })).resolves.toEqual(promptHandle);
        expect(startPrompt).toHaveBeenCalledTimes(1);

        const preparedSteer = await db.transaction((tx) =>
          client.prepareSteer(tx as unknown as Db, sessionId, {
            parentCommandId: promptHandle.commandId,
            contentBlocks: [{ type: "text", text: "steer the fixture" }],
          }),
        );

        await preparedSteer.deliver();
        expect(steer.mock.calls[0][1].payload).toMatchObject({
          isolationBinding: expectedBinding,
        });
        expect((await readEffect(preparedSteer.commandId)).payload)
          .not.toHaveProperty("isolationBinding");

        const permission = {
          kind: "permission", action: "select", requestId: "request", optionId: "option",
        } as const;
        const prepared = await db.transaction((tx) =>
          client.prepareInput(tx as unknown as Db, sessionId, permission),
        );
        const reopened = await hosts.forAssignment(assignment);
        const replay = await db.transaction((tx) =>
          reopened.reattachPermissionInput(tx as unknown as Db, prepared.commandId, sessionId, permission),
        );

        await replay.deliver();
        expect(deliverInput.mock.calls[0][1].payload).toMatchObject({
          isolationBinding: expectedBinding,
        });
        const inputRow = await readEffect(prepared.commandId);

        expect(inputRow.payload).not.toHaveProperty("isolationBinding");
        expect(inputRow.payload.isolationRequestDigest).toBe(
          commandRequestDigest(deliverInput.mock.calls[0][1], sessionId),
        );

        await expect(
          reopened.deliverInput(randomUUID(), permission),
        ).rejects.toMatchObject({
          details: { reason: "isolation_unavailable", transport: "not_sent" },
        });
        const changed = await db.transaction((tx) =>
          reopened.prepareInput(tx as unknown as Db, sessionId, permission),
        );
        const changedRow = await readEffect(changed.commandId);

        await db.update(executionCommands).set({
          payload: { ...changedRow.payload, isolationRequestDigest: "e".repeat(64) },
        }).where(eq(executionCommands.id, changed.commandId));
        await expect(
          db.transaction((tx) =>
            reopened.reattachPermissionInput(
              tx as unknown as Db, changed.commandId, sessionId, permission,
            ),
          ),
        ).rejects.toMatchObject({
          details: { reason: "isolation_unavailable", transport: "not_sent" },
        });
        expect(await readEffect(changed.commandId)).toMatchObject({
          state: "queued", attempts: 0,
        });

        const otherWorkspace = asExecutionWorkspaceId(
          `ws_${randomUUID().replaceAll("-", "")}`,
        );

        await db.update(executionAssignments).set({ executionWorkspaceId: otherWorkspace })
          .where(eq(executionAssignments.id, assignmentId));
        try {
          await expect(reopened.deliverInput(sessionId, permission)).rejects.toMatchObject({
            details: { reason: "isolation_unavailable", transport: "not_sent" },
          });
        } finally {
          await db.update(executionAssignments).set({ executionWorkspaceId: handle })
            .where(eq(executionAssignments.id, assignmentId));
        }

        const waiting = await db.transaction((tx) =>
          reopened.prepareInput(tx as unknown as Db, sessionId, permission),
        );

        await db.update(executionHosts).set({ lastBootId: randomUUID() })
          .where(eq(executionHosts.id, host.id));
        try {
          await expect(waiting.deliver()).rejects.toMatchObject({
            details: { reason: "isolation_unavailable", transport: "not_sent" },
          });
          expect(deliverInput).toHaveBeenCalledTimes(1);
        } finally {
          await db.update(executionHosts).set({ lastBootId: bootId })
            .where(eq(executionHosts.id, host.id));
        }
      } finally {
        resetResolverForTests();
      }
    }
  },
  60_000,
);
