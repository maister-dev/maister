import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  listSchedulerRunScheduleOverviewRows,
  listSchedulerScheduledLaunchOverviewRows,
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
  disableArchivedPrStateScanJobs,
  disableArchivedRepoDeliveryScanJobs,
  ensureDefaultSchedulerJobs,
  ensurePrStateScanJobs,
  ensureRepoDeliveryScanJobs,
} from "@/lib/scheduler/jobs";
import {
  assertStoredScheduledJobLaunchSource,
  loadScheduledJobLaunchScope,
} from "@/lib/scheduler/task-launch-source";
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

      // Rejects blank cron_expr, overlong cron_expr (>100), blank timezone, overlong timezone (>64), and cadence <= 0
      for (const [id, cadence, cron, tz] of [
        ["bad-blank-cron", null, "   ", "UTC"],
        ["bad-long-cron", null, "a".repeat(101), "UTC"],
        ["bad-blank-tz", null, "0 9 * * *", "   "],
        ["bad-long-tz", null, "0 9 * * *", "a".repeat(65)],
        ["bad-zero-cadence", 0, null, null],
      ] as const) {
        await expect(
          pool.query(
            `INSERT INTO scheduler_jobs (id, job_kind, target, cadence_interval_seconds, cron_expr, timezone, next_run_at)
             VALUES ($1, 'system_sweep', '{}'::jsonb, $2, $3, $4, now())`,
            [id, cadence, cron, tz],
          ),
        ).rejects.toThrow(/scheduler_jobs_schedule_shape_check/);
      }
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

      // Corrupted stored cron expression poison-disables safely, invokes onClaimedCronFailure,
      // and does NOT starve a healthy due job in the same limit=1 claim pass!
      await pool.query(
        `INSERT INTO scheduler_jobs (id, job_kind, target, cadence_interval_seconds, cron_expr, timezone, next_run_at, max_failures)
         VALUES
           ('corrupt-cron', 'command', '{"commandKind":"console_ping","host":"example.com"}'::jsonb, NULL, 'not-a-cron', 'UTC', '2020-01-01T00:00:00Z', 3),
           ('healthy-after-corrupt', 'command', '{"commandKind":"console_ping","host":"example.com"}'::jsonb, 60, NULL, NULL, '2020-01-02T00:00:00Z', 3)`,
      );
      const cronFailures: Array<{ jobId: string; errorCode: string }> = [];
      const claimAfterCorrupt = await claimDueJobs({
        now: new Date("2026-03-08T08:00:00.000Z"),
        jobKind: "command",
        limit: 1,
        onClaimedCronFailure: (failure) => {
          cronFailures.push({
            jobId: failure.jobId,
            errorCode: failure.errorCode,
          });
        },
        db,
      });

      expect(cronFailures).toEqual([
        { jobId: "corrupt-cron", errorCode: "CONFIG" },
      ]);
      expect(claimAfterCorrupt).toHaveLength(1);
      expect(claimAfterCorrupt[0]!.id).toBe("healthy-after-corrupt");

      const { rows: corruptAfter } = await pool.query(
        `SELECT disabled_at, consecutive_failures, max_failures FROM scheduler_jobs WHERE id = 'corrupt-cron'`,
      );

      expect(corruptAfter[0].disabled_at).not.toBeNull();
      expect(corruptAfter[0].consecutive_failures).toBeGreaterThanOrEqual(
        corruptAfter[0].max_failures,
      );

      // Manual admin disable on per-project scanners persists across ensure* ticks,
      // whereas archive -> unarchive still re-enables and preserves cron next_run_at.
      const repoScanId = `repo_delivery_scan.${projectA}`;
      const prScanId = `pr_state_scan.${projectA}`;
      const futureNextRun = new Date("2099-06-01T09:00:00.000Z");

      await updateSchedulerJob(
        repoScanId,
        {
          cronExpr: "0 9 * * *",
          timezone: "UTC",
          nextRunAt: futureNextRun,
          enabled: false,
        },
        db,
      );
      await ensureRepoDeliveryScanJobs({ db });
      const { rows: manualDisabledScan } = await pool.query(
        `SELECT disabled_at, next_run_at FROM scheduler_jobs WHERE id = $1`,
        [repoScanId],
      );

      expect(manualDisabledScan[0].disabled_at).not.toBeNull();

      // Re-enable manually -> recomputes next_run_at cleanly
      await updateSchedulerJob(repoScanId, { enabled: true }, db);

      // Archive projectA -> disables scanner with archivedDisabled marker; unarchive -> re-enables!
      await updateSchedulerJob(
        prScanId,
        { cronExpr: "0 10 * * *", timezone: "UTC", nextRunAt: futureNextRun },
        db,
      );
      await pool.query(
        `UPDATE projects SET archived_at = now() WHERE id = $1`,
        [projectA],
      );
      await disableArchivedRepoDeliveryScanJobs({ db });
      await disableArchivedPrStateScanJobs({ db });
      await pool.query(`UPDATE projects SET archived_at = NULL WHERE id = $1`, [
        projectA,
      ]);
      await ensureRepoDeliveryScanJobs({ db });
      await ensurePrStateScanJobs({ db });

      const { rows: unarchivedPr } = await pool.query(
        `SELECT disabled_at, next_run_at, target FROM scheduler_jobs WHERE id = $1`,
        [prScanId],
      );

      expect(unarchivedPr[0].disabled_at).toBeNull();
      expect(new Date(unarchivedPr[0].next_run_at).toISOString()).toBe(
        futureNextRun.toISOString(),
      );
      expect(unarchivedPr[0].target).not.toHaveProperty("archivedDisabled");

      // No-op cron edit preserves next_run_at; switching back to interval clears cron_expr/timezone
      const fixedNext = new Date("2099-05-01T12:00:00.000Z");

      await updateSchedulerJob(
        "interval-sweep-b",
        { cronExpr: "*/30 * * * *", timezone: "UTC", nextRunAt: fixedNext },
        db,
      );
      await updateSchedulerJob(
        "interval-sweep-b",
        { cronExpr: "*/30 * * * *", timezone: "UTC", maxFailures: 5 },
        db,
      );
      const { rows: afterNoopCron } = await pool.query(
        `SELECT next_run_at, max_failures FROM scheduler_jobs WHERE id = 'interval-sweep-b'`,
      );

      expect(new Date(afterNoopCron[0].next_run_at).toISOString()).toBe(
        fixedNext.toISOString(),
      );
      expect(afterNoopCron[0].max_failures).toBe(5);

      await updateSchedulerJob(
        "interval-sweep-b",
        { cadenceIntervalSeconds: 180 },
        db,
      );
      const { rows: backToInterval } = await pool.query(
        `SELECT cadence_interval_seconds, cron_expr, timezone FROM scheduler_jobs WHERE id = 'interval-sweep-b'`,
      );

      expect(backToInterval).toEqual([
        { cadence_interval_seconds: 180, cron_expr: null, timezone: null },
      ]);

      // Creating a job with unknown or archived projectId throws PRECONDITION (not PG 23503)
      await expect(
        createSchedulerJob(
          {
            id: "unknown-proj-job",
            jobKind: "system_sweep",
            projectId: "non-existent-project",
            cadenceIntervalSeconds: 60,
          },
          db,
        ),
      ).rejects.toThrow(/active project not found/i);

      // revisionDigest reflects cronExpr/timezone edits on flow_run jobs
      const taskId = randomUUID();

      await pool.query(
        `INSERT INTO tasks (id, project_id, number, title, prompt, status)
         VALUES ($1, $2, 1, 'Digest check', 'Check digest', 'Backlog')`,
        [taskId, projectA],
      );
      await createSchedulerJob(
        {
          id: "digest-flow-job",
          jobKind: "flow_run",
          projectId: projectA,
          target: { taskId },
          cronExpr: "0 9 * * *",
          timezone: "UTC",
          nextRunAt: new Date("2020-01-01T00:00:00Z"),
        },
        db,
      );
      const [flowClaim] = await claimDueJobs({
        now: new Date("2026-03-08T09:00:00.000Z"),
        jobKind: "flow_run",
        db,
      });

      expect(flowClaim).toBeDefined();

      const scope1 = await loadScheduledJobLaunchScope(db, {
        jobId: "digest-flow-job",
        attemptId: flowClaim!.attemptId,
      });

      await updateSchedulerJob(
        "digest-flow-job",
        { cronExpr: "0 10 * * *", timezone: "Europe/Berlin" },
        db,
      );
      const scope2 = await loadScheduledJobLaunchScope(db, {
        jobId: "digest-flow-job",
        attemptId: flowClaim!.attemptId,
      });

      expect(scope2.snapshot.revisionDigest).not.toBe(
        scope1.snapshot.revisionDigest,
      );
      await expect(
        assertStoredScheduledJobLaunchSource(db, scope1.snapshot),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_source_changed" },
      });

      // Overview queries short-circuit __global__ and filter launches by state in SQL
      expect(
        await listSchedulerRunScheduleOverviewRows({
          projectId: "__global__",
          db,
        }),
      ).toEqual([]);
      expect(
        await listSchedulerScheduledLaunchOverviewRows({
          projectId: "__global__",
          state: "active",
          db,
        }),
      ).toEqual([]);
    } finally {
      await database.stop();
    }
  });
});
