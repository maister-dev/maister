import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import { listProjectAutomations } from "@/lib/scheduled-launches/queries";
import { createScheduledLaunch } from "@/lib/scheduled-launches/service";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schema>;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

// This query is the project Automations tab's ONLY data source, and every test
// that touched it mocked it out — so nobody ever executed the SQL. It shipped
// with `ORDER BY 0`, which Postgres reads as an ordinal position rather than a
// constant, and the tab fell to the error boundary on every project:
//
//   error: ORDER BY position 0 is not in select list
//
// These tests run the REAL statement. The first case needs no rows at all: the
// ordinal is rejected while the statement is analysed, so an empty project is
// enough to reproduce it.
type Seed = {
  flowId: string;
  projectId: string;
  taskId: string;
  userId: string;
};

async function seed(): Promise<Seed> {
  const projectId = randomUUID();
  const flowId = randomUUID();
  const taskId = randomUUID();
  const userId = randomUUID();

  await db.insert(schema.users).values({
    id: userId,
    email: `${userId}@automations-list.test`,
  });
  await db.insert(schema.projects).values({
    id: projectId,
    slug: `automations-${projectId.slice(0, 8)}`,
    name: "Automations list test",
    repoPath: `/tmp/automations-${projectId}`,
    maisterYamlPath: `/tmp/automations-${projectId}/maister.yaml`,
    taskKey: `A${projectId.slice(0, 8)}`.toUpperCase(),
  });
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "maintenance",
    source: "github.com/test/maintenance",
    version: "v1.0.0",
    installedPath: "/tmp/maintenance",
    manifest: { schemaVersion: 1, name: "Maintenance", nodes: [] },
    schemaVersion: 1,
    enablementState: "Enabled",
    trustStatus: "trusted",
  });
  await db.insert(schema.tasks).values({
    id: taskId,
    projectId,
    number: 1,
    title: "Automations list task",
    prompt: "scheduled maintenance",
    flowId,
    status: "Backlog",
  });

  return { flowId, projectId, taskId, userId };
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "automations_list_test",
  });
  db = testDatabase.db;
  vi.stubEnv("AUTH_SECRET", "project-automations-test-secret");
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
  vi.unstubAllEnvs();
});

