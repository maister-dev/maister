import "server-only";

import type {
  SchedulerJobKind as DbSchedulerJobKind,
  SchedulerJobRunStatus,
} from "@/lib/db/schema";

import { sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { nextFireAt } from "@/lib/run-schedules/cron";
import {
  schedulerBudgetLimits,
  type SchedulerBudgetKey,
} from "@/lib/scheduler/budgets";
import { ALL_SCHEDULER_JOB_KINDS } from "@/lib/scheduler/job-catalog";

export type SchedulerJobKind = DbSchedulerJobKind;

export const SCHEDULER_JOB_KINDS = ALL_SCHEDULER_JOB_KINDS;
export const TERMINAL_SCHEDULER_JOB_RUN_STATUSES = [
  "Succeeded",
  "Failed",
  "Skipped",
] as const satisfies readonly SchedulerJobRunStatus[];
export type TerminalSchedulerJobRunStatus =
  (typeof TERMINAL_SCHEDULER_JOB_RUN_STATUSES)[number];

export type ClaimedSchedulerJob = {
  id: string;
  attemptId: string;
  jobKind: SchedulerJobKind;
  projectId: string | null;
  target: Record<string, unknown>;
  previousNextRunAt: Date;
  nextRunAt: Date;
  cadenceIntervalSeconds: number | null;
  cronExpr: string | null;
  timezone: string | null;
  leaseExpiresAt: Date;
};

export type ClaimedCronFailure = {
  attemptId: string;
  jobId: string;
  jobKind: SchedulerJobKind;
  errorCode: string;
  errorMessage: string;
};

export type ClaimDueJobsInput = {
  now?: Date;
  leaseSeconds?: number;
  limit?: number;
  jobKind?: SchedulerJobKind;
  /** Frozen tick eligibility cutoff. Lease and cadence use the actual claim time. */
  dueThrough?: Date;
  /** Absolute performance.now() deadline, checked after waiting for claim capacity. */
  dispatchDeadline?: number;
  excludedJobKinds?: readonly SchedulerJobKind[];
  servedByKind?: Readonly<Partial<Record<SchedulerJobKind, number>>>;
  onClaimedCronFailure?: (failure: ClaimedCronFailure) => void;
  db?: SchedulerClaimDb;
};

export type RecordJobAttemptResultInput = {
  jobId: string;
  attemptId: string;
  status: Extract<SchedulerJobRunStatus, "Succeeded" | "Failed" | "Skipped">;
  summary?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
  now?: Date;
  db?: SchedulerDb;
};

export type RenewSchedulerJobAttemptLeaseInput = {
  jobId: string;
  attemptId: string;
  now?: Date;
  leaseSeconds?: number;
  db?: SchedulerDb;
};

export type ReapStuckSchedulerAttemptsInput = {
  now?: Date;
  db?: SchedulerDb;
};

export type EnsureDefaultSchedulerJobsInput = {
  now?: Date;
  db?: SchedulerDb;
};

export type RequestSchedulerJobNowInput = {
  jobId: string;
  now?: Date;
  db?: SchedulerDb;
};

export type ReapedSchedulerAttempt = {
  attemptId: string;
  jobId: string;
};

export type PreviousSchedulerAttempt = Readonly<{
  id: string;
  status: SchedulerJobRunStatus;
  claimedAt: Date;
  summary: Record<string, unknown>;
  errorCode: string | null;
}>;

type ComputeNextRunAtInput = {
  previousNextRunAt: Date;
  now: Date;
  cadenceIntervalSeconds: number;
};

type SchedulerDb = {
  execute(query: SQL): Promise<QueryResult>;
  transaction?<T>(operation: (tx: SchedulerDb) => Promise<T>): Promise<T>;
};

async function withOptionalSchedulerTransaction<T>(
  database: SchedulerDb,
  operation: (tx: SchedulerDb) => Promise<T>,
): Promise<T> {
  if (typeof database.transaction === "function") {
    return database.transaction((tx) => operation(tx));
  }

  return operation(database);
}

type SchedulerClaimDb = SchedulerDb & {
  transaction<T>(
    operation: (tx: SchedulerDb) => Promise<T>,
    config: { isolationLevel: "read committed" },
  ): Promise<T>;
};

type QueryResult = {
  rows?: unknown[];
};

type SchedulerRow = {
  id: string;
  attempt_id: string;
  job_kind: SchedulerJobKind;
  project_id: string | null;
  target: Record<string, unknown> | null;
  previous_next_run_at: Date | string;
  next_run_at: Date | string;
  cadence_interval_seconds: number | null;
  cron_expr: string | null;
  timezone: string | null;
  lease_expires_at: Date | string;
};

type ReapedRow = {
  id: string;
  job_id: string;
};

type UpdatedAttemptRow = {
  id: string;
};

type PreviousAttemptRow = {
  id: string;
  status: SchedulerJobRunStatus;
  claimed_at: Date | string;
  summary: Record<string, unknown> | null;
  error_code: string | null;
};

const log = pino({
  name: "scheduler-jobs",
  level: process.env.LOG_LEVEL ?? "info",
});

export const DEFAULT_SYSTEM_SWEEP_JOB_ID = "system_sweep.default";
const DEFAULT_SYSTEM_SWEEP_CADENCE_SECONDS = 60;
const DEFAULT_RUN_SCHEDULE_DISPATCHER_JOB_ID = "run_schedule.dispatcher";
const DEFAULT_RUN_SCHEDULE_DISPATCHER_CADENCE_SECONDS = 60;
const DEFAULT_WEBHOOK_DELIVERY_JOB_ID = "webhook_delivery.default";
const DEFAULT_WEBHOOK_DELIVERY_CADENCE_SECONDS = 60;

export const DEFAULT_DOMAIN_EVENT_DISPATCH_JOB_ID =
  "domain_event_dispatch.default";
const DEFAULT_DOMAIN_EVENT_DISPATCH_CADENCE_SECONDS = 60;
// M34 (ADR-089): the ONE seeded agent_tick job — claims due agent_schedules
// cron rows and recovers stranded Pending agent runs each tick.
const DEFAULT_AGENT_TICK_JOB_ID = "agent_tick.dispatcher";
const DEFAULT_AGENT_TICK_CADENCE_SECONDS = 60;

// ADR-112: the ONE seeded auto_launch_triaged tick — launches triaged + auto +
// flow tasks whose relation blockers have cleared (budget 1, singleton).
export const DEFAULT_AUTO_LAUNCH_TRIAGED_JOB_ID = "auto_launch_triaged.default";
const DEFAULT_AUTO_LAUNCH_TRIAGED_CADENCE_SECONDS = 60;

// ADR-126: the ONE seeded auto_promote sweep (budget 1, singleton) — promotes
// lane-bounded Review flow runs through promoteRun. Exported so the sweep handler
// keys its rotation cursor on the same singleton id (one source of truth).
export const DEFAULT_AUTO_PROMOTE_JOB_ID = "auto_promote.default";
const DEFAULT_AUTO_PROMOTE_CADENCE_SECONDS = 60;

// T3.3 (ADR-142): the ONE seeded evaluation_dispatch tick — drives queued
// Evaluation Executions through capture→check→judge→aggregate and reaps judge
// timeouts (budget 1, singleton). The immediate in-process kick after start
// short-circuits the 60s wait for interactive latency.
const DEFAULT_EVALUATION_DISPATCH_JOB_ID = "evaluation_dispatch.dispatcher";
const DEFAULT_EVALUATION_DISPATCH_CADENCE_SECONDS = 60;

// T7.2 (ADR-147): the ONE seeded evaluation_suite_scan tick — drives every
// enabled Evaluation Suite through a capped scan round (budget 1, singleton).
// The (suite, task, scanKey) UNIQUE dedup keeps repeated ticks idempotent.
const DEFAULT_EVALUATION_SUITE_SCAN_JOB_ID = "evaluation_suite_scan.dispatcher";
const DEFAULT_EVALUATION_SUITE_SCAN_CADENCE_SECONDS = 60;

export const REPO_DELIVERY_SCAN_CADENCE_SECONDS = 60 * 60;
// ADR-140: PR-state poll cadence. A code constant — no env var (owner decision).
export const PR_STATE_SCAN_CADENCE_SECONDS = 300;

export function isSchedulerJobKind(value: string): value is SchedulerJobKind {
  return SCHEDULER_JOB_KINDS.includes(value as SchedulerJobKind);
}

export function schedulerBudgetForKind(
  jobKind: SchedulerJobKind,
): SchedulerBudgetKey {
  switch (jobKind) {
    case "system_sweep":
      return "system_sweep";
    case "command":
      return "command";
    case "agent_tick":
      return "agent";
    case "flow_run":
      return "flow";
    case "run_schedule":
      return "run_schedule";
    case "webhook_delivery":
      return "webhook_delivery";
    case "domain_event_dispatch":
      return "domain_event_dispatch";
    case "auto_launch_triaged":
      return "auto_launch_triaged";
    case "auto_promote":
      return "auto_promote";
    case "repo_delivery_scan":
      return "repo_delivery_scan";
    case "pr_state_scan":
      return "pr_state_scan";
    case "evaluation_dispatch":
      return "evaluation_dispatch";
    case "evaluation_suite_scan":
      return "evaluation_suite_scan";
  }
}

export function computeNextRunAt(input: ComputeNextRunAtInput): Date {
  const intervalMs = input.cadenceIntervalSeconds * 1_000;

  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new MaisterError(
      "CONFIG",
      `scheduler cadence_interval_seconds must be positive: ${input.cadenceIntervalSeconds}`,
    );
  }

  const elapsedMs = Math.max(
    0,
    input.now.getTime() - input.previousNextRunAt.getTime(),
  );
  const intervalsToAdvance = Math.floor(elapsedMs / intervalMs) + 1;

  return new Date(
    input.previousNextRunAt.getTime() + intervalsToAdvance * intervalMs,
  );
}

