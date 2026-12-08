import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors-core";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schema>;
let service: typeof import("@/lib/run-schedules/service");
let queries: typeof import("@/lib/run-schedules/queries");

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "run_schedules_test",
  });
  db = testDatabase.db;

  service = await import("@/lib/run-schedules/service");
  queries = await import("@/lib/run-schedules/queries");
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

type SeedResult = {
  projectId: string;
  flowId: string;
  taskId: string;
  runnerId: string;
  userId: string;
  taskTitle: string;
};

async function seedBase(
  opts: { taskStatus?: "Backlog" | "Done" | "Abandoned" } = {},
): Promise<SeedResult> {
  const projectId = randomUUID();
  const flowId = randomUUID();
  const taskId = randomUUID();
  const runnerId = randomUUID();
  const userId = randomUUID();
  const slug = `proj-${projectId.slice(0, 8)}`;
  const taskTitle = `task-${taskId.slice(0, 8)}`;

  await db.insert(schema.users).values({
    id: userId,
    email: `${userId}@test.local`,
  });
  await db.insert(schema.projects).values({
    taskKey: `T${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
    id: projectId,
    slug,
    name: "Run Schedules Test",
    repoPath: `/tmp/${slug}`,
    maisterYamlPath: `/tmp/${slug}/maister.yaml`,
  });
  await db.insert(schema.platformAcpRunners).values({
    id: runnerId,
    adapter: "claude",
    capabilityAgent: "claude",
    model: "claude-sonnet-4-6",
    provider: { kind: "anthropic" },
  });
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "aif",
    source: "github.com/x/y",
    version: "v1.0.0",
    installedPath: "/tmp/flows/aif",
    manifest: { schemaVersion: 1, name: "aif", nodes: [] },
    schemaVersion: 1,
  });
  await db.insert(schema.tasks).values({
    number: Math.trunc(Math.random() * 1e9) + 1,
    id: taskId,
    projectId,
    title: taskTitle,
    prompt: "p",
    flowId,
    status: opts.taskStatus ?? "Backlog",
  });

  return { projectId, flowId, taskId, runnerId, userId, taskTitle };
}

function baseInput(seed: SeedResult) {
  return {
    projectId: seed.projectId,
    taskId: seed.taskId,
    name: "nightly",
    cronExpr: "*/5 * * * *",
    timezone: "UTC",
    actorUserId: seed.userId,
  };
}

async function scheduleRow(id: string): Promise<schema.RunSchedule> {
  const rows = await db
    .select()
    .from(schema.runSchedules)
    .where(eq(schema.runSchedules.id, id));

  expect(rows).toHaveLength(1);

  return rows[0];
}

async function expectCode(
  promise: Promise<unknown>,
  code: "PRECONDITION" | "CONFIG",
): Promise<void> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );

  expect(err).toBeInstanceOf(MaisterError);
  expect((err as MaisterError).code).toBe(code);
}

describe("run-schedule service (integration)", () => {
  it("createSchedule persists the row with defaults, future next_fire_at, and created_by", async () => {
    const seed = await seedBase();
    const before = new Date();
    const created = await service.createSchedule(baseInput(seed));

    expect(created.projectId).toBe(seed.projectId);
    expect(created.taskId).toBe(seed.taskId);
    expect(created.name).toBe("nightly");
    expect(created.cronExpr).toBe("*/5 * * * *");
    expect(created.timezone).toBe("UTC");
    expect(created.overlapPolicy).toBe("skip");
    expect(created.enabled).toBe(true);
    expect(created.runnerId).toBeNull();
    expect(created.createdByUserId).toBe(seed.userId);
    expect(created.queueOnePending).toBe(false);
    expect(created.queuedFireAt).toBeNull();
    expect(created.lastFiredAt).toBeNull();
    expect(created.nextFireAt.getTime()).toBeGreaterThan(before.getTime());

    const row = await scheduleRow(created.id);

    expect(row.nextFireAt.getTime()).toBe(created.nextFireAt.getTime());

    const fetched = await service.getScheduleForProject(
      seed.projectId,
      created.id,
    );

    expect(fetched?.id).toBe(created.id);
  });

  it("createSchedule rejects cross-project task, terminal (Done/Abandoned) task, bad cron, bad timezone, unknown runner", async () => {
    const seed = await seedBase();
    const foreign = await seedBase();
    const abandoned = await seedBase({ taskStatus: "Abandoned" });
    const done = await seedBase({ taskStatus: "Done" });

    await expectCode(
      service.createSchedule({ ...baseInput(seed), taskId: foreign.taskId }),
      "PRECONDITION",
    );
    await expectCode(
      service.createSchedule(baseInput(abandoned)),
      "PRECONDITION",
    );
    await expectCode(service.createSchedule(baseInput(done)), "PRECONDITION");
    await expectCode(
      service.createSchedule({ ...baseInput(seed), cronExpr: "not a cron" }),
      "CONFIG",
    );
    await expectCode(
      service.createSchedule({
        ...baseInput(seed),
        timezone: "Mars/Olympus_Mons",
      }),
      "CONFIG",
    );
    await expectCode(
      service.createSchedule({
        ...baseInput(seed),
        runnerId: "no-such-runner",
      }),
      "CONFIG",
    );

    const rows = await db
      .select()
      .from(schema.runSchedules)
      .where(eq(schema.runSchedules.projectId, seed.projectId));

    expect(rows).toHaveLength(0);
  });

  it("updateSchedule runnerId round-trips SET, CLEAR with explicit null, and RE-SET", async () => {
    const seed = await seedBase();
    const actor = { actorUserId: seed.userId };
    const created = await service.createSchedule(baseInput(seed));

    expect(created.runnerId).toBeNull();

    const set = await service.updateSchedule(
      seed.projectId,
      created.id,
      { runnerId: seed.runnerId },
      actor,
    );

    expect(set?.runnerId).toBe(seed.runnerId);
    expect((await scheduleRow(created.id)).runnerId).toBe(seed.runnerId);

    const cleared = await service.updateSchedule(
      seed.projectId,
      created.id,
      { runnerId: null },
      actor,
    );

    expect(cleared?.runnerId).toBeNull();
    expect((await scheduleRow(created.id)).runnerId).toBeNull();

    const reset = await service.updateSchedule(
      seed.projectId,
      created.id,
      { runnerId: seed.runnerId },
      actor,
    );

    expect(reset?.runnerId).toBe(seed.runnerId);
    expect((await scheduleRow(created.id)).runnerId).toBe(seed.runnerId);

    const untouched = await service.updateSchedule(
      seed.projectId,
      created.id,
      { name: "renamed" },
      actor,
    );

    expect(untouched?.runnerId).toBe(seed.runnerId);
  });

  it("pause (enabled:false) clears queue_one_pending and queued_fire_at", async () => {
    const seed = await seedBase();
    const created = await service.createSchedule(baseInput(seed));

    await db
      .update(schema.runSchedules)
      .set({
        queueOnePending: true,
        queuedFireAt: new Date("2026-06-09T10:00:00.000Z"),
      })
      .where(eq(schema.runSchedules.id, created.id));

    const paused = await service.updateSchedule(
      seed.projectId,
      created.id,
      { enabled: false },
      { actorUserId: seed.userId },
    );

    expect(paused?.enabled).toBe(false);
    expect(paused?.queueOnePending).toBe(false);
    expect(paused?.queuedFireAt).toBeNull();
  });

  it("resume (enabled:true) recomputes next_fire_at from now", async () => {
    const seed = await seedBase();
    const created = await service.createSchedule(baseInput(seed));
    const past = new Date("2026-01-01T00:00:00.000Z");

    await db
      .update(schema.runSchedules)
      .set({ enabled: false, nextFireAt: past })
      .where(eq(schema.runSchedules.id, created.id));

    const before = new Date();
    const resumed = await service.updateSchedule(
      seed.projectId,
      created.id,
      { enabled: true },
      { actorUserId: seed.userId },
    );

    expect(resumed?.enabled).toBe(true);
    expect(resumed?.nextFireAt.getTime()).toBeGreaterThan(before.getTime());
  });

  it("a redundant enabled:true on an already-active schedule does NOT re-arm next_fire_at", async () => {
    const seed = await seedBase();
    const created = await service.createSchedule(baseInput(seed));
    const due = new Date(Date.now() - 60_000);

    await db
      .update(schema.runSchedules)
      .set({ nextFireAt: due })
      .where(eq(schema.runSchedules.id, created.id));

    const updated = await service.updateSchedule(
      seed.projectId,
      created.id,
      { name: "renamed", enabled: true },
      { actorUserId: seed.userId },
    );

    expect(updated?.name).toBe("renamed");
    expect(updated?.enabled).toBe(true);
    // The due fire stays due — only the Paused→Active transition re-arms.
    expect(updated?.nextFireAt.getTime()).toBe(due.getTime());
  });

  it("cron/timezone change recomputes next_fire_at; a name-only patch does not", async () => {
    const seed = await seedBase();
    const actor = { actorUserId: seed.userId };
    const created = await service.createSchedule(baseInput(seed));
    const pinnedFireAt = new Date("2026-01-01T00:00:00.000Z");
    const pinnedUpdatedAt = new Date("2026-01-01T00:00:00.000Z");

    await db
      .update(schema.runSchedules)
      .set({ nextFireAt: pinnedFireAt, updatedAt: pinnedUpdatedAt })
      .where(eq(schema.runSchedules.id, created.id));

    const renamed = await service.updateSchedule(
      seed.projectId,
      created.id,
      { name: "renamed" },
      actor,
    );

    expect(renamed?.name).toBe("renamed");
    expect(renamed?.nextFireAt.getTime()).toBe(pinnedFireAt.getTime());
    expect(renamed?.updatedAt.getTime()).toBeGreaterThan(
      pinnedUpdatedAt.getTime(),
    );

    const beforeCronChange = new Date();
    const cronChanged = await service.updateSchedule(
      seed.projectId,
      created.id,
      { cronExpr: "0 12 * * *" },
      actor,
    );

    expect(cronChanged?.cronExpr).toBe("0 12 * * *");
    expect(cronChanged?.nextFireAt.getTime()).toBeGreaterThan(
      beforeCronChange.getTime(),
    );

    await db
      .update(schema.runSchedules)
      .set({ nextFireAt: pinnedFireAt })
      .where(eq(schema.runSchedules.id, created.id));

    const beforeTzChange = new Date();
    const tzChanged = await service.updateSchedule(
      seed.projectId,
      created.id,
      { timezone: "Europe/Berlin" },
      actor,
    );

    expect(tzChanged?.timezone).toBe("Europe/Berlin");
    expect(tzChanged?.nextFireAt.getTime()).toBeGreaterThan(
      beforeTzChange.getTime(),
    );

    await expectCode(
      service.updateSchedule(
        seed.projectId,
        created.id,
        { cronExpr: "not a cron" },
        actor,
      ),
      "CONFIG",
    );
  });

  it("updateSchedule and deleteSchedule with a foreign projectId return null/false and change nothing", async () => {
    const seed = await seedBase();
    const foreign = await seedBase();
    const created = await service.createSchedule(baseInput(seed));

    const updated = await service.updateSchedule(
      foreign.projectId,
      created.id,
      { name: "hijacked" },
      { actorUserId: foreign.userId },
    );

    expect(updated).toBeNull();

    const deleted = await service.deleteSchedule(
      foreign.projectId,
      created.id,
      {
        actorUserId: foreign.userId,
      },
    );

    expect(deleted).toBe(false);

    const row = await scheduleRow(created.id);

    expect(row.name).toBe("nightly");
    expect(
      await service.getScheduleForProject(foreign.projectId, created.id),
    ).toBeNull();
  });

  it("deleteSchedule removes the row and listProjectSchedules omits it", async () => {
    const seed = await seedBase();
    const keep = await service.createSchedule({
      ...baseInput(seed),
      name: "keep",
    });
    const drop = await service.createSchedule({
      ...baseInput(seed),
      name: "drop",
    });

    await db
      .update(schema.runSchedules)
      .set({ createdAt: new Date("2026-01-01T00:00:00.000Z") })
      .where(eq(schema.runSchedules.id, keep.id));
    await db
      .update(schema.runSchedules)
      .set({ createdAt: new Date("2026-01-02T00:00:00.000Z") })
      .where(eq(schema.runSchedules.id, drop.id));

    const beforeDelete = await queries.listProjectSchedules(seed.projectId);

    expect(beforeDelete.map((s) => s.id)).toEqual([keep.id, drop.id]);

    const deleted = await service.deleteSchedule(seed.projectId, drop.id, {
      actorUserId: seed.userId,
    });

    expect(deleted).toBe(true);

    const afterDelete = await queries.listProjectSchedules(seed.projectId);

    expect(afterDelete.map((s) => s.id)).toEqual([keep.id]);
  });

  it("listProjectSchedules projects the exact DTO with task title and last run status", async () => {
    const seed = await seedBase();
    const created = await service.createSchedule({
      ...baseInput(seed),
      runnerId: seed.runnerId,
    });

    const [dto] = await queries.listProjectSchedules(seed.projectId);
    const expectedKeys = [
      "id",
      "name",
      "taskId",
      "taskTitle",
      "cronExpr",
      "timezone",
      "overlapPolicy",
      "runnerId",
      "enabled",
      "nextFireAt",
      "queueOnePending",
      "queuedFireAt",
      "lastFiredAt",
      "lastFireOutcome",
      "lastFireError",
      "lastRunId",
      "lastRunStatus",
      "createdAt",
      "updatedAt",
    ].sort();

    expect(Object.keys(dto).sort()).toEqual(expectedKeys);
    expect(dto.id).toBe(created.id);
    expect(dto.taskId).toBe(seed.taskId);
    expect(dto.taskTitle).toBe(seed.taskTitle);
    expect(dto.runnerId).toBe(seed.runnerId);
    expect(dto.lastRunId).toBeNull();
    expect(dto.lastRunStatus).toBeNull();
    expect(dto.lastFiredAt).toBeNull();
    expect(dto.queuedFireAt).toBeNull();
    expect(dto.nextFireAt).toBe(new Date(dto.nextFireAt).toISOString());
    expect(dto.createdAt).toBe(new Date(dto.createdAt).toISOString());
    expect(dto.updatedAt).toBe(new Date(dto.updatedAt).toISOString());

    const runId = randomUUID();

    await db.insert(schema.runs).values({
      id: runId,
      projectId: seed.projectId,
      taskId: seed.taskId,
      flowId: seed.flowId,
      status: "Review",
      flowVersion: "v1.0.0",
    });
    await db
      .update(schema.runSchedules)
      .set({
        lastRunId: runId,
        lastFiredAt: new Date("2026-06-09T10:00:00.000Z"),
        lastFireOutcome: "launched",
      })
      .where(eq(schema.runSchedules.id, created.id));

    const [withRun] = await queries.listProjectSchedules(seed.projectId);

    expect(withRun.lastRunId).toBe(runId);
    expect(withRun.lastRunStatus).toBe("Review");
    expect(withRun.lastFireOutcome).toBe("launched");
    expect(withRun.lastFiredAt).toBe("2026-06-09T10:00:00.000Z");
  });

  it("derives default schedule name from tasks.title when omitted/blank, supports clearable name on PATCH, and scopes getProjectScheduleDTO", async () => {
    const seed = await seedBase();
    const foreign = await seedBase();
    const actor = { actorUserId: seed.userId };

    const createdOmitted = await service.createSchedule({
      projectId: seed.projectId,
      taskId: seed.taskId,
      cronExpr: "0 9 * * 1-5",
      timezone: "UTC",
      actorUserId: seed.userId,
    });

    expect(createdOmitted.name).toBe(seed.taskTitle);
    expect(createdOmitted.name).not.toContain("0 9");

    const customRenamed = await service.updateSchedule(
      seed.projectId,
      createdOmitted.id,
      { name: "Custom label" },
      actor,
    );

    expect(customRenamed?.name).toBe("Custom label");

    // Clear with null -> re-derives from tasks.title
    const clearedNull = await service.updateSchedule(
      seed.projectId,
      createdOmitted.id,
      { name: null },
      actor,
    );

    expect(clearedNull?.name).toBe(seed.taskTitle);

    // Set again, then clear with blank string -> re-derives from tasks.title
    await service.updateSchedule(
      seed.projectId,
      createdOmitted.id,
      { name: "Another label" },
      actor,
    );
    const clearedBlank = await service.updateSchedule(
      seed.projectId,
      createdOmitted.id,
      { name: "   " },
      actor,
    );

    expect(clearedBlank?.name).toBe(seed.taskTitle);

    // Later cron-only PATCH preserves name verbatim
    const cronOnly = await service.updateSchedule(
      seed.projectId,
      createdOmitted.id,
      { cronExpr: "0 18 * * *" },
      actor,
    );

    expect(cronOnly?.name).toBe(seed.taskTitle);
    expect(cronOnly?.cronExpr).toBe("0 18 * * *");

    // Project-scoped single DTO read
    const ownedDto = await queries.getProjectScheduleDTO(
      seed.projectId,
      createdOmitted.id,
    );
    const foreignDto = await queries.getProjectScheduleDTO(
      foreign.projectId,
      createdOmitted.id,
    );

    expect(ownedDto?.id).toBe(createdOmitted.id);
    expect(foreignDto).toBeNull();

    // Code-point-safe custom name truncation (never splits an emoji surrogate pair)
    const emojiName = `${"x".repeat(119)}🚀tail`;
    const renamedEmoji = await service.updateSchedule(
      seed.projectId,
      createdOmitted.id,
      { name: emojiName },
      actor,
    );

    expect(renamedEmoji?.name).toBe(`${"x".repeat(119)}🚀`);

    // Invalid timezone and unknown runnerId are refused with CONFIG
    await expect(
      service.updateSchedule(
        seed.projectId,
        createdOmitted.id,
        { timezone: "Mars/Olympus" },
        actor,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });
    await expect(
      service.updateSchedule(
        seed.projectId,
        createdOmitted.id,
        { runnerId: "nonexistent-runner-id" },
        actor,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });

    // True FOR UPDATE contention test on dependent fields:
    // Hold a row lock updating cron_expr -> "0 14 * * *" while a concurrent
    // updateSchedule changes timezone -> "Europe/Berlin". Prove updateSchedule
    // waits for the lock and recomputes nextFireAt from the committed cron_expr
    // ("0 14 * * *") + new timezone ("Europe/Berlin"), not the stale pre-lock cron.
    const lockClient = await testDatabase.pool.connect();
    let tzUpdateSettledBeforeCommit = false;

    try {
      await lockClient.query("BEGIN");
      await lockClient.query(
        `SELECT id FROM run_schedules WHERE id = $1 FOR UPDATE`,
        [createdOmitted.id],
      );

      const { rows: lockPidRows } = await lockClient.query<{ pid: number }>(
        `SELECT pg_backend_pid() AS pid`,
      );
      const holderPid = lockPidRows[0]!.pid;

      const tzUpdatePromise = service
        .updateSchedule(
          seed.projectId,
          createdOmitted.id,
          { timezone: "Europe/Berlin", overlapPolicy: "queue_one" },
          actor,
        )
        .then((res) => {
          tzUpdateSettledBeforeCommit = true;

          return res;
        });

      // Deterministically wait until Postgres reports tzUpdatePromise is blocked on holderPid's row lock
      const deadline = Date.now() + 5_000;
      let blocked = false;

      while (Date.now() < deadline) {
        const { rows: waiters } = await testDatabase.pool.query<{
          pid: number;
        }>(
          `SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`,
          [holderPid],
        );

        if (waiters.length > 0) {
          blocked = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      expect(blocked).toBe(true);
      expect(tzUpdateSettledBeforeCommit).toBe(false);

      await lockClient.query(
        `UPDATE run_schedules SET cron_expr = '0 14 * * *' WHERE id = $1`,
        [createdOmitted.id],
      );
      await lockClient.query("COMMIT");

      const updated = await tzUpdatePromise;

      expect(updated).not.toBeNull();
      expect(updated?.cronExpr).toBe("0 14 * * *");
      expect(updated?.timezone).toBe("Europe/Berlin");
      expect(updated?.overlapPolicy).toBe("queue_one");
      const { nextFireAt } = await import("@/lib/run-schedules/cron");
      const expectedNext = nextFireAt(
        "0 14 * * *",
        "Europe/Berlin",
        new Date(updated!.updatedAt.getTime() - 1000),
      );

      expect(
        Math.abs(updated!.nextFireAt.getTime() - expectedNext.getTime()),
      ).toBeLessThanOrEqual(60_000);
    } finally {
      await lockClient.query("ROLLBACK").catch(() => {});
      lockClient.release();
    }
  });

  it("ADR-241 admin queries (getScheduleById, listAdminSchedules, getAdminRunScheduleOptions) and archived-project guards execute against Postgres", async () => {
    const activeA = await seedBase();
    const activeB = await seedBase();
    const archivedSeed = await seedBase();

    // Seed a Done task and a disabled runner to verify option filtering
    const doneTaskId = randomUUID();
    const disabledRunnerId = randomUUID();

    await db.insert(schema.tasks).values({
      id: doneTaskId,
      projectId: activeA.projectId,
      number: 99,
      title: "Completed task",
      prompt: "done",
      status: "Done",
    });
    await db.insert(schema.platformAcpRunners).values({
      id: disabledRunnerId,
      adapter: "codex",
      capabilityAgent: "codex",
      model: "gpt-disabled",
      provider: { kind: "openai" },
      enabled: false,
    });

    const schedActive = await service.createSchedule({
      ...baseInput(activeA),
      name: "Alpha Active",
      enabled: true,
    });
    const schedDisabled = await service.createSchedule({
      ...baseInput(activeB),
      name: "Beta Paused",
      enabled: false,
    });
    const schedArchived = await service.createSchedule({
      ...baseInput(archivedSeed),
      name: "Soon Archived",
      enabled: true,
    });

    // Archive archivedSeed project
    await db
      .update(schema.projects)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projects.id, archivedSeed.projectId));

    // getScheduleById & getActiveScheduleProjectId return active schedule and null for archived/missing
    const found = await queries.getScheduleById(schedActive.id);

    expect(found?.projectId).toBe(activeA.projectId);
    expect(found?.schedule.id).toBe(schedActive.id);
    expect(await queries.getScheduleById(schedArchived.id)).toBeNull();
    expect(await queries.getScheduleById("missing-id")).toBeNull();
    expect(await queries.getActiveScheduleProjectId(schedActive.id)).toBe(
      activeA.projectId,
    );
    expect(
      await queries.getActiveScheduleProjectId(schedArchived.id),
    ).toBeNull();
    expect(await queries.getActiveScheduleProjectId("missing-id")).toBeNull();

    // listAdminSchedules excludes archived projects, short-circuits __global__, and filters projectId/state
    expect(
      await queries.listAdminSchedules({ projectId: "__global__" }),
    ).toEqual([]);
    const onlyActiveA = await queries.listAdminSchedules({
      projectId: activeA.projectId,
      state: "active",
    });

    expect(onlyActiveA.map((s) => s.id)).toEqual([schedActive.id]);
    const onlyDisabledB = await queries.listAdminSchedules({
      projectId: activeB.projectId,
      state: "disabled",
    });

    expect(onlyDisabledB.map((s) => s.id)).toEqual([schedDisabled.id]);
    const allAdmin = await queries.listAdminSchedules({});

    expect(allAdmin.map((s) => s.id)).toContain(schedActive.id);
    expect(allAdmin.map((s) => s.id)).toContain(schedDisabled.id);
    expect(allAdmin.map((s) => s.id)).not.toContain(schedArchived.id);

    // getAdminRunScheduleOptions returns non-terminal tasks + enabled runners with formatted labels, null for archived/missing
    const opts = await queries.getAdminRunScheduleOptions(activeA.projectId);

    expect(opts).not.toBeNull();
    expect(opts!.project.id).toBe(activeA.projectId);
    expect(opts!.tasks.map((t) => t.id)).toEqual([activeA.taskId]);
    expect(opts!.tasks.map((t) => t.id)).not.toContain(doneTaskId);
    const matchingRunner = opts!.runners.find((r) => r.id === activeA.runnerId);

    expect(matchingRunner).toBeDefined();
    expect(matchingRunner!.label).toMatch(
      new RegExp(`^${activeA.runnerId} \\(.+ · .+\\)$`),
    );
    expect(opts!.runners.map((r) => r.id)).not.toContain(disabledRunnerId);
    expect(
      await queries.getAdminRunScheduleOptions(archivedSeed.projectId),
    ).toBeNull();
    expect(await queries.getAdminRunScheduleOptions("nonexistent")).toBeNull();

    // Archived-project write guards refuse createSchedule, updateSchedule, and deleteSchedule
    await expectCode(
      service.createSchedule(baseInput(archivedSeed)),
      "PRECONDITION",
    );
    expect(
      await service.updateSchedule(
        archivedSeed.projectId,
        schedArchived.id,
        { name: "Should not update" },
        { actorUserId: archivedSeed.userId },
      ),
    ).toBeNull();
    expect(
      await service.deleteSchedule(archivedSeed.projectId, schedArchived.id, {
        actorUserId: archivedSeed.userId,
      }),
    ).toBe(false);
  });
});
