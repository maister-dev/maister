import type { Db } from "@/lib/execution-host/db";
import type { CommandReceipt } from "@/lib/execution-host/contracts";

import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";

import { and, eq, sql } from "drizzle-orm";
import { expect, it, onTestFinished, vi } from "vitest";

import { assertAddressedStopExecutionQuiescent } from "@/lib/agents/execution-quiescence";
import { prepareAgentRunFinalization } from "@/lib/agents/finalization";
import {
  agentTurns,
  executionAssignments,
  executionCommands,
  executionIsolationBindings,
  runSessions,
} from "@/lib/db/schema";
import { createExecutionHosts } from "@/lib/execution-host/client";
import {
  createReceiptRequestDigest,
  normalizeCommandReceiptV2,
} from "@/lib/execution-host/command-receipt";
import { UNKNOWN_OUTCOME_DETAIL } from "@/lib/execution-host/contracts";
import { readCreateIntent } from "@/lib/execution-host/create-intent";
import { wasProvenUnsent } from "@/lib/execution-host/outbound-command-continuity";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { readOfflineAdmission } from "@/lib/execution-host/session-isolation";
import { SessionInventoryPending } from "@/lib/execution-host/session-inventory";
import {
  claimAddressedRunStop,
  settleAddressedWorkloadStops,
} from "@/lib/execution-host/workspace-stop";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { MaisterError } from "@/lib/errors";
import { createFakeExecutionHost } from "@/test-support/fake-execution-host";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type TestDatabaseOptions,
} from "@/test-support/pg-container";
import { ownedTempDirectory } from "@/test-support/worktree-test-root";
import { seedOwnedCreate } from "@/test-support/owned-offline-agent";

// The overlapping transactions in each scenario require their original pool budget.
async function startRaceCase(options: TestDatabaseOptions) {
  const resources = new AsyncDisposableStack();

  onTestFinished(() => resources.disposeAsync());
  const database = await startMainPostgresTestDb(options);

  resources.defer(() => database.stop());
  await declareCurrentTestDatabaseWriter(database);
  const root = await ownedTempDirectory(resources, `${options.databaseName}-`);
  const db: Db = database.db;

  return { database, db, root };
}