export async function ensureDefaultAutoLaunchTriagedJob(
  input: EnsureDefaultSchedulerJobsInput = {},
): Promise<void> {
  const now = input.now ?? new Date();
  const db = input.db ?? (getDb() as unknown as SchedulerDb);

  await db.execute(sql`
    INSERT INTO scheduler_jobs (
      id, project_id, job_kind, target, cadence_interval_seconds,
      next_run_at, max_failures, created_at, updated_at
    ) VALUES (
      ${DEFAULT_AUTO_LAUNCH_TRIAGED_JOB_ID}, NULL, 'auto_launch_triaged',
      '{}'::jsonb, ${DEFAULT_AUTO_LAUNCH_TRIAGED_CADENCE_SECONDS},
      ${now}, 3, ${now}, ${now}
    ) ON CONFLICT (id) DO NOTHING
  `);
}

export async function ensureDefaultSchedulerJobs(
  input: EnsureDefaultSchedulerJobsInput = {},
): Promise<void> {
  const now = input.now ?? new Date();
  const db = input.db ?? (getDb() as unknown as SchedulerDb);

  await db.execute(sql`
    INSERT INTO scheduler_jobs (
      id,
      project_id,
      job_kind,
      target,
      cadence_interval_seconds,
      next_run_at,
      max_failures,
      created_at,
      updated_at
    )
    VALUES (
      ${DEFAULT_SYSTEM_SWEEP_JOB_ID},
      NULL,
      'system_sweep',
      '{}'::jsonb,
      ${DEFAULT_SYSTEM_SWEEP_CADENCE_SECONDS},
      ${now},
      3,
      ${now},
      ${now}
    )
    ON CONFLICT (id) DO NOTHING
  `);

  await db.execute(sql`
    INSERT INTO scheduler_jobs (
      id,
      project_id,
      job_kind,
      target,
      cadence_interval_seconds,
      next_run_at,
      max_failures,
      created_at,
      updated_at
    )
    VALUES (
      ${DEFAULT_RUN_SCHEDULE_DISPATCHER_JOB_ID},
      NULL,
      'run_schedule',
      '{}'::jsonb,
      ${DEFAULT_RUN_SCHEDULE_DISPATCHER_CADENCE_SECONDS},
      ${now},
      3,
      ${now},
      ${now}
    )
    ON CONFLICT (id) DO NOTHING
  `);

  await db.execute(sql`
    INSERT INTO scheduler_jobs (
      id,
      project_id,
      job_kind,
      target,
      cadence_interval_seconds,
      next_run_at,
      max_failures,
      created_at,
      updated_at
    )
    VALUES (
      ${DEFAULT_WEBHOOK_DELIVERY_JOB_ID},
      NULL,
      'webhook_delivery',
      '{}'::jsonb,
      ${DEFAULT_WEBHOOK_DELIVERY_CADENCE_SECONDS},
      ${now},
      3,
      ${now},
      ${now}
    )
    ON CONFLICT (id) DO NOTHING
  `);

  await db.execute(sql`
    INSERT INTO scheduler_jobs (
      id,
      project_id,
      job_kind,
      target,
      cadence_interval_seconds,
      next_run_at,
      max_failures,
      created_at,
      updated_at
    )
    VALUES (
      ${DEFAULT_DOMAIN_EVENT_DISPATCH_JOB_ID},
      NULL,
      'domain_event_dispatch',
      '{}'::jsonb,
      ${DEFAULT_DOMAIN_EVENT_DISPATCH_CADENCE_SECONDS},
      ${now},
      3,
      ${now},
      ${now}
    )
    ON CONFLICT (id) DO NOTHING
  `);

  await db.execute(sql`
    INSERT INTO scheduler_jobs (
      id,
      project_id,
      job_kind,
      target,
      cadence_interval_seconds,
      next_run_at,
      max_failures,
      created_at,
      updated_at
    )
    VALUES (
      ${DEFAULT_AGENT_TICK_JOB_ID},
      NULL,
      'agent_tick',
      '{}'::jsonb,
      ${DEFAULT_AGENT_TICK_CADENCE_SECONDS},
      ${now},
      3,
      ${now},
      ${now}
    )
    ON CONFLICT (id) DO NOTHING
  `);

  await ensureDefaultAutoLaunchTriagedJob({ db, now });

  await db.execute(sql`
    INSERT INTO scheduler_jobs (
      id,
      project_id,
      job_kind,
      target,
      cadence_interval_seconds,
      next_run_at,
      max_failures,
      created_at,
      updated_at
    )
    VALUES (
      ${DEFAULT_AUTO_PROMOTE_JOB_ID},
      NULL,
      'auto_promote',
      '{}'::jsonb,
      ${DEFAULT_AUTO_PROMOTE_CADENCE_SECONDS},
      ${now},
      3,
      ${now},
      ${now}
    )
    ON CONFLICT (id) DO NOTHING
  `);

  await db.execute(sql`
    INSERT INTO scheduler_jobs (
      id,
      project_id,
      job_kind,
      target,
      cadence_interval_seconds,
      next_run_at,
      max_failures,
      created_at,
      updated_at
    )
    VALUES (
      ${DEFAULT_EVALUATION_DISPATCH_JOB_ID},
      NULL,
      'evaluation_dispatch',
      '{}'::jsonb,
      ${DEFAULT_EVALUATION_DISPATCH_CADENCE_SECONDS},
      ${now},
      3,
      ${now},
      ${now}
    )
    ON CONFLICT (id) DO NOTHING
  `);

  await db.execute(sql`
    INSERT INTO scheduler_jobs (
      id,
      project_id,
      job_kind,
      target,
      cadence_interval_seconds,
      next_run_at,
      max_failures,
      created_at,
      updated_at
    )
    VALUES (
      ${DEFAULT_EVALUATION_SUITE_SCAN_JOB_ID},
      NULL,
      'evaluation_suite_scan',
      '{}'::jsonb,
      ${DEFAULT_EVALUATION_SUITE_SCAN_CADENCE_SECONDS},
      ${now},
      3,
      ${now},
      ${now}
    )
    ON CONFLICT (id) DO NOTHING
  `);

  await ensureRepoDeliveryScanJobs({ now, db });
  await ensurePrStateScanJobs({ now, db });
  await disableArchivedProjectSchedulerJobs({ now, db });
}

