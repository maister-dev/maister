import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as schema from "@/lib/db/schema";
import {
  listCoreSchedulerStatusRows,
  listSchedulerStatusPage,
  listSchedulerStatusRows,
} from "@/lib/queries/scheduler";
import {
  DEFAULT_DOMAIN_EVENT_DISPATCH_JOB_ID,
  DEFAULT_SYSTEM_SWEEP_JOB_ID,
} from "@/lib/scheduler/jobs";
import {
  createSchedulerJob,
  deleteSchedulerJob,
  updateSchedulerJob,
} from "@/lib/scheduler/job-admin";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "scheduler_admin_test",
  });
  pool = testDatabase.pool;
  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

async function clearJobs(): Promise<void> {
  await pool.query("DELETE FROM scheduler_jobs");
}

describe("scheduler job admin service integration", () => {
  beforeEach(async () => {
    await clearJobs();
  });

  // D1: the clock card must ALWAYS show the two core recovery jobs. The
  // general list is capped, so a project with many overdue jobs would push
  // them out of view — which is exactly when an operator needs to see them.
  it("D1: 200 overdue project jobs never hide the two core clock rows", async () => {
    await createSchedulerJob(
      {
        id: DEFAULT_SYSTEM_SWEEP_JOB_ID,
        jobKind: "system_sweep",
        cadenceIntervalSeconds: 120,
      },
      db,
    );
    await createSchedulerJob(
      {
        id: DEFAULT_DOMAIN_EVENT_DISPATCH_JOB_ID,
        jobKind: "domain_event_dispatch",
        cadenceIntervalSeconds: 60,
      },
      db,
    );
    for (let index = 0; index < 200; index += 1) {
      await createSchedulerJob(
        {
          id: `overdue-${index}`,
          jobKind: "system_sweep",
          cadenceIntervalSeconds: 60,
        },
        db,
      );
    }
    // Every project job is due BEFORE the core rows, so `next_run_at ASC`
    // ranks all 200 ahead of them.
    await pool.query(
      `UPDATE scheduler_jobs SET next_run_at = now() - interval '1 day'
       WHERE id LIKE 'overdue-%'`,
    );
    await pool.query(
      `UPDATE scheduler_jobs SET next_run_at = now() + interval '1 day'
       WHERE id IN ($1, $2)`,
      [DEFAULT_SYSTEM_SWEEP_JOB_ID, DEFAULT_DOMAIN_EVENT_DISPATCH_JOB_ID],
    );

    const paged = await listSchedulerStatusRows({ db });

    expect(paged.map((row) => row.id)).not.toContain(
      DEFAULT_SYSTEM_SWEEP_JOB_ID,
    );

    const core = await listCoreSchedulerStatusRows({ db });

    expect(core.map((row) => row.id).sort()).toEqual(
      [
        DEFAULT_SYSTEM_SWEEP_JOB_ID,
        DEFAULT_DOMAIN_EVENT_DISPATCH_JOB_ID,
      ].sort(),
    );
    for (const row of core) {
      expect(row.nextRunAt).toBeInstanceOf(Date);
    }
  });

  it("C17 counts before paging and finds disabled jobs beyond the old limit", async () => {
    await pool.query(
      `INSERT INTO scheduler_jobs(id, job_kind, cadence_interval_seconds, next_run_at)
       SELECT 'due-' || lpad(n::text, 3, '0'), 'system_sweep', 60, '2026-01-01'::timestamptz
       FROM generate_series(1, 203) n`,
    );
    await pool.query(
      `INSERT INTO scheduler_jobs(id, job_kind, cadence_interval_seconds, next_run_at, disabled_at)
       VALUES ('disabled-match', 'domain_event_dispatch', 60, '2026-02-01', '2026-02-01')`,
    );
    await pool.query(
      `INSERT INTO scheduler_job_runs(id,job_id,job_kind,status,claimed_at,lease_expires_at,error_code)
       VALUES ('attempt-a','disabled-match','domain_event_dispatch','Succeeded','2026-02-01','2026-02-01',NULL),
              ('attempt-b','disabled-match','domain_event_dispatch','Failed','2026-02-01','2026-02-01','fixture-failure')`,
    );
    const head = await listSchedulerStatusRows({ db, limit: 200 });
    const input = { db: testDatabase.db, page: 999 };
    const all = await listSchedulerStatusPage(input);
    const disabled = await listSchedulerStatusPage({
      ...input,
      jobKind: "domain_event_dispatch",
      state: "disabled",
    });
    const empty = await listSchedulerStatusPage({
      ...input,
      jobKind: "domain_event_dispatch",
      state: "active",
    });

    expect(head).toHaveLength(200);
    expect(head.map(({ id }) => id)).not.toContain("disabled-match");
    expect(all).toMatchObject({ total: 204, page: 5, pageCount: 5 });
    expect(all.rows.map(({ id }) => id)).toEqual([
      "due-201",
      "due-202",
      "due-203",
      "disabled-match",
    ]);
    expect(disabled).toMatchObject({
      total: 1,
      page: 1,
      rows: [
        {
          id: "disabled-match",
          lastStatus: "Failed",
          lastErrorCode: "fixture-failure",
        },
      ],
    });
    expect(empty).toMatchObject({ total: 0, page: 1, rows: [] });
  });

  it("creates a job that surfaces in the status list", async () => {
    await createSchedulerJob(
      {
        id: "sweep-1",
        jobKind: "system_sweep",
        cadenceIntervalSeconds: 120,
      },
      db,
    );

    const rows = await listSchedulerStatusRows({ db });
    const row = rows.find((r) => r.id === "sweep-1");

    expect(row).toBeDefined();
    expect(row?.jobKind).toBe("system_sweep");
    expect(row?.cadenceIntervalSeconds).toBe(120);
    expect(row?.maxFailures).toBe(3);
    expect(row?.disabledAt).toBeNull();
  });

  it("defaults agent_tick max_failures from the env knob", async () => {
    process.env.MAISTER_SCHEDULER_AGENT_TICK_MAX_FAILURES = "5";

    await createSchedulerJob(
      { id: "agent-1", jobKind: "agent_tick", cadenceIntervalSeconds: 60 },
      db,
    );

    const rows = await listSchedulerStatusRows({ db });

    expect(rows.find((r) => r.id === "agent-1")?.maxFailures).toBe(5);

    delete process.env.MAISTER_SCHEDULER_AGENT_TICK_MAX_FAILURES;
  });

  it("rejects a command job with a malformed target", async () => {
    await expect(
      createSchedulerJob(
        {
          id: "bad-cmd",
          jobKind: "command",
          target: { commandKind: "http_ping" },
          cadenceIntervalSeconds: 60,
        },
        db,
      ),
    ).rejects.toMatchObject({ code: "CONFIG" });
  });

  it("refuses a duplicate job id with CONFLICT", async () => {
    await createSchedulerJob(
      { id: "dup", jobKind: "system_sweep", cadenceIntervalSeconds: 60 },
      db,
    );

    await expect(
      createSchedulerJob(
        { id: "dup", jobKind: "system_sweep", cadenceIntervalSeconds: 60 },
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "scheduler_job_id_in_use" },
    });
  });

  it("disables then re-enables a job, resetting consecutive failures", async () => {
    await createSchedulerJob(
      { id: "toggle", jobKind: "system_sweep", cadenceIntervalSeconds: 60 },
      db,
    );
    await pool.query(
      "UPDATE scheduler_jobs SET consecutive_failures = 2 WHERE id = 'toggle'",
    );

    await updateSchedulerJob("toggle", { enabled: false }, db);
    let row = (await listSchedulerStatusRows({ db })).find(
      (r) => r.id === "toggle",
    );

    expect(row?.disabledAt).not.toBeNull();

    await updateSchedulerJob("toggle", { enabled: true }, db);
    row = (await listSchedulerStatusRows({ db })).find(
      (r) => r.id === "toggle",
    );

    expect(row?.disabledAt).toBeNull();
    expect(row?.consecutiveFailures).toBe(0);
  });

  it("updates cadence and rejects a not-found update", async () => {
    await createSchedulerJob(
      { id: "cad", jobKind: "system_sweep", cadenceIntervalSeconds: 60 },
      db,
    );

    await updateSchedulerJob("cad", { cadenceIntervalSeconds: 900 }, db);
    const row = (await listSchedulerStatusRows({ db })).find(
      (r) => r.id === "cad",
    );

    expect(row?.cadenceIntervalSeconds).toBe(900);

    await expect(
      updateSchedulerJob("missing", { cadenceIntervalSeconds: 30 }, db),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
  });

  it("deletes a job and then reports not found", async () => {
    await createSchedulerJob(
      { id: "del", jobKind: "system_sweep", cadenceIntervalSeconds: 60 },
      db,
    );

    await deleteSchedulerJob("del", db);

    expect(
      (await listSchedulerStatusRows({ db })).find((r) => r.id === "del"),
    ).toBeUndefined();
    await expect(deleteSchedulerJob("del", db)).rejects.toMatchObject({
      code: "PRECONDITION",
    });
  });

  it("keeps a project delivery scanner system-managed", async () => {
    await db.insert(schema.schedulerJobs).values({
      id: "repo_delivery_scan.project-1",
      jobKind: "repo_delivery_scan",
      target: { projectId: "project-1" },
      cadenceIntervalSeconds: 3_600,
      nextRunAt: new Date(),
      maxFailures: 3,
    });

    await expect(
      deleteSchedulerJob("repo_delivery_scan.project-1", db),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "scheduler_job_system_managed" },
    });

    const rows = await listSchedulerStatusRows({ db });

    expect(rows.some((row) => row.id === "repo_delivery_scan.project-1")).toBe(
      true,
    );
  });
});