it("IT-ISO-04 serializes concurrent protected creates and refuses changed input or missing authority", async () => {
  const { database, db, root } = await startRaceCase({
    databaseName: "isolation_create_race",
    poolMax: 6,
  });

  try {
    const { fixture, host, bootId, storeId, assignment, owner, payload } =
      await seedOwnedCreate(database, root);
    const fake = createFakeExecutionHost({
      hostKey: host.hostKey,
      bootId,
      storeId,
    });
    const createSession = vi.fn<typeof fake.transport.createSession>(
      async () => {
        throw new SessionInventoryPending(
          assignment.runId,
          new Error("Fixture stopped before process startup"),
        );
      },
    );
    const client = await createExecutionHosts({
      db,
      transport: { ...fake.transport, createSession },
    }).forAssignment(assignment);
    const commands = () =>
      db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.kind, "session.create"));
    const bindings = () => db.select().from(executionIsolationBindings);
    const prepare = vi.fn(async () => payload);

    expect(await readOfflineAdmission(db, assignment)).toMatchObject({
      slot: { required: true },
      source: { kind: "agent" },
    });
    await expect(readOfflineAdmission(db, { ...assignment, id: host.id }))
      .rejects.toMatchObject({ details: { reason: "isolation_unavailable" } });
    await writeFile(
      fixture.source,
      fixture.definition.replace("platform_mcp: false\n", ""),
    );
    await expect(
      client.createOwnedSession(owner, prepare),
    ).rejects.toMatchObject({
      details: { reason: "isolation_unavailable" },
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(await commands()).toHaveLength(0);
    expect(await bindings()).toHaveLength(0);
    await writeFile(fixture.source, fixture.definition);

    // All three workers must have read an empty operation key before the winner can issue.
    const lead = Promise.withResolvers<void>();
    const follow = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    const prepared: string[] = [];
    const issued: string[] = [];
    const admitted: string[] = [];
    let winnerPid: number | undefined;
    const start = (worker: string, gate: Promise<void>, stepId: string) =>
      client.createOwnedSession(
        owner,
        async () => {
          prepared.push(worker);
          await gate;

          return { ...payload, stepId };
        },
        {
          afterIssueCommand: async (tx, command) => {
            issued.push(command.id);
            const result = await tx.execute<{ pid: number }>(
              sql`SELECT pg_backend_pid() AS pid`,
            );

            winnerPid = result.rows[0].pid;
            await commit.promise;
          },
          onAdmitted: async () => {
            admitted.push(worker);
            await deliver.promise;
          },
        },
      );
    const outcomes = Promise.allSettled([
      start("first", lead.promise, payload.stepId),
      start("same", follow.promise, payload.stepId),
      start("changed", follow.promise, "other"),
    ]);

    try {
      await expect.poll(() => prepared.length, { timeout: 5000 }).toBe(3);
      lead.resolve();
      await expect.poll(() => winnerPid, { timeout: 5000 }).toBeDefined();
      follow.resolve();
      await expect
        .poll(
          async () => {
            const result = await database.pool.query<{ waiting: number }>(
              `
          WITH RECURSIVE blocked(pid) AS (
            SELECT $1::int UNION
            SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
            WHERE a.datname = current_database()
          )
          SELECT count(*)::int AS waiting FROM blocked WHERE pid <> $1
        `,
              [winnerPid],
            );

            return result.rows[0].waiting;
          },
          { timeout: 5000 },
        )
        .toBe(2);
      expect(await commands()).toHaveLength(0);
      expect(await bindings()).toHaveLength(0);
      commit.resolve();
      await expect.poll(() => admitted.length, { timeout: 5000 }).toBe(2);
    } finally {
      lead.resolve();
      follow.resolve();
      commit.resolve();
      deliver.resolve();
      await outcomes;
    }

    expect(admitted.sort()).toEqual(["first", "same"]);
    expect(issued).toHaveLength(1);
    expect(await outcomes).toMatchObject([
      {
        status: "rejected",
        reason: {
          details: { reason: "session_create_pending", commandId: issued[0] },
        },
      },
      {
        status: "rejected",
        reason: {
          details: { reason: "session_create_pending", commandId: issued[0] },
        },
      },
      {
        status: "rejected",
        reason: {
          code: "CONFLICT",
          details: { invariant: "create_isolation_conflict" },
        },
      },
    ]);
    const rows = await commands();

    expect(rows).toHaveLength(1);
    const { envelope, intent } = readCreateIntent(rows[0], host.hostKey);

    expect(rows[0]).toMatchObject({
      id: issued[0],
      attempts: 1,
      state: "queued",
      transportState: "not_sent",
    });
    expect(wasProvenUnsent(rows[0])).toBe(true);
    expect(rows[0].lastError).toMatchObject({
      details: {
        transport: "not_sent",
        managerReadiness: {
          reason: "session_inventory_pending",
          createPostSent: false,
        },
      },
    });
    expect(envelope.payload.stepId).toBe(payload.stepId);
    expect(await bindings()).toMatchObject([
      {
        commandId: issued[0],
        state: "pending",
        requestDigest: intent.requestSha256,
        isolationIntent: envelope.payload.isolationIntent,
      },
    ]);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession.mock.calls[0][0]).toEqual(envelope);

    // P1-03: Stop after pre-POST inventory deferral must fold no_start
    // retirement, settle the queued command, and allow workspace release.
    const stopClaim = await claimAddressedRunStop(
      db,
      assignment.runId,
      fixture.userId,
    );

    await settleAddressedWorkloadStops(db, stopClaim, {
      timeoutMs: 2_000,
      createStop: {
        hosts: createExecutionHosts({ db, transport: fake.transport }),
        async authorize() { throw new Error("An unsent create has no remote Stop"); },
      },
    });
    expect(await commands()).toMatchObject([
      {
        id: issued[0],
        state: "failed",
        transportState: "not_sent",
        lastError: {
          isolationRetirement: { reason: "no_start" },
        },
      },
    ]);
    expect(await bindings()).toMatchObject([
      {
        commandId: issued[0],
        state: "retired",
        retirementKind: "no_start",
      },
    ]);
    const identity = { id: assignment.runId, executionAssignmentId: assignment.id };
    const executionHosts = createExecutionHosts({ db, transport: fake.transport });
    const [terminal] = await commands();

    for (const modified of [
      sql`last_error - 'isolationRetirement'`,
      sql`jsonb_set(last_error, '{isolationRetirement,evidenceDigest}', to_jsonb(repeat('0', 64)))`,
      sql`jsonb_set(last_error, '{isolationRetirement,owner,commandId}', to_jsonb(gen_random_uuid()))`,
    ]) {
      await db.update(executionCommands).set({ lastError: modified })
        .where(eq(executionCommands.id, terminal.id));
      await expect(assertAddressedStopExecutionQuiescent(db, identity, executionHosts))
        .rejects.toMatchObject({ details: { reason: "agent_execution_quiescence_unproven" } });
      await db.update(executionCommands).set({ lastError: terminal.lastError })
        .where(eq(executionCommands.id, terminal.id));
    }
    await assertAddressedStopExecutionQuiescent(db, identity, executionHosts);
    const finalization = await prepareAgentRunFinalization(assignment.runId, "Abandoned", {
      db,
      executionHosts,
      reason: "operator",
      closeOpenHitl: true,
      assignmentReleaseReason: "stopped",
      closeAssignments: { kind: "system", reason: "operator stop" },
    });
    const outcome = await db.transaction(finalization.apply);

    await finalization.afterCommit(outcome);
    expect(outcome).toMatchObject({ finalized: true, status: "Abandoned" });
    expect(await db.select().from(executionAssignments)
      .where(eq(executionAssignments.id, assignment.id)))
      .toMatchObject([{ state: "released", releasedReason: "stopped" }]);
  } finally {
    resetResolverForTests();
  }
}, 180_000);