export function repoDeliveryScanJobId(projectId: string): string {
  return `repo_delivery_scan.${projectId}`;
}

export function prStateScanJobId(projectId: string): string {
  return `pr_state_scan.${projectId}`;
}

async function recomputeUnarchivedCronNextRuns(
  rows: Array<{
    id: string;
    cron_expr: string | null;
    timezone: string | null;
    next_run_at: Date | string;
  }>,
  now: Date,
  tx: SchedulerDb,
): Promise<void> {
  for (const row of rows) {
    if (row.cron_expr === null || row.timezone === null) continue;
    const currentNext = coerceDate(row.next_run_at);

    if (currentNext.getTime() > now.getTime()) continue;
    try {
      const next = nextFireAt(row.cron_expr, row.timezone, now);

      await tx.execute(sql`
        UPDATE scheduler_jobs
        SET next_run_at = ${next}, updated_at = ${now}
        WHERE id = ${row.id}
          AND next_run_at = ${currentNext}
          AND updated_at = ${now}
      `);
    } catch (err) {
      log.warn(
        {
          jobId: row.id,
          err: err instanceof Error ? err.message : String(err),
        },
        "[FIX:scheduler-unarchive] failed to recompute cron next_run_at on unarchive; keeping job disabled",
      );
      await tx.execute(sql`
        UPDATE scheduler_jobs
        SET disabled_at = ${now}, updated_at = ${now}
        WHERE id = ${row.id}
          AND next_run_at = ${currentNext}
          AND updated_at = ${now}
      `);
    }
  }
}

