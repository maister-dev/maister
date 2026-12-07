import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  listSchedulerStatusPage,
  listSystemSingletonSchedulerStatusRows,
} from "@/lib/queries/scheduler";
import {
  createSchedulerJob,
  updateSchedulerJob,
} from "@/lib/scheduler/job-admin";
import { SEEDED_SINGLETON_JOB_IDS } from "@/lib/scheduler/job-catalog";
import {
  claimDueJobs,
  ensureDefaultSchedulerJobs,
} from "@/lib/scheduler/jobs";
import { seedProject } from "@/test-support/execution-host-seed";
import { upgradeMainTestDb } from "@/test-support/migration-upgrade";
import {
  startMainPostgresTestDb,
  startMainPostgresTestDbUpTo,
} from "@/test-support/pg-container";

describe("migration 0488 & cron+timezone scheduler_jobs (ADR-241, integration)", () => {
  it("upgrades existing interval rows cleanly from 0487 and enforces scheduler_jobs_schedule_shape_check", async () => {
    const predecessor = "0487_dialogue_attachments";
    const database = await startMainPostgresTestDbUpTo(
      { databaseName: "scheduler_cron_0488_upgrade" },
      predecessor,
    );

    try {
      const { pool } = database;
      const legacyId = `legacy-interval-${randomUUID().slice(0, 8)}`;

      await pool.query(
        `INSERT INTO scheduler_jobs (id, job_kind, target, cadence_interval_seconds, next_run_at)
         VALUES ($1, 'system_sweep', '{}'::jsonb, 45, now())`,
        [legacyId],
      );

      await upgradeMainTestDb(database, predecessor);

      const { rows } = await pool.query(
        `SELECT cadence_interval_seconds, cron_expr, timezone
         FROM scheduler_jobs WHERE id = $1`,
        [legacyId],
      );

      expect(rows).toEqual([
        { cadence_interval_seconds: 45, cron_expr: null, timezone: null },
      ]);

      // Rejects mixing interval + cron
      await expect(
        pool.query(
          `INSERT INTO scheduler_jobs (id, job_kind, target, cadence_interval_seconds, cron_expr, timezone, next_run_at)
           VALUES ('bad-both', 'system_sweep', '{}'::jsonb, 60, '0 9 * * *', 'UTC', now())`,
        ),
      ).rejects.toThrow(/scheduler_jobs_schedule_shape_check/);

      // Rejects neither interval nor cron
      await expect(
        pool.query(
          `INSERT INTO scheduler_jobs (id, job_kind, target, cadence_interval_seconds, cron_expr, timezone, next_run_at)
           VALUES ('bad-neither', 'system_sweep', '{}'::jsonb, NULL, NULL, NULL, now())`,
        ),
      ).rejects.toThrow(/scheduler_jobs_schedule_shape_check/);

      // Rejects cron without timezone
      await expect(
        pool.query(
          `INSERT INTO scheduler_jobs (id, job_kind, target, cadence_interval_seconds, cron_expr, timezone, next_run_at)
           VALUES ('bad-no-tz', 'system_sweep', '{}'::jsonb, NULL, '0 9 * * *', NULL, now())`,
        ),
      ).rejects.toThrow(/scheduler_jobs_schedule_shape_check/);
    } finally {
      await database.stop();
    }
  });

  it("creates/updates cron+tz jobs, refuses cron on singletons, filters by projectId, and advances next_run_at via croner", async () => {
    const database = await startMainPostgresTestDb({
      databaseName: "scheduler_cron_0488_runtime",
    });

    try {
      const { db, pool } = database;
      const projectA = await seedProject(db);
      const projectB = await seedProject(db);

      await ensureDefaultSchedulerJobs({ db });

      // All 9 seeded singletons appear in Clock Card query
      const singletons = await listSystemSingletonSchedulerStatusRows({ db });

      expect(singletons.map((row) => row.id).sort()).toEqual(
        [...SEEDED_SINGLETON_JOB_IDS].sort(),
      );

      // Refuses switching a seeded singleton to cron mode
      await expect(
        updateSchedulerJob(
          "system_sweep.default",
          { cronExpr: "0 9 * * *", timezone: "UTC" },
          db,
        ),
      ).rejects.toThrow(/interval/i);

      // Create a cron+tz engine job scoped to projectA
      const dueAt = new Date("2026-03-08T06:30:00.000Z"); // US spring-forward day
      const created = await createSchedulerJob(
        {
          id: "cron-healthcheck-a",
          jobKind: "command",
          projectId: projectA,
          target: {
            commandKind: "http_ping",
            url: "https://example.com/healthz",
          },
          cronExpr: "0 9 * * *",
          timezone: "America/New_York",
          nextRunAt: dueAt,
        },
        db,
      );

      expect(created.id).toBe("cron-healthcheck-a");

      // Create an interval job scoped to projectB
      await createSchedulerJob(
        {
          id: "interval-sweep-b",
          jobKind: "system_sweep",
          projectId: projectB,
          cadenceIntervalSeconds: 120,
          nextRunAt: new Date("2099-01-01T00:00:00.000Z"),
        },
        db,
      );

      // Unified query excludes seeded singletons and filters by projectId
      const pageA = await listSchedulerStatusPage({
        projectId: projectA,
        excludeSeededSingletons: true,
        page: 1,
        db,
      });

      expect(pageA.rows.some((r) => r.id === "cron-healthcheck-a")).toBe(true);
      expect(pageA.rows.some((r) => r.id === "interval-sweep-b")).toBe(false);
      expect(pageA.rows.some((r) => r.id === "system_sweep.default")).toBe(
        false,
      );
      const cronRow = pageA.rows.find((r) => r.id === "cron-healthcheck-a")!;

      expect(cronRow.cronExpr).toBe("0 9 * * *");
      expect(cronRow.timezone).toBe("America/New_York");
      expect(cronRow.cadenceIntervalSeconds).toBeNull();

      // Switch interval job to cron mode cleanly
      await updateSchedulerJob(
        "interval-sweep-b",
        { cronExpr: "*/30 * * * *", timezone: "UTC" },
        db,
      );
      const { rows: switched } = await pool.query(
        `SELECT cadence_interval_seconds, cron_expr, timezone FROM scheduler_jobs WHERE id = 'interval-sweep-b'`,
      );

      expect(switched).toEqual([
        {
          cadence_interval_seconds: null,
          cron_expr: "*/30 * * * *",
          timezone: "UTC",
        },
      ]);

      // Claim the due America/New_York cron job on DST spring-forward day (2026-03-08 09:00 EDT = 13:00Z)
      const claimed = await claimDueJobs({
        now: new Date("2026-03-08T07:00:00.000Z"),
        jobKind: "command",
        db,
      });

      expect(claimed).toHaveLength(1);
      expect(claimed[0]!.id).toBe("cron-healthcheck-a");
      expect(claimed[0]!.cronExpr).toBe("0 9 * * *");
      expect(claimed[0]!.timezone).toBe("America/New_York");
      expect(claimed[0]!.nextRunAt.toISOString()).toBe(
        "2026-03-08T13:00:00.000Z",
      );

      // Corrupted stored cron expression disables safely without throwing
      await pool.query(
        `INSERT INTO scheduler_jobs (id, job_kind, target, cadence_interval_seconds, cron_expr, timezone, next_run_at)
         VALUES ('corrupt-cron', 'command', '{"commandKind":"console_ping","host":"example.com"}'::jsonb, NULL, 'not-a-cron', 'UTC', '2020-01-01T00:00:00Z')`,
      );
      const corruptClaim = await claimDueJobs({
        now: new Date("2026-03-08T08:00:00.000Z"),
        jobKind: "command",
        db,
      });

      expect(corruptClaim).toHaveLength(0);
      const { rows: corruptAfter } = await pool.query(
        `SELECT disabled_at, consecutive_failures FROM scheduler_jobs WHERE id = 'corrupt-cron'`,
      );

      expect(corruptAfter[0].disabled_at).not.toBeNull();
      expect(corruptAfter[0].consecutive_failures).toBe(1);
    } finally {
      await database.stop();
    }
  });
});