it("P1-02: a stale pre-claim caller cannot retire or fail another caller's in-flight protected session.create", async () => {
  const { database, db, root } = await startRaceCase({
    databaseName: "isolation_create_inflight_race",
    poolMax: 6,
  });

  try {
    const { fixture, host, bootId, storeId, assignment, owner, payload } =
      await seedOwnedCreate(database, root);
    const fake = createFakeExecutionHost({
      hostKey: host.hostKey,
      bootId,
      storeId,
    });
    const postInFlight = Promise.withResolvers<void>();
    const releasePost = Promise.withResolvers<void>();
    const callerBAdmitted = Promise.withResolvers<void>();
    const releaseCallerB = Promise.withResolvers<void>();

    const createSession = vi.fn<typeof fake.transport.createSession>(
      async (env) => {
        postInFlight.resolve();
        await releasePost.promise;
        const intent = env.payload.isolationIntent!;
        const sessionId = randomUUID();

        return {
          sessionId,
          acpSessionId: `acp-${randomUUID().slice(0, 8)}`,
          steeringSupported: true,
          isolationApplied: {
            version: 1 as const,
            owner: intent.owner,
            target: {
              hostKey: intent.target.hostKey,
              storeId: intent.target.storeId,
              bootId: intent.target.bootId,
              capabilityDigest: intent.target.capabilityDigest,
              workspace: intent.target.workspace,
            },
            driver: "darwin_seatbelt" as const,
            class: "isolated" as const,
            executionId: randomUUID(),
            hostSessionId: sessionId,
            policyDigest: intent.policyDigest,
            authorityDigest: intent.authorityDigest,
            appliedAt: new Date().toISOString(),
          },
        };
      },
    );
    const client = await createExecutionHosts({
      db,
      transport: { ...fake.transport, createSession },
    }).forAssignment(assignment);

    const callerA = client.createOwnedSession(owner, async () => payload, {
      onAdmitted: async () => {
        // Wait for Caller B to observe the same queued command (attempts = 0)
        // before Caller A advances into deliverCommand and sends POST /sessions.
        await callerBAdmitted.promise;
      },
    });
    const callerB = client.createOwnedSession(owner, async () => payload, {
      onAdmitted: async () => {
        callerBAdmitted.resolve();
        await releaseCallerB.promise;
      },
    });

    // Caller A claims delivering (attempts = 1, transportState = dispatching)
    // and holds POST /sessions in flight.
    await postInFlight.promise;
    const [inFlightRow] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.kind, "session.create"));

    expect(inFlightRow).toMatchObject({
      state: "delivering",
      attempts: 1,
      transportState: "dispatching",
    });
    expect(wasProvenUnsent(inFlightRow)).toBe(false);

    // Mutate agent authority so Caller B fails its pre-delivery isolation check
    // while Caller A's POST /sessions is still in flight.
    await writeFile(
      fixture.source,
      fixture.definition.replace("platform_mcp: false\n", ""),
    );
    releaseCallerB.resolve();
    await expect(callerB).rejects.toMatchObject({
      details: { reason: "session_create_pending" },
      cause: { details: { reason: "isolation_unavailable" } },
    });

    // Caller B's refusal MUST NOT retire or fail Caller A's in-flight command.
    const [afterRefusal] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, inFlightRow.id));
    const [bindingAfterRefusal] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.commandId, inFlightRow.id));

    expect(afterRefusal).toMatchObject({
      state: "delivering",
      attempts: 1,
      transportState: "dispatching",
    });
    expect(bindingAfterRefusal).toMatchObject({ state: "pending" });

    // Restore authority and complete Caller A's in-flight HTTP 201 cleanly.
    await writeFile(fixture.source, fixture.definition);
    releasePost.resolve();
    const created = await callerA;

    expect(created.sessionId).toBeTruthy();
    const [finalRow] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, inFlightRow.id));
    const [finalBinding] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.commandId, inFlightRow.id));

    expect(finalRow).toMatchObject({ state: "succeeded" });
    expect(finalBinding).toMatchObject({ state: "applied" });
    expect(createSession).toHaveBeenCalledTimes(1);
  } finally {
    resetResolverForTests();
  }
}, 180_000);