export async function ensureRepoDeliveryScanJobs(
  input: EnsureDefaultSchedulerJobsInput = {},
): Promise<void> {
  const now = input.now ?? new Date();
  const db = input.db ?? (getDb() as unknown as SchedulerDb);

  await withOptionalSchedulerTransaction(db, async (tx) => {
    const result = await tx.execute(sql`
      INSERT INTO scheduler_jobs (
        id,
        project_id,
        job_kind,
        target,
        cadence_interval_seconds,
        next_run_at,
        max_failures,
        created_at,
        updated_at
      )
      SELECT
        'repo_delivery_scan.' || p.id,
        p.id,
        'repo_delivery_scan',
        jsonb_build_object('projectId', p.id),
        ${REPO_DELIVERY_SCAN_CADENCE_SECONDS},
        ${now},
        3,
        ${now},
        ${now}
      FROM projects p
      WHERE p.archived_at IS NULL
        AND p.repo_path IS NOT NULL
      ON CONFLICT (id) DO UPDATE
      SET
        disabled_at = NULL,
        consecutive_failures = 0,
        target = scheduler_jobs.target - 'archivedDisabled',
        next_run_at = CASE
          WHEN scheduler_jobs.cron_expr IS NULL THEN EXCLUDED.next_run_at
          ELSE greatest(scheduler_jobs.next_run_at, EXCLUDED.next_run_at)
        END,
        updated_at = EXCLUDED.updated_at
      WHERE scheduler_jobs.disabled_at IS NOT NULL
        AND (scheduler_jobs.target->>'archivedDisabled') = 'true'
        AND scheduler_jobs.consecutive_failures < scheduler_jobs.max_failures
      RETURNING id, cron_expr, timezone, next_run_at
    `);

    await recomputeUnarchivedCronNextRuns(
      (result.rows ?? []) as Array<{
        id: string;
        cron_expr: string | null;
        timezone: string | null;
        next_run_at: Date | string;
      }>,
      now,
      tx,
    );
  });
}

/**
 * Makes an enabled durable job eligible for its next claim without executing it
 * directly. Claiming remains the only authority that starts a scheduler job.
 */
export async function requestSchedulerJobNow(
  input: RequestSchedulerJobNowInput,
): Promise<void> {
  const now = input.now ?? new Date();
  const db = input.db ?? (getDb() as unknown as SchedulerDb);

  await db.execute(sql`
    UPDATE scheduler_jobs
    SET
      next_run_at = least(next_run_at, ${now}),
      updated_at = ${now}
    WHERE id = ${input.jobId}
      AND disabled_at IS NULL
  `);
}

export async function disableArchivedRepoDeliveryScanJobs(
  input: EnsureDefaultSchedulerJobsInput = {},
): Promise<void> {
  const now = input.now ?? new Date();
  const db = input.db ?? (getDb() as unknown as SchedulerDb);

  await db.execute(sql`
    UPDATE scheduler_jobs j
    SET
      disabled_at = ${now},
      target = coalesce(j.target, '{}'::jsonb) || '{"archivedDisabled":true}'::jsonb,
      updated_at = ${now}
    FROM projects p
    WHERE j.project_id = p.id
      AND j.job_kind = 'repo_delivery_scan'
      AND p.archived_at IS NOT NULL
      AND j.disabled_at IS NULL
  `);
}