describe("listProjectAutomations — the statement actually runs", () => {
  it("lists an empty project instead of failing to analyse the query", async () => {
    const fixture = await seed();

    await expect(
      listProjectAutomations({ projectId: fixture.projectId, limit: 50 }),
    ).resolves.toEqual({ rows: [], nextCursor: null });
  });

  it("orders by automation kind once the earlier sort keys tie", async () => {
    const fixture = await seed();
    // Both inactive and given the SAME updatedAt, so `active`, `nextActionAt`
    // and `updatedAt` all tie and the kind is the only key left to order by.
    //
    // This pins the MERGE comparator, not the SQL rank: each source is queried
    // separately and `kindRank(type)` orders them in TS. Verified by reverting
    // only the recurring rank to a bare `1` — this test still passed, so do not
    // read it as covering that literal.
    const tie = new Date("2026-03-01T00:00:00.000Z");
    const created = await createScheduledLaunch({
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      actorUserId: fixture.userId,
      idempotencyKey: `automations-order-${fixture.projectId}`,
      scheduledLocalTime: "2026-06-01T10:15",
      timezone: "Europe/Moscow",
      launchRequest: { flowId: fixture.flowId, autoPromote: false },
      now: new Date("2026-01-01T00:00:00.000Z"),
      db,
    });

    await db
      .update(schema.scheduledTaskLaunches)
      .set({ nextAttemptAt: null, updatedAt: tie })
      .where(eq(schema.scheduledTaskLaunches.id, created.intent.id));

    await db.insert(schema.runSchedules).values({
      id: randomUUID(),
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      name: "Nightly maintenance",
      cronExpr: "0 3 * * *",
      timezone: "Europe/Moscow",
      // `next_fire_at` is NOT NULL, but `enabled: false` is what makes the
      // recurring `nextActionAt` CASE resolve to NULL — so this row is inactive
      // and ties with the one-time launch above.
      enabled: false,
      nextFireAt: tie,
      updatedAt: tie,
    });

    const { rows } = await listProjectAutomations({
      projectId: fixture.projectId,
      limit: 50,
    });

    expect(rows.map((row) => row.type)).toEqual([
      "one_time_task_launch",
      "recurring_task_schedule",
    ]);
  });

  it("C12 selects and continues the requested source across sub-millisecond ties", async () => {
    const fixture = await seed();
    const due = new Date("2026-03-01T00:00:00.000Z");
    const recurringIds = ["a-recurring", "z-recurring"];

    await db.insert(schema.runSchedules).values(
      recurringIds.map((id) => ({
        id,
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        name: id,
        cronExpr: "0 3 * * *",
        timezone: "UTC",
        enabled: true,
        nextFireAt: due,
        updatedAt: due,
      })),
    );
    await testDatabase.pool.query(
      "UPDATE run_schedules SET next_fire_at = $1::timestamptz + interval '1 microsecond' WHERE id = $2",
      [due.toISOString(), recurringIds[0]],
    );
    const earlier = await createScheduledLaunch({
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      actorUserId: fixture.userId,
      idempotencyKey: `automations-filter-${fixture.projectId}`,
      scheduledLocalTime: "2026-02-01T10:15",
      timezone: "UTC",
      launchRequest: { flowId: fixture.flowId, autoPromote: false },
      now: new Date("2026-01-01T00:00:00.000Z"),
      db,
    });
    const selection = {
      projectId: fixture.projectId,
      limit: 1,
      kind: "recurring_task_schedule",
    } as const;
    const unfiltered = { projectId: fixture.projectId, limit: 1 };

    expect((await listProjectAutomations(unfiltered)).rows[0]?.id).toBe(
      earlier.intent.id,
    );
    const first = await listProjectAutomations(selection);

    expect(first.rows.map(({ id }) => id)).toEqual(["z-recurring"]);
    expect(first.nextCursor?.length).toBeLessThanOrEqual(512);
    const cursor = first.nextCursor!;
    const second = await listProjectAutomations({ ...selection, cursor });

    expect(second.rows.map(({ id }) => id)).toEqual(["a-recurring"]);
    expect(second.nextCursor).toBeNull();
    await expect(
      listProjectAutomations({ ...unfiltered, cursor }),
    ).rejects.toMatchObject({ code: "CONFIG" });
    await expect(
      listProjectAutomations({ ...selection, projectId: randomUUID(), cursor }),
    ).rejects.toMatchObject({ code: "CONFIG" });

    const v1 = Buffer.from(
      JSON.stringify({
        version: 1,
        active: true,
        nextActionAt: "2026-02-01T10:15:00.000Z",
        kindRank: 0,
        id: earlier.intent.id,
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    ).toString("base64url");

    expect(
      (await listProjectAutomations({ ...unfiltered, cursor: v1 })).rows[0]?.id,
    ).toBe("z-recurring");
    await expect(
      listProjectAutomations({ ...selection, cursor: v1 }),
    ).rejects.toMatchObject({ code: "CONFIG" });
  });

  it("C12 continues from a tied cron binding to the event binding and excludes mentions", async () => {
    const { projectId } = await seed();
    const agentId = `automations:${projectId}`;
    const tie = new Date("2026-03-01T00:00:00.000Z");
    const [cronId, eventId, mentionId] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];

    await db.insert(schema.agents).values({
      id: agentId,
      packageName: "automations",
      versionLabel: "v1.0.0",
      origin: "git",
      name: "Maintenance",
      description: "Keeps the project healthy",
      workspace: "none",
      mode: "session",
      triggers: ["cron", "domain_event"],
      riskTier: "read_only",
      sourcePath: "/tmp/automations/maintenance.md",
    });
    await db.insert(schema.agentProjectLinks).values({ projectId, agentId });

    const binding = { agentId, projectId, enabled: false, updatedAt: tie };

    await db.insert(schema.agentSchedules).values([
      {
        ...binding,
        id: cronId,
        triggerType: "cron",
        cronExpr: "0 * * * *",
        timezone: "UTC",
        nextFireAt: tie,
      },
      {
        ...binding,
        id: eventId,
        triggerType: "event",
        eventMatch: { kinds: ["task.created"] },
      },
      { ...binding, id: mentionId, triggerType: "mention" },
    ]);

    const selection = { projectId, limit: 1, kind: "agent" } as const;
    const first = await listProjectAutomations(selection);

    expect(first.rows).toMatchObject([{ id: cronId, type: "agent_cron" }]);
    expect(first.nextCursor).not.toBeNull();
    const second = await listProjectAutomations({
      ...selection,
      cursor: first.nextCursor!,
    });

    expect(second.rows).toMatchObject([{ id: eventId, type: "agent_event" }]);
    expect(second.nextCursor).toBeNull();
  });

  it("projects recurring overlapPolicy/queueOnePending/queuedFireAt and agent_event eventFilters (ADR-240)", async () => {
    const fixture = await seed();
    const queuedAt = new Date("2026-06-10T09:15:00.000Z");
    const nextFireAt = new Date("2026-06-11T09:00:00.000Z");
    const recurringId = randomUUID();

    await db.insert(schema.runSchedules).values({
      id: recurringId,
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      name: "Catch-up schedule",
      cronExpr: "0 9 * * *",
      timezone: "Europe/Moscow",
      overlapPolicy: "queue_one",
      queueOnePending: true,
      queuedFireAt: queuedAt,
      enabled: true,
      nextFireAt,
    });

    const agentId = `automations-filters:${fixture.projectId}`;
    const eventScheduleId = randomUUID();

    await db.insert(schema.agents).values({
      id: agentId,
      packageName: "automations-filters",
      versionLabel: "v1.0.0",
      origin: "git",
      name: "Filtered Agent",
      description: "Reacts to filtered events",
      workspace: "none",
      mode: "session",
      triggers: ["domain_event"],
      riskTier: "read_only",
      sourcePath: "/tmp/automations/filtered.md",
    });
    await db.insert(schema.agentProjectLinks).values({
      projectId: fixture.projectId,
      agentId,
    });
    await db.insert(schema.agentSchedules).values({
      id: eventScheduleId,
      agentId,
      projectId: fixture.projectId,
      triggerType: "event",
      enabled: true,
      eventMatch: {
        kinds: ["run.failed"],
        filters: { flowIds: ["maintenance"], causes: ["budget_breach"] },
      },
    });

    const { rows } = await listProjectAutomations({
      projectId: fixture.projectId,
      limit: 50,
    });

    const recurringRow = rows.find((row) => row.id === recurringId);
    const agentEventRow = rows.find((row) => row.id === eventScheduleId);

    expect(recurringRow).toMatchObject({
      id: recurringId,
      type: "recurring_task_schedule",
      overlapPolicy: "queue_one",
      queueOnePending: true,
      queuedFireAt: queuedAt.toISOString(),
    });
    expect(agentEventRow).toMatchObject({
      id: eventScheduleId,
      type: "agent_event",
      eventFilters: { flowIds: ["maintenance"], causes: ["budget_breach"] },
    });
  });
});