it("P1-03 uncertainty control: Attempt 2 SessionInventoryPending after Attempt 1 unknown_outcome keeps Stop blocked", async () => {
  const { database, db, root } = await startRaceCase({
    databaseName: "isolation_inventory_uncertainty",
    poolMax: 4,
  });

  try {
    const { fixture, host, bootId, storeId, assignment, owner, payload } =
      await seedOwnedCreate(database, root);
    const fake = createFakeExecutionHost({
      hostKey: host.hostKey,
      bootId,
      storeId,
    });
    let calls = 0;
    const createSession = vi.fn<typeof fake.transport.createSession>(
      async () => {
        calls += 1;
        if (calls === 1) {
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "Attempt 1 lost the reply after POST",
            { details: { transport: UNKNOWN_OUTCOME_DETAIL } },
          );
        }
        throw new SessionInventoryPending(
          assignment.runId,
          new Error("Attempt 2 deferred before POST"),
        );
      },
    );
    const client = await createExecutionHosts({
      db,
      transport: { ...fake.transport, createSession },
    }).forAssignment(assignment);

    // Attempt 1: unknown_outcome
    await expect(
      client.createOwnedSession(owner, async () => payload),
    ).rejects.toMatchObject({
      details: { reason: "session_create_pending" },
    });
    // Advance past retry backoff so Attempt 2 actually enters deliverCommand.
    await db
      .update(executionCommands)
      .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
      .where(eq(executionCommands.kind, "session.create"));
    // Attempt 2: SessionInventoryPending must NOT overwrite unknown_outcome
    await expect(
      client.createOwnedSession(owner, async () => payload),
    ).rejects.toMatchObject({
      details: { reason: "session_create_pending" },
    });

    const [row] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.kind, "session.create"));

    expect(row).toMatchObject({
      attempts: 2,
      state: "queued",
      transportState: "unknown",
      lastError: {
        details: {
          transport: UNKNOWN_OUTCOME_DETAIL,
          managerReadiness: {
            reason: "session_inventory_pending",
            createPostSent: false,
          },
        },
      },
    });
    expect(wasProvenUnsent(row)).toBe(false);

    // Stop must NOT fabricate no_start when Attempt 1 may have reached the host.
    const stopClaim = await claimAddressedRunStop(
      db,
      assignment.runId,
      fixture.userId,
    );
    const [afterStop] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, row.id));
    const [bindingAfterStop] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.commandId, row.id));

    expect(afterStop.state).toBe("queued");
    expect(bindingAfterStop.state).toBe("pending");
    await expect(assertAddressedStopExecutionQuiescent(
      db,
      { id: assignment.runId, executionAssignmentId: assignment.id },
      createExecutionHosts({ db, transport: fake.transport }),
    )).rejects.toMatchObject({
      details: { reason: "agent_execution_quiescence_unproven" },
    });
    const { envelope } = readCreateIntent(row, host.hostKey);
    const address = { hostSessionId: randomUUID(), storeId, bootId };
    const accepted = {
      receiptVersion: 2, commandId: row.id, kind: "session.create",
      hostKey: host.hostKey, runId: row.runId, assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch, hostSessionId: null,
      requestSchema: "maister.command.request.v2",
      requestSha256: createReceiptRequestDigest(envelope),
      phase: "accepted", httpStatus: 202, receivedAt: row.createdAt.toISOString(),
      terminal: null, pendingCreate: address,
    };
    const deleteSession = vi.fn(fake.transport.deleteSession);
    const authorize = vi.fn(async () => {});

    for (const untrusted of [
      null,
      { ...accepted, commandId: randomUUID() },
      { ...accepted, assignmentId: randomUUID() },
      { ...accepted, requestSha256: "a".repeat(64) },
      { ...accepted, pendingCreate: { ...address, storeId: randomUUID() } },
      { ...accepted, pendingCreate: { ...address, bootId: randomUUID() } },
      { ...accepted, pendingCreate: { ...address, hostSessionId: "malformed" } },
    ]) {
      const getCommandReceipt = vi.fn(async () =>
        untrusted && normalizeCommandReceiptV2(untrusted),
      );
      const hosts = createExecutionHosts({
        db, transport: { ...fake.transport, getCommandReceipt, deleteSession },
      });

      await expect(
        settleAddressedWorkloadStops(db, stopClaim, {
          timeoutMs: 100, createStop: { hosts, authorize },
        }),
      ).rejects.toMatchObject({ details: { reason: "addressed_stop_pending" } });
      expect(getCommandReceipt).toHaveBeenCalledWith(row.id);
    }
    expect(authorize).not.toHaveBeenCalled();
    const hosts = createExecutionHosts({
      db,
      transport: {
        ...fake.transport,
        async getCommandReceipt() { return normalizeCommandReceiptV2(accepted); },
        deleteSession,
      },
    });
    const revoked = new MaisterError("UNAUTHORIZED", "Operator authority revoked");

    await expect(settleAddressedWorkloadStops(db, stopClaim, {
      timeoutMs: 300,
      createStop: { hosts, async authorize() { throw revoked; } },
    })).rejects.toBe(revoked);
    expect(deleteSession).not.toHaveBeenCalled();
  } finally {
    resetResolverForTests();
  }
}, 180_000);

