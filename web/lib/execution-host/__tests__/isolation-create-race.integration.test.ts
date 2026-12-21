import type { Db } from "@/lib/execution-host/db";

import { rm, writeFile } from "node:fs/promises";

import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { executionCommands, executionIsolationBindings } from "@/lib/db/schema";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { readCreateIntent } from "@/lib/execution-host/create-intent";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { readOfflineAdmission } from "@/lib/execution-host/session-isolation";
import { SessionInventoryPending } from "@/lib/execution-host/session-inventory";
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
