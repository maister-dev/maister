import type { Db } from "@/lib/execution-host/db";
import type { CommandReceipt } from "@/lib/execution-host/contracts";

import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";

import { and, eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import {
  agentTurns,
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
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { readOfflineAdmission } from "@/lib/execution-host/session-isolation";
import { SessionInventoryPending } from "@/lib/execution-host/session-inventory";
import { MaisterError } from "@/lib/errors";
import { createFakeExecutionHost } from "@/test-support/fake-execution-host";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
} from "@/test-support/pg-container";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { seedOwnedCreate } from "@/test-support/owned-offline-agent";

it("IT-ISO-04 serializes concurrent protected creates and refuses changed input or missing authority", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "isolation_create_race",
    poolMax: 6,
  });
  const root = await mkdtempReal("isolation-create-race-");

  try {
    await declareCurrentTestDatabaseWriter(database);
    const db = database.db as unknown as Db;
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
  } finally {
    resetResolverForTests();
    await database.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);

it("IT-EDGE-ISO-19 defers the next protected create until the original slot has verified retirement", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "isolation_predecessor",
  });
  const root = await mkdtempReal("isolation-predecessor-");

  try {
    await declareCurrentTestDatabaseWriter(database);
    const db = database.db as unknown as Db;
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
    await database.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);