export async function ensurePrStateScanJobs(
  input: EnsureDefaultSchedulerJobsInput = {},
): Promise<void> {
  const now = input.now ?? new Date();
  const db = input.db ?? (getDb() as unknown as SchedulerDb);

  await withOptionalSchedulerTransaction(db, async (tx) => {
    const result = await tx.execute(sql`
      INSERT INTO scheduler_jobs (
        id,
        project_id,
        job_kind,
        target,
        cadence_interval_seconds,
        next_run_at,
        max_failures,
        created_at,
        updated_at
      )
      SELECT
        'pr_state_scan.' || p.id,
        p.id,
        'pr_state_scan',
        jsonb_build_object('projectId', p.id),
        ${PR_STATE_SCAN_CADENCE_SECONDS},
        ${now},
        3,
        ${now},
        ${now}
      FROM projects p
      WHERE p.archived_at IS NULL
      ON CONFLICT (id) DO UPDATE
      SET
        disabled_at = NULL,
        consecutive_failures = 0,
        target = scheduler_jobs.target - 'archivedDisabled',
        next_run_at = CASE
          WHEN scheduler_jobs.cron_expr IS NULL THEN EXCLUDED.next_run_at
          ELSE greatest(scheduler_jobs.next_run_at, EXCLUDED.next_run_at)
        END,
        updated_at = EXCLUDED.updated_at
      WHERE scheduler_jobs.disabled_at IS NOT NULL
        AND (scheduler_jobs.target->>'archivedDisabled') = 'true'
        AND scheduler_jobs.consecutive_failures < scheduler_jobs.max_failures
      RETURNING id, cron_expr, timezone, next_run_at
    `);

    await recomputeUnarchivedCronNextRuns(
      (result.rows ?? []) as Array<{
        id: string;
        cron_expr: string | null;
        timezone: string | null;
        next_run_at: Date | string;
      }>,
      now,
      tx,
    );
  });
}

export async function disableArchivedPrStateScanJobs(
  input: EnsureDefaultSchedulerJobsInput = {},
): Promise<void> {
  const now = input.now ?? new Date();
  const db = input.db ?? (getDb() as unknown as SchedulerDb);

  await db.execute(sql`
    UPDATE scheduler_jobs j
    SET
      disabled_at = ${now},
      target = coalesce(j.target, '{}'::jsonb) || '{"archivedDisabled":true}'::jsonb,
      updated_at = ${now}
    FROM projects p
    WHERE j.project_id = p.id
      AND j.job_kind = 'pr_state_scan'
      AND p.archived_at IS NOT NULL
      AND j.disabled_at IS NULL
  `);
}

/**
 * Disables any remaining enabled project-scoped scheduler jobs (such as custom
 * `command`, `flow_run`, `system_sweep`, or `webhook_delivery` jobs) once their
 * owning project is archived so they do not stay falsely active in the DB.
 */
export async function disableArchivedProjectSchedulerJobs(
  input: EnsureDefaultSchedulerJobsInput = {},
): Promise<void> {
  const now = input.now ?? new Date();
  const db = input.db ?? (getDb() as unknown as SchedulerDb);

  // Only system-managed per-project scanners auto-re-enable on unarchive and
  // strip the `archivedDisabled` marker. Non-scanner jobs (`command`,
  // `flow_run`, `system_sweep`, `webhook_delivery`) have strict target schemas
  // and must NOT receive unknown keys inside `target`.
  await db.execute(sql`
    UPDATE scheduler_jobs j
    SET
      disabled_at = ${now},
      target = CASE
        WHEN j.job_kind IN ('repo_delivery_scan', 'pr_state_scan')
          THEN coalesce(j.target, '{}'::jsonb) || '{"archivedDisabled":true}'::jsonb
        ELSE j.target
      END,
      updated_at = ${now}
    FROM projects p
    WHERE j.project_id = p.id
      AND p.archived_at IS NOT NULL
      AND j.disabled_at IS NULL
  `);
}