it("IT-EDGE-ISO-19 defers the next protected create until the original slot has verified retirement", async () => {
  const { database, db, root } = await startRaceCase({
    databaseName: "isolation_predecessor",
  });

  try {
    const { host, bootId, storeId, assignment, owner, payload } =
      await seedOwnedCreate(database, root);
    const fake = createFakeExecutionHost({
      hostKey: host.hostKey,
      bootId,
      storeId,
    });
    const createSession = vi.fn<typeof fake.transport.createSession>(
      async () => {
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "Fixture lost the create reply",
          {
            details: { transport: UNKNOWN_OUTCOME_DETAIL },
          },
        );
      },
    );
    let observed: CommandReceipt | null = null;
    const getCommandReceipt = vi.fn(async (commandId: string) =>
      observed?.commandId === commandId ? observed : null,
    );
    const client = await createExecutionHosts({
      db,
      transport: { ...fake.transport, getCommandReceipt, createSession },
    }).forAssignment(assignment);
    const commands = () =>
      db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, assignment.runId),
            eq(executionCommands.kind, "session.create"),
          ),
        );

    await expect(
      client.createOwnedSession(owner, async () => payload),
    ).rejects.toMatchObject({
      details: { reason: "session_create_pending" },
    });
    const [original] = await commands();
    const { envelope, intent } = readCreateIntent(original, host.hostKey);
    const admitted = intent.isolationIntent;

    if (!admitted) throw new Error("Expected a protected predecessor");
    const [logicalSession] = await db
      .select()
      .from(runSessions)
      .where(eq(runSessions.runId, assignment.runId));

    await db
      .update(agentTurns)
      .set({ state: "superseded", completedAt: new Date() })
      .where(eq(agentTurns.id, owner.turnId));
    const next = {
      variant: "agent",
      turnId: randomUUID(),
      promptOrdinal: 1,
    } as const;

    await db.insert(agentTurns).values({
      id: next.turnId,
      runId: assignment.runId,
      runSessionId: logicalSession.id,
      ordinal: next.promptOrdinal,
      variant: "rework",
      logicalKey: "predecessor-retirement",
      prompt: "Continue the permitted work.",
      state: "claimed",
      executionAssignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
    });
    const prepare = vi.fn(async () => payload);

    await expect(
      client.createOwnedSession(next, prepare),
    ).rejects.toMatchObject({
      details: { reason: "session_create_pending", commandId: original.id },
    });
    expect(await commands()).toHaveLength(1);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(prepare).not.toHaveBeenCalled();
    expect(getCommandReceipt).toHaveBeenCalledWith(original.id);

    const confirmed = {
      receiptVersion: 2,
      commandId: original.id,
      kind: "session.create",
      hostKey: host.hostKey,
      runId: assignment.runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      hostSessionId: null,
      requestSchema: "maister.command.request.v2",
      requestSha256: createReceiptRequestDigest(envelope),
      phase: "rejected",
      httpStatus: 409,
      receivedAt: original.createdAt.toISOString(),
      terminal: {
        outcomeVersion: 2,
        status: "failed",
        eventId: randomUUID(),
        streamId: randomUUID(),
        sequence: "0",
        result: null,
        error: { code: "PRECONDITION", message: "Native launch did not start" },
      },
      isolationRetirement: {
        version: 1,
        owner: admitted.owner,
        target: admitted.target,
        policyDigest: admitted.policyDigest,
        reason: "no_start",
        evidenceDigest: "a".repeat(64),
        observedAt: new Date().toISOString(),
      },
    } as const;

    observed = normalizeCommandReceiptV2({
      ...confirmed,
      isolationRetirement: {
        ...confirmed.isolationRetirement,
        target: { ...admitted.target, bootId: randomUUID() },
      },
    });
    await expect(
      client.createOwnedSession(next, prepare),
    ).rejects.toMatchObject({
      details: { reason: "session_create_pending", commandId: original.id },
    });
    expect(await commands()).toHaveLength(1);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(prepare).not.toHaveBeenCalled();

    observed = normalizeCommandReceiptV2(confirmed);
    const [held] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.commandId, original.id));

    expect(held).toMatchObject({
      state: "held",
      holdReason: "proof_mismatch",
      nextRetryAt: expect.any(Date),
    });
    const lookups = getCommandReceipt.mock.calls.length;

    await expect(
      client.createOwnedSession(next, prepare),
    ).rejects.toMatchObject({
      details: { reason: "session_create_pending", commandId: original.id },
    });
    expect(getCommandReceipt).toHaveBeenCalledTimes(lookups);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(held.nextRetryAt!);
    try {
      const claimToken = randomUUID();
      const priorBinding = eq(
        executionIsolationBindings.commandId,
        original.id,
      );

      await db
        .update(executionIsolationBindings)
        .set({
          claimToken,
          claimExpiresAt: new Date(Date.now() - 1),
        })
        .where(priorBinding);
      await expect(
        client.createOwnedSession(next, prepare),
      ).rejects.toMatchObject({
        details: { reason: "session_create_pending", commandId: original.id },
      });
      expect(getCommandReceipt).toHaveBeenCalledTimes(lookups);
      const [claimed] = await db
        .select()
        .from(executionIsolationBindings)
        .where(priorBinding);

      expect(claimed).toMatchObject({ state: "held", claimToken });
      await db
        .update(executionIsolationBindings)
        .set({
          claimToken: null,
          claimExpiresAt: null,
        })
        .where(priorBinding);
      await expect(
        client.createOwnedSession(next, prepare),
      ).rejects.toMatchObject({
        details: {
          reason: "session_create_pending",
          commandId: expect.not.stringContaining(original.id),
        },
      });
    } finally {
      vi.useRealTimers();
    }
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(await commands()).toHaveLength(2);
    const [retired] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.commandId, original.id));

    expect(retired).toMatchObject({
      state: "retired",
      retirementKind: "no_start",
    });
    expect(
      getCommandReceipt.mock.calls.every(([readId]) => readId === original.id),
    ).toBe(true);
  } finally {
    resetResolverForTests();
  }
}, 180_000);

