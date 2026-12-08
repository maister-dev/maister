import { randomUUID } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  listActiveSchedulerProjects,
  listSchedulerRunScheduleOverviewRows,
  listSchedulerScheduledLaunchOverviewRows,
  listSchedulerStatusPage,
  listSystemSingletonSchedulerStatusRows,
} from "@/lib/queries/scheduler";
import {
  createSchedulerJob,
  deleteSchedulerJob,
  updateSchedulerJob,
} from "@/lib/scheduler/job-admin";
import { SEEDED_SINGLETON_JOB_IDS } from "@/lib/scheduler/job-catalog";
import { parseSchedulerTargetForDisplay } from "@/lib/scheduler/job-targets";
import {
  claimDueJobs,
  disableArchivedPrStateScanJobs,
  disableArchivedProjectSchedulerJobs,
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

      // Rejects blank/whitespace-only cron_expr, overlong cron_expr (>100), blank/whitespace timezone,
      // timezone without cron, overlong timezone (>64), and cadence <= 0
      for (const [id, cadence, cron, tz] of [
        ["bad-blank-cron", null, "   ", "UTC"],
        ["bad-tab-cron", null, "\t\n\r", "UTC"],
        ["bad-long-cron", null, "a".repeat(101), "UTC"],
        ["bad-blank-tz", null, "0 9 * * *", "   "],
        ["bad-tab-tz", null, "0 9 * * *", "\t\n"],
        ["bad-tz-no-cron", null, null, "UTC"],
        ["bad-long-tz", null, "0 9 * * *", "a".repeat(65)],
        ["bad-zero-cadence", 0, null, null],
        ["bad-neg-cadence", -5, null, null],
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
        `SELECT disabled_at, lease_expires_at, consecutive_failures, max_failures FROM scheduler_jobs WHERE id = 'corrupt-cron'`,
      );

      expect(corruptAfter[0].disabled_at).not.toBeNull();
      expect(corruptAfter[0].lease_expires_at).toBeNull();
      expect(corruptAfter[0].consecutive_failures).toBeGreaterThanOrEqual(
        corruptAfter[0].max_failures,
      );
      const { rows: corruptAttempt } = await pool.query(
        `SELECT status, error_code, finished_at FROM scheduler_job_runs WHERE job_id = 'corrupt-cron' ORDER BY created_at DESC LIMIT 1`,
      );

      expect(corruptAttempt[0]).toMatchObject({
        status: "Failed",
        error_code: "CONFIG",
      });
      expect(corruptAttempt[0].finished_at).not.toBeNull();

      // Claiming a cron job with dueThrough > now (e.g. backward clock step) anchors on max(now, previous_next_run_at) so the same slot never fires twice
      await createSchedulerJob(
        {
          id: "cron-backward-clock",
          jobKind: "command",
          target: { commandKind: "http_ping", url: "https://example.com/clk" },
          cronExpr: "0 12 * * *",
          timezone: "UTC",
          nextRunAt: new Date("2026-03-10T12:00:00.000Z"),
        },
        db,
      );
      const [backwardClaim] = await claimDueJobs({
        now: new Date("2026-03-10T11:59:55.000Z"),
        dueThrough: new Date("2026-03-10T12:00:00.000Z"),
        jobKind: "command",
        db,
      });

      expect(backwardClaim?.id).toBe("cron-backward-clock");
      expect(backwardClaim?.nextRunAt.toISOString()).toBe(
        "2026-03-11T12:00:00.000Z",
      );

      // Manual admin disable on BOTH per-project scanners persists across ensure* ticks,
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
      await updateSchedulerJob(prScanId, { enabled: false }, db);
      await ensureRepoDeliveryScanJobs({ db });
      await ensurePrStateScanJobs({ db });
      const { rows: manualDisabledScans } = await pool.query(
        `SELECT id, disabled_at FROM scheduler_jobs WHERE id = ANY($1::text[])`,
        [[repoScanId, prScanId]],
      );

      expect(manualDisabledScans).toHaveLength(2);
      for (const scan of manualDisabledScans) {
        expect(scan.disabled_at).not.toBeNull();
      }

      // Re-enable manually -> recomputes next_run_at cleanly from now (strictly after beforeReenable, no longer 2099-06-01)
      const beforeReenable = new Date();

      await updateSchedulerJob(repoScanId, { enabled: true }, db);
      await updateSchedulerJob(prScanId, { enabled: true }, db);
      const { rows: reenabledScan } = await pool.query(
        `SELECT disabled_at, next_run_at FROM scheduler_jobs WHERE id = $1`,
        [repoScanId],
      );

      expect(reenabledScan[0].disabled_at).toBeNull();
      const reenabledNext = new Date(reenabledScan[0].next_run_at);

      expect(reenabledNext.getTime()).toBeGreaterThan(beforeReenable.getTime());
      expect(reenabledNext.getUTCFullYear()).toBeLessThan(2099);

      // Archive projectA -> disables scanner with archivedDisabled marker; unarchive -> re-enables!
      // Test BOTH future next_run_at (preserved) AND past next_run_at (recomputed to next cron fire, not immediate)
      const pastNextRun = new Date("2020-01-01T00:00:00.000Z");

      await updateSchedulerJob(
        prScanId,
        { cronExpr: "0 10 * * *", timezone: "UTC", nextRunAt: futureNextRun },
        db,
      );
      await updateSchedulerJob(
        repoScanId,
        { cronExpr: "0 11 * * *", timezone: "UTC", nextRunAt: pastNextRun },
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
      const unarchiveNow = new Date("2026-06-01T08:00:00.000Z");

      await ensureRepoDeliveryScanJobs({ db, now: unarchiveNow });
      await ensurePrStateScanJobs({ db, now: unarchiveNow });

      const { rows: unarchivedPr } = await pool.query(
        `SELECT disabled_at, next_run_at, target FROM scheduler_jobs WHERE id = $1`,
        [prScanId],
      );
      const { rows: unarchivedRepo } = await pool.query(
        `SELECT disabled_at, next_run_at, target FROM scheduler_jobs WHERE id = $1`,
        [repoScanId],
      );

      expect(unarchivedPr[0].disabled_at).toBeNull();
      expect(new Date(unarchivedPr[0].next_run_at).toISOString()).toBe(
        futureNextRun.toISOString(),
      );
      expect(unarchivedPr[0].target).not.toHaveProperty("archivedDisabled");

      expect(unarchivedRepo[0].disabled_at).toBeNull();
      expect(new Date(unarchivedRepo[0].next_run_at).toISOString()).toBe(
        "2026-06-01T11:00:00.000Z",
      );
      expect(unarchivedRepo[0].target).not.toHaveProperty("archivedDisabled");

      // No-op cron edit preserves next_run_at; switching back to interval clears cron_expr/timezone
      // AND clamps far-future next_run_at to <= now + cadenceIntervalSeconds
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

      const beforeSwitchToInterval = Date.now();

      await updateSchedulerJob(
        "interval-sweep-b",
        { cadenceIntervalSeconds: 180 },
        db,
      );
      const { rows: backToInterval } = await pool.query(
        `SELECT cadence_interval_seconds, cron_expr, timezone, next_run_at FROM scheduler_jobs WHERE id = 'interval-sweep-b'`,
      );

      expect(backToInterval[0]).toMatchObject({
        cadence_interval_seconds: 180,
        cron_expr: null,
        timezone: null,
      });
      expect(
        new Date(backToInterval[0].next_run_at).getTime(),
      ).toBeLessThanOrEqual(beforeSwitchToInterval + 190_000);

      // Bigint cadence advancement avoids PostgreSQL int4 overflow for large cadence + far-past next_run_at
      await createSchedulerJob(
        {
          id: "large-cadence-job",
          jobKind: "system_sweep",
          cadenceIntervalSeconds: 1_500_000_000,
          nextRunAt: new Date("1970-01-01T00:00:00.000Z"),
        },
        db,
      );
      const [largeClaim] = await claimDueJobs({
        now: new Date("2026-03-08T09:00:00.000Z"),
        jobKind: "system_sweep",
        limit: 1,
        db,
      });

      expect(largeClaim?.id).toBe("large-cadence-job");
      expect(largeClaim!.nextRunAt.getTime()).toBeGreaterThan(
        new Date("2026-03-08T09:00:00.000Z").getTime(),
      );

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
      ).rejects.toMatchObject({ code: "PRECONDITION" });

      // Seeded singleton deletion, target protection, reserved-ID mismatch, and corrupt-cron re-enable guards
      await expect(
        deleteSchedulerJob("system_sweep.default", db),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "scheduler_job_system_managed" },
      });
      await expect(
        deleteSchedulerJob("webhook_delivery.default", db),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "scheduler_job_system_managed" },
      });
      await expect(
        updateSchedulerJob("system_sweep.default", { target: {} }, db),
      ).rejects.toMatchObject({
        code: "CONFIG",
        details: { reason: "scheduler_job_target_invalid" },
      });
      await expect(
        createSchedulerJob(
          {
            id: "agent_tick.dispatcher",
            jobKind: "command",
            target: {
              commandKind: "http_ping",
              url: "https://example.com/healthz",
            },
            cadenceIntervalSeconds: 60,
          },
          db,
        ),
      ).rejects.toMatchObject({ code: "CONFIG" });
      // Re-enabling a corrupt-cron job fails with 422 both with and without explicit nextRunAt
      await expect(
        updateSchedulerJob("corrupt-cron", { enabled: true }, db),
      ).rejects.toMatchObject({
        code: "CONFIG",
        details: { reason: "scheduler_job_cadence_invalid" },
      });
      await expect(
        updateSchedulerJob(
          "corrupt-cron",
          { enabled: true, nextRunAt: new Date("2027-01-01T00:00:00Z") },
          db,
        ),
      ).rejects.toMatchObject({
        code: "CONFIG",
        details: { reason: "scheduler_job_cadence_invalid" },
      });
      // NUL byte inside target string field fails cleanly with 422 scheduler_job_target_invalid (not DB 500)
      await expect(
        createSchedulerJob(
          {
            id: "nul-target-url",
            jobKind: "command",
            target: {
              commandKind: "http_ping",
              url: "https://example.com/?q=\u0000",
            },
            cadenceIntervalSeconds: 60,
          },
          db,
        ),
      ).rejects.toMatchObject({
        code: "CONFIG",
        details: { reason: "scheduler_job_target_invalid" },
      });
      // Partial cron patch: timezone-only works on cron job and updates timezone/next_run_at; rejected on interval job
      await expect(
        updateSchedulerJob("interval-sweep-b", { timezone: "UTC" }, db),
      ).rejects.toMatchObject({
        code: "CONFIG",
        details: { reason: "scheduler_job_cadence_invalid" },
      });
      const { rows: beforeTzPatch } = await pool.query(
        `SELECT timezone, next_run_at FROM scheduler_jobs WHERE id = 'cron-healthcheck-a'`,
      );

      await updateSchedulerJob(
        "cron-healthcheck-a",
        { timezone: "Europe/Berlin" },
        db,
      );
      const { rows: afterTzPatch } = await pool.query(
        `SELECT timezone, next_run_at FROM scheduler_jobs WHERE id = 'cron-healthcheck-a'`,
      );

      expect(afterTzPatch[0].timezone).toBe("Europe/Berlin");
      expect(new Date(afterTzPatch[0].next_run_at).toISOString()).not.toBe(
        new Date(beforeTzPatch[0].next_run_at).toISOString(),
      );

      // revisionDigest reflects cronExpr/timezone edits on flow_run jobs + flow_run task validation & project_id derivation
      const taskId = randomUUID();
      const taskBId = randomUUID();

      await pool.query(
        `INSERT INTO tasks (id, project_id, number, title, prompt, status)
         VALUES ($1, $2, 1, 'Digest check', 'Check digest', 'Backlog'),
                ($3, $4, 2, 'Foreign task', 'Foreign', 'Backlog')`,
        [taskId, projectA, taskBId, projectB],
      );
      await expect(
        createSchedulerJob(
          {
            id: "mismatched-flow-job",
            jobKind: "flow_run",
            projectId: projectA,
            target: { taskId: taskBId },
            cadenceIntervalSeconds: 60,
          },
          db,
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION" });

      // Creating flow_run with omitted projectId derives project_id from the active task
      await createSchedulerJob(
        {
          id: "derived-project-flow-job",
          jobKind: "flow_run",
          target: { taskId: taskBId },
          cadenceIntervalSeconds: 60,
        },
        db,
      );
      const { rows: derivedFlowRows } = await pool.query(
        `SELECT project_id FROM scheduler_jobs WHERE id = 'derived-project-flow-job'`,
      );

      expect(derivedFlowRows[0].project_id).toBe(projectB);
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

      // Archived-project invariants for custom project-scoped scheduler_jobs + real SQL overview queries
      const archivedProjectJobId = "archived-proj-cmd";

      await createSchedulerJob(
        {
          id: archivedProjectJobId,
          jobKind: "command",
          projectId: projectB,
          target: { commandKind: "http_ping", url: "https://example.com/b" },
          cadenceIntervalSeconds: 60,
          nextRunAt: new Date("2020-01-01T00:00:00.000Z"),
        },
        db,
      );

      // Seed active/disabled run_schedules and scheduled_task_launches across projectA and projectB
      await pool.query(
        `INSERT INTO run_schedules (id, project_id, task_id, name, cron_expr, timezone, overlap_policy, enabled, next_fire_at)
         VALUES ('sched-a-active', $1, $2, 'Alpha Active', '0 9 * * *', 'UTC', 'skip', true, '2026-06-01T09:00:00Z'),
                ('sched-a-disabled', $1, $2, 'Alpha Paused', '0 9 * * *', 'UTC', 'skip', false, '2026-06-01T09:00:00Z'),
                ('sched-b-disabled', $3, $4, 'Beta Paused', '0 9 * * *', 'UTC', 'skip', false, '2026-06-01T09:00:00Z')`,
        [projectA, taskId, projectB, taskBId],
      );
      await pool.query(
        `INSERT INTO scheduled_task_launches (
           id, project_id, task_id, task_key, task_number, task_title,
           scheduled_local_time, timezone, scheduled_for_at, armed_at,
           launch_request, request_hash, idempotency_key, state, next_attempt_at, attempt_count
         ) VALUES
           ('launch-a-sched', $1, $2, 'ALP', 1, 'Digest check', '2026-06-01T10:00', 'UTC', '2026-06-01T10:00:00Z', now(), '{}'::jsonb, 'hash-1', 'idem-1', 'Scheduled', '2026-06-01T10:00:00Z', 0),
           ('launch-a-done', $1, $2, 'ALP', 1, 'Digest check', '2026-05-01T10:00', 'UTC', '2026-05-01T10:00:00Z', now(), '{}'::jsonb, 'hash-2', 'idem-2', 'Launched', NULL, 1),
           ('launch-b-sched', $3, $4, 'BET', 2, 'Foreign task', '2026-06-01T10:00', 'UTC', '2026-06-01T10:00:00Z', now(), '{}'::jsonb, 'hash-3', 'idem-3', 'Scheduled', '2026-06-01T10:00:00Z', 0)`,
        [projectA, taskId, projectB, taskBId],
      );

      // Archive projectB and verify create/update/claim/disable/queries all enforce archived_at IS NULL
      await pool.query(
        `UPDATE projects SET archived_at = now() WHERE id = $1`,
        [projectB],
      );

      await expect(
        createSchedulerJob(
          {
            id: "archived-create-job",
            jobKind: "system_sweep",
            projectId: projectB,
            cadenceIntervalSeconds: 60,
          },
          db,
        ),
      ).rejects.toMatchObject({ code: "PRECONDITION" });
      await expect(
        updateSchedulerJob(archivedProjectJobId, { enabled: true }, db),
      ).rejects.toMatchObject({ code: "PRECONDITION" });
      await expect(
        deleteSchedulerJob(archivedProjectJobId, db),
      ).rejects.toMatchObject({ code: "PRECONDITION" });
      await expect(
        updateSchedulerJob("derived-project-flow-job", { enabled: true }, db),
      ).rejects.toMatchObject({ code: "PRECONDITION" });

      const claimedArchivedCmd = await claimDueJobs({
        now: new Date("2026-03-08T09:00:00.000Z"),
        jobKind: "command",
        db,
      });

      expect(claimedArchivedCmd.map((j) => j.id)).not.toContain(
        archivedProjectJobId,
      );

      await disableArchivedProjectSchedulerJobs({ db });
      const { rows: archivedDisabledJobs } = await pool.query(
        `SELECT id, job_kind, disabled_at, target FROM scheduler_jobs WHERE id = ANY($1::text[])`,
        [[archivedProjectJobId, "derived-project-flow-job"]],
      );

      expect(archivedDisabledJobs).toHaveLength(2);
      for (const row of archivedDisabledJobs) {
        expect(row.disabled_at).not.toBeNull();
        // Non-scanner jobs MUST NOT get `archivedDisabled` written into strict `target` JSONB
        expect(row.target).not.toHaveProperty("archivedDisabled");
        expect(
          parseSchedulerTargetForDisplay({
            jobKind: row.job_kind,
            target: row.target,
          }).ok,
        ).toBe(true);
      }

      // listActiveSchedulerProjects excludes archived projectB
      const activeProjects = await listActiveSchedulerProjects({ db });

      expect(activeProjects.map((p) => p.id)).toEqual([projectA]);

      // listSchedulerStatusPage excludes archived-project jobs, projects projectSlug/Name, and filters __global__
      const activeNonSingletons = await listSchedulerStatusPage({
        excludeSeededSingletons: true,
        page: 1,
        db,
      });

      expect(activeNonSingletons.rows.map((r) => r.id)).not.toContain(
        archivedProjectJobId,
      );
      expect(
        activeNonSingletons.rows.find((r) => r.id === "cron-healthcheck-a"),
      ).toMatchObject({ projectId: projectA, projectSlug: expect.any(String) });

      const globalOnlyPage = await listSchedulerStatusPage({
        excludeSeededSingletons: true,
        projectId: "__global__",
        page: 1,
        db,
      });

      expect(globalOnlyPage.rows.length).toBeGreaterThan(0);
      expect(globalOnlyPage.rows.every((r) => r.projectId === null)).toBe(true);
      expect(globalOnlyPage.rows.map((r) => r.id)).toContain(
        "large-cadence-job",
      );

      // Overview queries execute real SQL (active/disabled/projectId/archived) + short-circuit __global__
      const activeSchedules = await listSchedulerRunScheduleOverviewRows({
        projectId: projectA,
        state: "active",
        db,
      });
      const disabledSchedules = await listSchedulerRunScheduleOverviewRows({
        projectId: projectA,
        state: "disabled",
        db,
      });

      expect(activeSchedules.map((r) => r.scheduleId)).toEqual([
        "sched-a-active",
      ]);
      expect(disabledSchedules.map((r) => r.scheduleId)).toEqual([
        "sched-a-disabled",
      ]);
      expect(
        (await listSchedulerRunScheduleOverviewRows({ db })).map(
          (r) => r.scheduleId,
        ),
      ).not.toContain("sched-b-disabled");

      const activeLaunches = await listSchedulerScheduledLaunchOverviewRows({
        projectId: projectA,
        state: "active",
        db,
      });
      const inactiveLaunches = await listSchedulerScheduledLaunchOverviewRows({
        projectId: projectA,
        state: "disabled",
        db,
      });

      expect(activeLaunches.map((r) => r.scheduledLaunchId)).toEqual([
        "launch-a-sched",
      ]);
      expect(inactiveLaunches.map((r) => r.scheduledLaunchId)).toEqual([
        "launch-a-done",
      ]);
      expect(
        (await listSchedulerScheduledLaunchOverviewRows({ db })).map(
          (r) => r.scheduledLaunchId,
        ),
      ).not.toContain("launch-b-sched");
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