export async function claimDueJobs(
  input: ClaimDueJobsInput = {},
): Promise<ClaimedSchedulerJob[]> {
  const leaseSeconds = input.leaseSeconds ?? schedulerAttemptTimeoutSeconds();
  const limit = input.limit ?? 25;
  const budgets = schedulerBudgetLimits();

  if (limit <= 0) {
    throw new MaisterError("CONFIG", `scheduler claim limit must be positive`);
  }
  if (leaseSeconds <= 0) {
    throw new MaisterError(
      "CONFIG",
      `scheduler lease timeout must be positive: ${leaseSeconds}`,
    );
  }

  const capacities = {
    system_sweep: budgets.systemSweep,
    command: budgets.command,
    agent_tick: budgets.agent,
    flow_run: budgets.flow,
    run_schedule: budgets.runSchedule,
    webhook_delivery: budgets.webhookDelivery,
    domain_event_dispatch: budgets.domainEventDispatch,
    auto_launch_triaged: budgets.autoLaunchTriaged,
    auto_promote: budgets.autoPromote,
    repo_delivery_scan: budgets.repoDeliveryScan,
    pr_state_scan: budgets.prStateScan,
    evaluation_dispatch: budgets.evaluationDispatch,
    evaluation_suite_scan: budgets.evaluationSuiteScan,
  } satisfies Record<SchedulerJobKind, number>;
  const kinds = (input.jobKind ? [input.jobKind] : SCHEDULER_JOB_KINDS).filter(
    (kind) => !input.excludedJobKinds?.includes(kind),
  );

  if (kinds.length === 0) return [];
  const budgetRows = kinds.map(
    (kind) =>
      sql`(${kind}::text, ${capacities[kind]}::int, ${input.servedByKind?.[kind] ?? 0}::int)`,
  );
  const kindRecency =
    input.servedByKind === undefined
      ? sql`NULL::timestamptz`
      : sql`history.last_dispatch_at`;
  const db = input.db ?? getDb();
  const maxCorruptCronPasses = 10;
  let claimed: ClaimedSchedulerJob[] = [];

  for (let pass = 0; pass < maxCorruptCronPasses; pass++) {
    const passResult = await db.transaction(
      async (tx) => {
        // Take the lock in its own statement so capacity is read from a snapshot
        // that includes every preceding claimant's commit. Handlers run after commit.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended('maister:scheduler-job-claim', 0))`,
        );
        if (
          input.dispatchDeadline !== undefined &&
          performance.now() >= input.dispatchDeadline
        ) {
          return { ready: [], corruptFailures: [] };
        }
        const now = input.now ?? new Date();
        const dueThrough = input.dueThrough ?? now;
        const leaseExpiresAt = new Date(now.getTime() + leaseSeconds * 1_000);

        const result = await tx.execute(sql`
          WITH budget_limits (job_kind, capacity, served) AS (
            VALUES ${sql.join(budgetRows, sql`, `)}
          ),
          unfinished AS MATERIALIZED (
            SELECT job_id, job_kind, lease_expires_at FROM scheduler_job_runs
            WHERE status IN ('Claimed', 'Running')
          ),
          active_budget AS (
            SELECT job_kind, count(*)::int AS active_count
            FROM unfinished WHERE lease_expires_at > ${now}
            GROUP BY job_kind
          ),
          kind_history AS (
            SELECT job_kind, max(last_fired_at) AS last_dispatch_at
            FROM scheduler_jobs GROUP BY job_kind
          ),
          candidate AS (
            SELECT due.*, budget.served, ${kindRecency} AS kind_last_dispatch_at
            FROM budget_limits budget
            LEFT JOIN active_budget active USING (job_kind)
            LEFT JOIN kind_history history USING (job_kind)
            CROSS JOIN LATERAL (
              SELECT j.id, j.next_run_at, j.cadence_interval_seconds, j.cron_expr, j.timezone
              FROM scheduler_jobs j
              WHERE j.job_kind = budget.job_kind AND j.disabled_at IS NULL
                AND j.next_run_at <= ${dueThrough}
                AND (
                  j.project_id IS NULL
                  OR EXISTS (
                    SELECT 1 FROM projects p
                    WHERE p.id = j.project_id AND p.archived_at IS NULL
                  )
                )
                AND NOT EXISTS (
                  SELECT 1 FROM unfinished r WHERE r.job_id = j.id
                )
              ORDER BY j.next_run_at, j.id
              LIMIT least(${limit}::int, greatest(budget.capacity - coalesce(active.active_count, 0), 0))
              FOR UPDATE OF j SKIP LOCKED
            ) due
            ORDER BY budget.served, kind_last_dispatch_at NULLS FIRST, due.next_run_at, due.id
            LIMIT ${limit}
          ),
          updated AS (
            UPDATE scheduler_jobs j
            SET
              last_fired_at = ${now},
              lease_expires_at = ${leaseExpiresAt},
              next_run_at = CASE
                WHEN candidate.cadence_interval_seconds IS NOT NULL THEN (
                  candidate.next_run_at
                  + (
                    (
                      floor(
                        greatest(
                          extract(epoch from (${now}::timestamptz - candidate.next_run_at)),
                          0
                        ) / candidate.cadence_interval_seconds
                      )::bigint + 1
                    )
                    * candidate.cadence_interval_seconds::bigint
                  ) * interval '1 second'
                )
                ELSE j.next_run_at
              END,
              updated_at = ${now}
            FROM candidate
            WHERE j.id = candidate.id
            RETURNING
              j.id,
              candidate.served,
              candidate.kind_last_dispatch_at,
              gen_random_uuid()::text AS attempt_id,
              j.job_kind,
              j.project_id,
              j.target,
              candidate.next_run_at AS previous_next_run_at,
              j.next_run_at,
              j.cadence_interval_seconds,
              j.cron_expr,
              j.timezone,
              j.lease_expires_at
          ),
          inserted AS (
            INSERT INTO scheduler_job_runs (
              id,
              job_id,
              job_kind,
              status,
              claimed_at,
              lease_expires_at,
              created_at,
              updated_at
            )
            SELECT
              updated.attempt_id,
              updated.id,
              updated.job_kind,
              'Claimed',
              ${now},
              ${leaseExpiresAt},
              ${now},
              ${now}
            FROM updated
            RETURNING id
          )
          SELECT updated.*
          FROM updated
          ORDER BY updated.served, updated.kind_last_dispatch_at NULLS FIRST,
                   updated.previous_next_run_at, updated.id
        `);

        const rawRows = rowsOf<SchedulerRow>(result);
        const ready: ClaimedSchedulerJob[] = [];
        const corruptFailures: ClaimedCronFailure[] = [];

        // ADR-241: advance claimed cron-mode rows inside the same transaction
        // via the single-import croner helper (`nextFireAt`). If a stored cron
        // expression or timezone is corrupted, poison-disable the job safely
        // and mark the attempt Failed without starving healthy due jobs.
        for (const row of rawRows) {
          if (row.cron_expr !== null) {
            try {
              const prevNext = coerceDate(row.previous_next_run_at);
              const anchor =
                now.getTime() >= prevNext.getTime() ? now : prevNext;
              const computedNext = nextFireAt(
                row.cron_expr,
                row.timezone ?? "",
                anchor,
              );

              await tx.execute(sql`
                UPDATE scheduler_jobs
                SET next_run_at = ${computedNext}
                WHERE id = ${row.id}
              `);
              row.next_run_at = computedNext;
              ready.push(toClaimedSchedulerJob(row));
            } catch (err) {
              const message = (
                err instanceof Error ? err.message : "invalid cron schedule"
              ).slice(0, 500);

              log.warn(
                {
                  jobId: row.id,
                  cronExpr: row.cron_expr,
                  timezone: row.timezone,
                  err: message,
                },
                "disabling scheduler job with invalid stored cron expression",
              );
              await tx.execute(sql`
                UPDATE scheduler_job_runs
                SET
                  status = 'Failed',
                  finished_at = ${now},
                  error_code = 'CONFIG',
                  error_message = ${message},
                  updated_at = ${now}
                WHERE id = ${row.attempt_id}
              `);
              await tx.execute(sql`
                UPDATE scheduler_jobs
                SET
                  disabled_at = ${now},
                  lease_expires_at = NULL,
                  consecutive_failures = greatest(consecutive_failures + 1, max_failures),
                  updated_at = ${now}
                WHERE id = ${row.id}
              `);
              corruptFailures.push({
                attemptId: row.attempt_id,
                jobId: row.id,
                jobKind: row.job_kind,
                errorCode: "CONFIG",
                errorMessage: message,
              });
            }
          } else {
            ready.push(toClaimedSchedulerJob(row));
          }
        }

        return { ready, corruptFailures };
      },
      { isolationLevel: "read committed" },
    );

    for (const failure of passResult.corruptFailures) {
      input.onClaimedCronFailure?.(failure);
    }

    if (
      passResult.ready.length > 0 ||
      passResult.corruptFailures.length === 0
    ) {
      claimed = passResult.ready;
      break;
    }
  }

  log.debug(
    { claimedCount: claimed.length, jobKind: input.jobKind },
    "scheduler jobs claimed",
  );

  return claimed;
}

