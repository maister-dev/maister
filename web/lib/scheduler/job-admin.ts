import "server-only";

import { randomUUID } from "node:crypto";

import { sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { nextFireAt, validateCronExpression } from "@/lib/run-schedules/cron";
import { schedulerJobError } from "@/lib/scheduler/job-error";
import {
  schedulerAgentTickMaxFailures,
  type SchedulerJobKind,
} from "@/lib/scheduler/jobs";
import {
  isSeededSingletonSchedulerJob,
  isSystemManagedSchedulerJobKind,
} from "@/lib/scheduler/job-catalog";
import { normalizeSchedulerTargetDraft } from "@/lib/scheduler/job-targets";

type AdminDb = {
  execute(query: SQL): Promise<{ rows?: unknown[] }>;
};

export type CreateSchedulerJobInput = {
  id?: string;
  jobKind: SchedulerJobKind;
  target?: Record<string, unknown>;
  cadenceIntervalSeconds?: number;
  cronExpr?: string;
  timezone?: string;
  maxFailures?: number;
  nextRunAt?: Date;
  projectId?: string | null;
};

export type UpdateSchedulerJobInput = {
  target?: Record<string, unknown>;
  cadenceIntervalSeconds?: number;
  cronExpr?: string;
  timezone?: string;
  maxFailures?: number;
  nextRunAt?: Date;
  enabled?: boolean;
};

const DEFAULT_MAX_FAILURES = 3;

const log = pino({
  name: "scheduler-job-admin",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function createSchedulerJob(
  input: CreateSchedulerJobInput,
  db?: AdminDb,
): Promise<{ id: string }> {
  const database = db ?? (getDb() as unknown as AdminDb);
  const target = normalizeAdminSchedulerTarget(
    input.jobKind,
    input.target ?? {},
  );

  const hasInterval = input.cadenceIntervalSeconds !== undefined;
  const hasCron = input.cronExpr !== undefined;
  const hasTz = input.timezone !== undefined;

  if (hasInterval && (hasCron || hasTz)) {
    throw schedulerJobError(
      "scheduler_job_cadence_invalid",
      "cannot combine cadenceIntervalSeconds with cronExpr/timezone",
    );
  }

  let cadenceIntervalSeconds: number | null = null;
  let cronExpr: string | null = null;
  let timezone: string | null = null;
  let defaultNextRunAt: Date = new Date();

  if (hasInterval) {
    if (
      !Number.isInteger(input.cadenceIntervalSeconds) ||
      input.cadenceIntervalSeconds! <= 0
    ) {
      throw schedulerJobError(
        "scheduler_job_cadence_invalid",
        `scheduler cadence_interval_seconds must be positive: ${input.cadenceIntervalSeconds}`,
      );
    }
    cadenceIntervalSeconds = input.cadenceIntervalSeconds!;
  } else if (hasCron && hasTz) {
    const trimmedCron = input.cronExpr!.trim();
    const trimmedTz = input.timezone!.trim();

    if (trimmedCron.length === 0 || trimmedCron.length > 100) {
      throw schedulerJobError(
        "scheduler_job_cadence_invalid",
        "scheduler cron_expr must be 1..100 characters",
      );
    }
    if (trimmedTz.length === 0 || trimmedTz.length > 64) {
      throw schedulerJobError(
        "scheduler_job_cadence_invalid",
        "scheduler timezone must be 1..64 characters",
      );
    }
    try {
      validateCronExpression(trimmedCron, trimmedTz);
      defaultNextRunAt = nextFireAt(trimmedCron, trimmedTz, new Date());
    } catch (err) {
      throw schedulerJobError(
        "scheduler_job_cadence_invalid",
        err instanceof Error ? err.message : "invalid cron expression",
      );
    }
    cronExpr = trimmedCron;
    timezone = trimmedTz;
  } else {
    throw schedulerJobError(
      "scheduler_job_cadence_invalid",
      "must provide either cadenceIntervalSeconds or both cronExpr and timezone",
    );
  }

  const id = input.id ?? randomUUID();
  const maxFailures = input.maxFailures ?? defaultMaxFailures(input.jobKind);
  const nextRunAt = input.nextRunAt ?? defaultNextRunAt;
  const result = await database.execute(sql`
    INSERT INTO scheduler_jobs (
      id,
      project_id,
      job_kind,
      target,
      cadence_interval_seconds,
      cron_expr,
      timezone,
      next_run_at,
      max_failures,
      created_at,
      updated_at
    )
    VALUES (
      ${id},
      ${input.projectId ?? null},
      ${input.jobKind},
      ${JSON.stringify(target)}::jsonb,
      ${cadenceIntervalSeconds},
      ${cronExpr},
      ${timezone},
      ${nextRunAt},
      ${maxFailures},
      now(),
      now()
    )
    ON CONFLICT (id) DO NOTHING
    RETURNING id
  `);

  if (rowsOf<{ id: string }>(result).length === 0) {
    throw schedulerJobError(
      "scheduler_job_id_in_use",
      `scheduler job already exists: ${id}`,
    );
  }

  log.info({ id, jobKind: input.jobKind }, "scheduler job created");

  return { id };
}

export async function updateSchedulerJob(
  jobId: string,
  input: UpdateSchedulerJobInput,
  db?: AdminDb,
): Promise<void> {
  const database = db ?? (getDb() as unknown as AdminDb);
  const existing = await database.execute(sql`
    SELECT id, job_kind, cadence_interval_seconds, cron_expr, timezone
    FROM scheduler_jobs
    WHERE id = ${jobId}
    LIMIT 1
  `);
  const row = rowsOf<{
    id: string;
    job_kind: SchedulerJobKind;
    cadence_interval_seconds: number | null;
    cron_expr: string | null;
    timezone: string | null;
  }>(existing)[0];

  if (!row) {
    throw schedulerJobError(
      "scheduler_job_missing",
      `scheduler job not found: ${jobId}`,
    );
  }
  const target =
    input.target === undefined
      ? undefined
      : normalizeAdminSchedulerTarget(row.job_kind, input.target);

  const hasInterval = input.cadenceIntervalSeconds !== undefined;
  const hasCronPatch =
    input.cronExpr !== undefined || input.timezone !== undefined;

  if (hasInterval && hasCronPatch) {
    throw schedulerJobError(
      "scheduler_job_cadence_invalid",
      "cannot combine cadenceIntervalSeconds with cronExpr/timezone",
    );
  }

  if (hasInterval && input.cadenceIntervalSeconds! <= 0) {
    throw schedulerJobError(
      "scheduler_job_cadence_invalid",
      `scheduler cadence_interval_seconds must be positive: ${input.cadenceIntervalSeconds}`,
    );
  }

  const sets: SQL[] = [sql`updated_at = now()`];
  let computedCronNextRunAt: Date | null = null;

  if (target !== undefined) {
    sets.push(sql`target = ${JSON.stringify(target)}::jsonb`);
  }
  if (hasInterval) {
    sets.push(sql`cadence_interval_seconds = ${input.cadenceIntervalSeconds}`);
    sets.push(sql`cron_expr = NULL`);
    sets.push(sql`timezone = NULL`);
  } else if (hasCronPatch) {
    if (
      isSeededSingletonSchedulerJob({
        id: row.id ?? jobId,
        jobKind: row.job_kind,
      })
    ) {
      throw schedulerJobError(
        "scheduler_job_cadence_invalid",
        `seeded singleton scheduler job must use interval cadence: ${jobId}`,
      );
    }

    const nextCron = (input.cronExpr ?? row.cron_expr ?? "").trim();
    const nextTz = (input.timezone ?? row.timezone ?? "").trim();

    if (
      nextCron.length === 0 ||
      nextCron.length > 100 ||
      nextTz.length === 0 ||
      nextTz.length > 64
    ) {
      throw schedulerJobError(
        "scheduler_job_cadence_invalid",
        "cron schedule requires valid cronExpr (1..100) and timezone (1..64)",
      );
    }

    try {
      validateCronExpression(nextCron, nextTz);
      computedCronNextRunAt = nextFireAt(nextCron, nextTz, new Date());
    } catch (err) {
      throw schedulerJobError(
        "scheduler_job_cadence_invalid",
        err instanceof Error ? err.message : "invalid cron expression",
      );
    }

    sets.push(sql`cadence_interval_seconds = NULL`);
    sets.push(sql`cron_expr = ${nextCron}`);
    sets.push(sql`timezone = ${nextTz}`);
  } else if (
    input.enabled === true &&
    input.nextRunAt === undefined &&
    row.cron_expr !== null &&
    row.timezone !== null
  ) {
    try {
      computedCronNextRunAt = nextFireAt(
        row.cron_expr,
        row.timezone,
        new Date(),
      );
    } catch {
      // Let existing next_run_at stand; claimDueJobs safely disables invalid cron.
    }
  }
  if (input.maxFailures !== undefined) {
    sets.push(sql`max_failures = ${input.maxFailures}`);
  }
  if (input.nextRunAt !== undefined) {
    sets.push(sql`next_run_at = ${input.nextRunAt}`);
  } else if (computedCronNextRunAt !== null) {
    sets.push(sql`next_run_at = ${computedCronNextRunAt}`);
  }
  if (input.enabled === true) {
    sets.push(sql`disabled_at = NULL`);
    sets.push(sql`consecutive_failures = 0`);
  }
  if (input.enabled === false) {
    sets.push(sql`disabled_at = now()`);
  }

  const result = await database.execute(sql`
    UPDATE scheduler_jobs
    SET ${sql.join(sets, sql`, `)}
    WHERE id = ${jobId}
    RETURNING id
  `);

  if (rowsOf<{ id: string }>(result).length === 0) {
    throw schedulerJobError(
      "scheduler_job_missing",
      `scheduler job not found: ${jobId}`,
    );
  }

  log.info({ jobId }, "scheduler job updated");
}

export async function deleteSchedulerJob(
  jobId: string,
  db?: AdminDb,
): Promise<void> {
  const database = db ?? (getDb() as unknown as AdminDb);
  const existing = await database.execute(sql`
    SELECT job_kind FROM scheduler_jobs WHERE id = ${jobId} LIMIT 1
  `);
  const row = rowsOf<{ job_kind: SchedulerJobKind }>(existing)[0];

  if (!row) {
    throw schedulerJobError(
      "scheduler_job_missing",
      `scheduler job not found: ${jobId}`,
    );
  }
  if (isSystemManagedSchedulerJobKind(row.job_kind)) {
    throw schedulerJobError(
      "scheduler_job_system_managed",
      `system-managed scheduler job cannot be deleted: ${jobId}`,
    );
  }

  const result = await database.execute(sql`
    DELETE FROM scheduler_jobs WHERE id = ${jobId} RETURNING id
  `);

  if (rowsOf<{ id: string }>(result).length === 0) {
    throw schedulerJobError(
      "scheduler_job_missing",
      `scheduler job not found: ${jobId}`,
    );
  }

  log.info({ jobId }, "scheduler job deleted");
}

function defaultMaxFailures(jobKind: SchedulerJobKind): number {
  return jobKind === "agent_tick"
    ? schedulerAgentTickMaxFailures()
    : DEFAULT_MAX_FAILURES;
}

function normalizeAdminSchedulerTarget(
  jobKind: SchedulerJobKind | undefined,
  target: Record<string, unknown>,
): Record<string, unknown> {
  if (jobKind === undefined) {
    throw schedulerJobError(
      "scheduler_job_kind_unknown",
      "scheduler job kind is unknown",
    );
  }

  try {
    return normalizeSchedulerTargetDraft({ draft: target, jobKind });
  } catch (err) {
    log.warn(
      {
        err: err instanceof Error ? err.message : String(err),
        jobKind,
        targetKeys: Object.keys(target).sort(),
      },
      "[FIX:scheduler-target-validation] rejected invalid scheduler target",
    );

    throw schedulerJobError(
      "scheduler_job_target_invalid",
      err instanceof Error ? err.message : String(err),
    );
  }
}

function rowsOf<T>(result: { rows?: unknown[] }): T[] {
  return (result.rows ?? []) as T[];
}