it("R3-07: foldSessionIsolationRetirement retires a terminal fenced unsent command to no_start when receipt is absent", async () => {
  const { database, db, root } = await startRaceCase({
    databaseName: "isolation_r307_unsent_fenced",
    poolMax: 4,
  });

  try {
    const { host, bootId, storeId, assignment, owner, payload } =
      await seedOwnedCreate(database, root);
    const fake = createFakeExecutionHost({
      hostKey: host.hostKey,
      bootId,
      storeId,
    });
    // 1. Pre-POST local fenced error (transport: "not_sent") retires the binding
    // atomically inside deliverCommand's onReject transaction.
    const transport = {
      ...fake.transport,
      createSession: vi.fn(async () => {
        throw new MaisterError("CONFLICT", "Local assignment fenced before POST", {
          details: { reason: "assignment_fenced", transport: "not_sent" },
        });
      }),
    };
    const client = await createExecutionHosts({
      db,
      transport,
    }).forAssignment(assignment);

    await expect(
      client.createOwnedSession(owner, async () => payload),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "assignment_fenced" },
    });
    const [cmd] = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, assignment.runId),
          eq(executionCommands.kind, "session.create"),
        ),
      );
    const [binding] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.commandId, cmd!.id));

    expect(cmd).toMatchObject({
      state: "fenced",
      transportState: "not_sent",
      lastError: { isolationRetirement: { reason: "no_start" } },
    });
    expect(binding).toMatchObject({
      state: "retired",
      retirementKind: "no_start",
    });

    // 2. Also verify the real production recovery sweep recovers a crashed row whose
    // command was fenced with transportState='not_sent' while its binding stayed pending.
    const { foldSessionIsolationRetirement } = await import(
      "../isolation-retirement"
    );
    const [logicalSession] = await db
      .select()
      .from(runSessions)
      .where(eq(runSessions.runId, assignment.runId));

    await db
      .update(agentTurns)
      .set({ state: "superseded", completedAt: new Date() })
      .where(eq(agentTurns.id, owner.turnId));
    const owner2 = {
      variant: "agent",
      turnId: randomUUID(),
      promptOrdinal: 1,
    } as const;

    await db.insert(agentTurns).values({
      id: owner2.turnId,
      runId: assignment.runId,
      runSessionId: logicalSession!.id,
      ordinal: owner2.promptOrdinal,
      variant: "rework",
      logicalKey: `r3-07-${owner2.turnId}`,
      state: "claimed",
      prompt: "r3-07 crashed window check",
      executionAssignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
    });
    const client2 = await createExecutionHosts({
      db,
      transport: {
        ...fake.transport,
        createSession: vi.fn(async () => {
          throw new MaisterError("EXECUTOR_UNAVAILABLE", "defer", {
            details: { transport: UNKNOWN_OUTCOME_DETAIL },
          });
        }),
      },
    }).forAssignment(assignment);

    await expect(
      client2.createOwnedSession(owner2, async () => payload),
    ).rejects.toBeDefined();
    const allCreates = await db
      .select()
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, assignment.runId),
          eq(executionCommands.kind, "session.create"),
        ),
      );
    const cmd2 = allCreates.find((row) => row.id !== cmd!.id)!;

    // Simulate a crash right after deliverCommand marked cmd2 fenced (not_sent)
    // while its binding was still pending.
    await db
      .update(executionCommands)
      .set({
        state: "fenced",
        transportState: "not_sent",
        completedAt: new Date(),
        lastError: {
          code: "CONFLICT",
          message: "fenced before wire",
          details: { reason: "assignment_fenced", transport: "not_sent" },
        },
      })
      .where(eq(executionCommands.id, cmd2.id));
    const [binding2Before] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.commandId, cmd2.id));

    expect(binding2Before?.state).toBe("pending");

    // R4-06 (a): A superseded claim token MUST be rejected without retiring the binding.
    const activeToken = randomUUID();
    const futureExpiry = new Date(Date.now() + 300_000);
    await db
      .update(executionIsolationBindings)
      .set({
        claimToken: activeToken,
        claimExpiresAt: futureExpiry,
        nextRetryAt: new Date(0),
      })
      .where(eq(executionIsolationBindings.id, binding2Before!.id));

    await expect(
      db.transaction((tx) =>
        foldSessionIsolationRetirement(tx, {
          commandId: cmd2.id,
          host: { id: host.id, hostKey: host.hostKey, storeId },
          receipt: null,
          claimToken: randomUUID(),
        }),
      ),
    ).resolves.toBe("superseded");
    const [stillPending] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.id, binding2Before!.id));
    expect(stillPending).toMatchObject({
      state: "pending",
      claimToken: activeToken,
    });

    // R4-06 (b): Once the prior claim expires, the real production recovery sweep
    // takes over the lease with a fresh claimToken and retires the binding to no_start
    // (instead of rejecting its own lease and trapping the binding in 'held').
    await db
      .update(executionIsolationBindings)
      .set({
        claimExpiresAt: new Date(Date.now() - 1_000),
        nextRetryAt: new Date(0),
      })
      .where(eq(executionIsolationBindings.id, binding2Before!.id));

    const recoveryTransport = {
      ...fake.transport,
      getCommandReceipt: async () => null,
    };
    const sweep1 = await recoverExecutionCommands({
      db,
      transport: recoveryTransport,
      now: () => new Date(Date.now() + 60_000),
    });

    expect(sweep1.errors).toEqual([]);
    expect(sweep1.folded).toBeGreaterThanOrEqual(1);
    const [binding2] = await db
      .select()
      .from(executionIsolationBindings)
      .where(eq(executionIsolationBindings.commandId, cmd2.id));

    expect(binding2).toMatchObject({
      state: "retired",
      retirementKind: "no_start",
      claimToken: null,
    });
  } finally {
    resetResolverForTests();
  }
}, 180_000);