// Both rows carry these witnesses from the same atomic claim. Renewals
// advance their lease deadlines together; the original claim time stays fixed.
const currentJobLease = sql`j.id = r.job_id AND j.last_fired_at = r.claimed_at
  AND j.lease_expires_at = r.lease_expires_at`;

export async function recordJobAttemptStarted(input: {
  attemptId: string;
  now?: Date;
  db?: SchedulerDb;
}): Promise<boolean> {
  const now = input.now ?? new Date();
  const db = input.db ?? (getDb() as unknown as SchedulerDb);

  const result = await db.execute(sql`
    UPDATE scheduler_job_runs r
    SET status = 'Running', started_at = ${now}, updated_at = ${now}
    FROM scheduler_jobs j
    WHERE r.id = ${input.attemptId} AND r.status = 'Claimed'
      AND r.lease_expires_at > ${now} AND ${currentJobLease}
    RETURNING r.id
  `);

  return rowsOf<UpdatedAttemptRow>(result).length > 0;
}

// Exported so the migration test can EXPLAIN the query production actually
// runs: an index proven against a hand-written lookalike proves nothing about
// the CTE + row-value predicate below.
export function previousSchedulerAttemptQuery(input: {
  jobId: string;
  currentAttemptId: string;
}): SQL {
  return sql`
    WITH current_attempt AS (
      SELECT claimed_at, id
      FROM scheduler_job_runs
      WHERE id = ${input.currentAttemptId}
        AND job_id = ${input.jobId}
    )
    SELECT
      previous.id,
      previous.status,
      previous.claimed_at,
      previous.summary,
      previous.error_code
    FROM scheduler_job_runs previous
    CROSS JOIN current_attempt current
    WHERE previous.job_id = ${input.jobId}
      AND (previous.claimed_at, previous.id) < (current.claimed_at, current.id)
    ORDER BY previous.claimed_at DESC, previous.id DESC
    LIMIT 1
  `;
}

export async function loadPreviousSchedulerAttempt(input: {
  jobId: string;
  currentAttemptId: string;
  db?: SchedulerDb;
}): Promise<PreviousSchedulerAttempt | null> {
  const db = input.db ?? (getDb() as unknown as SchedulerDb);
  const result = await db.execute(previousSchedulerAttemptQuery(input));
  const row = rowsOf<PreviousAttemptRow>(result)[0];

  if (row === undefined) return null;

  return {
    id: row.id,
    status: row.status,
    claimedAt: coerceDate(row.claimed_at),
    summary: row.summary ?? {},
    errorCode: row.error_code,
  };
}

export async function renewSchedulerJobAttemptLease(
  input: RenewSchedulerJobAttemptLeaseInput,
): Promise<boolean> {
  const now = input.now ?? new Date();
  const leaseSeconds = input.leaseSeconds ?? schedulerAttemptTimeoutSeconds();
  const db = input.db ?? (getDb() as unknown as SchedulerDb);
  const leaseExpiresAt = new Date(now.getTime() + leaseSeconds * 1_000);

  if (leaseSeconds <= 0) {
    throw new MaisterError(
      "CONFIG",
      `scheduler lease timeout must be positive: ${leaseSeconds}`,
    );
  }

  const result = await db.execute(sql`
    WITH renewed_attempt AS (
      UPDATE scheduler_job_runs r
      SET lease_expires_at = ${leaseExpiresAt}, updated_at = ${now}
      FROM scheduler_jobs j
      WHERE r.id = ${input.attemptId} AND r.job_id = ${input.jobId}
        AND r.status IN ('Claimed', 'Running')
        AND r.lease_expires_at > ${now} AND ${currentJobLease}
      RETURNING r.job_id, r.claimed_at, j.lease_expires_at AS previous_expiry
    )
    UPDATE scheduler_jobs j
    SET lease_expires_at = ${leaseExpiresAt}, updated_at = ${now}
    FROM renewed_attempt r
    WHERE j.id = r.job_id AND j.last_fired_at = r.claimed_at
      AND j.lease_expires_at = r.previous_expiry
    RETURNING j.id
  `);

  return rowsOf<UpdatedAttemptRow>(result).length > 0;
}

export async function recordJobAttemptResult(
  input: RecordJobAttemptResultInput,
): Promise<boolean> {
  const now = input.now ?? new Date();
  const db = input.db ?? (getDb() as unknown as SchedulerDb);
  const summary = input.summary ?? {};
  const agentTickMaxFailures = schedulerAgentTickMaxFailures();

  const updated = await db.execute(sql`
    WITH completed_attempt AS (
      UPDATE scheduler_job_runs r
      SET
        status = ${input.status},
        finished_at = ${now},
        summary = ${summary},
        error_code = ${input.errorCode ?? null},
        error_message = ${input.errorMessage ?? null},
        updated_at = ${now}
      FROM scheduler_jobs j
      WHERE r.id = ${input.attemptId} AND r.job_id = ${input.jobId}
        AND r.status IN ('Claimed', 'Running')
        AND r.lease_expires_at > ${now} AND ${currentJobLease}
      RETURNING r.job_id, r.claimed_at, r.lease_expires_at
    )
    UPDATE scheduler_jobs j
    SET
      consecutive_failures = CASE
        WHEN ${input.status} = 'Succeeded' THEN 0
        ELSE consecutive_failures + 1
      END,
      lease_expires_at = NULL,
      disabled_at = CASE
        WHEN ${input.status} = 'Succeeded' THEN disabled_at
        WHEN consecutive_failures + 1 >= CASE
          WHEN job_kind = 'agent_tick' THEN ${agentTickMaxFailures}
          ELSE max_failures
        END THEN ${now}
        ELSE disabled_at
      END,
      updated_at = ${now}
    FROM completed_attempt r
    WHERE ${currentJobLease}
    RETURNING j.id
  `);

  if (rowsOf<UpdatedAttemptRow>(updated).length === 0) {
    log.warn(
      { jobId: input.jobId, attemptId: input.attemptId, status: input.status },
      "scheduler attempt result ignored after lease fencing",
    );

    return false;
  }

  return true;
}

export async function reapStuckSchedulerAttempts(
  input: ReapStuckSchedulerAttemptsInput = {},
): Promise<ReapedSchedulerAttempt[]> {
  const now = input.now ?? new Date();
  const db = input.db ?? (getDb() as unknown as SchedulerDb);
  const agentTickMaxFailures = schedulerAgentTickMaxFailures();
  const result = await db.execute(sql`
    WITH expired AS (
      UPDATE scheduler_job_runs
      SET status = 'Failed', finished_at = ${now},
          error_code = 'LEASE_EXPIRED', error_message = 'scheduler attempt lease expired',
          updated_at = ${now}
      WHERE status IN ('Claimed', 'Running') AND lease_expires_at <= ${now}
      RETURNING id, job_id, claimed_at, lease_expires_at
    ), released AS (
      UPDATE scheduler_jobs j
      SET consecutive_failures = j.consecutive_failures + 1,
          lease_expires_at = NULL,
          disabled_at = CASE
            WHEN j.consecutive_failures + 1 >= CASE
              WHEN j.job_kind = 'agent_tick' THEN ${agentTickMaxFailures} ELSE j.max_failures
            END THEN ${now}
            ELSE j.disabled_at
          END,
          updated_at = ${now}
      FROM expired e
      WHERE j.id = e.job_id AND j.last_fired_at = e.claimed_at
        AND j.lease_expires_at = e.lease_expires_at
    )
    SELECT id, job_id FROM expired
  `);
  const reaped = rowsOf<ReapedRow>(result).map((row) => ({
    attemptId: row.id,
    jobId: row.job_id,
  }));

  if (reaped.length > 0) {
    log.warn({ reapedCount: reaped.length }, "scheduler attempts reaped");
  }

  return reaped;
}

export function schedulerAttemptTimeoutSeconds(): number {
  return Number(process.env.MAISTER_SCHEDULER_ATTEMPT_TIMEOUT_SECONDS ?? 300);
}

export function schedulerAgentTickMaxFailures(): number {
  const raw = process.env.MAISTER_SCHEDULER_AGENT_TICK_MAX_FAILURES;
  const parsed = raw ? Number.parseInt(raw, 10) : 3;

  if (!Number.isFinite(parsed) || parsed < 1) return 3;

  return parsed;
}

function rowsOf<T>(result: QueryResult): T[] {
  return (result.rows ?? []) as T[];
}

function toClaimedSchedulerJob(row: SchedulerRow): ClaimedSchedulerJob {
  return {
    id: row.id,
    attemptId: row.attempt_id,
    jobKind: row.job_kind,
    projectId: row.project_id,
    target: row.target ?? {},
    previousNextRunAt: coerceDate(row.previous_next_run_at),
    nextRunAt: coerceDate(row.next_run_at),
    cadenceIntervalSeconds: row.cadence_interval_seconds,
    cronExpr: row.cron_expr,
    timezone: row.timezone,
    leaseExpiresAt: coerceDate(row.lease_expires_at),
  };
}

function coerceDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}
