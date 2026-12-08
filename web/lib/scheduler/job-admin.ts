import "server-only";

import { randomUUID } from "node:crypto";

import { sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { nextFireAt, validateCronExpression } from "@/lib/run-schedules/cron";
import { schedulerJobError } from "@/lib/scheduler/job-error";
import {
  schedulerAgentTickMaxFailures,
  type SchedulerJobKind,
} from "@/lib/scheduler/jobs";
import {
  isReservedSingletonIdMismatch,
  isSeededSingletonSchedulerJob,
  isSystemManagedSchedulerJobKind,
} from "@/lib/scheduler/job-catalog";
import { normalizeSchedulerTargetDraft } from "@/lib/scheduler/job-targets";

type AdminDb = {
  execute(query: SQL): Promise<{ rows?: unknown[] }>;
  transaction?<T>(operation: (tx: AdminDb) => Promise<T>): Promise<T>;
};

const MAX_PG_INT4 = 2_147_483_647;

async function withOptionalTransaction<T>(
  database: AdminDb,
  operation: (tx: AdminDb) => Promise<T>,
): Promise<T> {
  if (typeof database.transaction === "function") {
    return database.transaction((tx) => operation(tx));
  }

  return operation(database);
}

function assertCleanTextId(value: string, fieldName: string): void {
  if (value.includes("\0")) {
    throw new MaisterError("CONFIG", `${fieldName} must not contain NUL bytes`);
  }
  if (value.length === 0 || value.length > 128) {
    throw new MaisterError("CONFIG", `${fieldName} must be 1..128 characters`);
  }
}

function assertPositiveInt4(value: number, fieldName: string): void {
  if (!Number.isInteger(value) || value <= 0 || value > MAX_PG_INT4) {
    throw schedulerJobError(
      "scheduler_job_cadence_invalid",
      `scheduler ${fieldName} must be an integer between 1 and ${MAX_PG_INT4}: ${value}`,
    );
  }
}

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
  const id = input.id !== undefined ? input.id.trim() : randomUUID();

  assertCleanTextId(id, "id");

  const projectId =
    input.projectId === undefined || input.projectId === null
      ? null
      : input.projectId.trim();

  if (projectId !== null) {
    assertCleanTextId(projectId, "projectId");
  }

  const target = normalizeAdminSchedulerTarget(
    input.jobKind,
    input.target ?? {},
  );

  const hasInterval = input.cadenceIntervalSeconds !== undefined;
  const hasCron = input.cronExpr !== undefined;
  const hasTz = input.timezone !== undefined;

  if (
    isReservedSingletonIdMismatch({
      id,
      jobKind: input.jobKind,
    })
  ) {
    throw new MaisterError(
      "CONFIG",
      `reserved seeded singleton job id ${id} cannot be created with jobKind ${input.jobKind}`,
    );
  }

  const isSingleton = isSeededSingletonSchedulerJob({
    id,
    jobKind: input.jobKind,
  });

  if (hasInterval && (hasCron || hasTz)) {
    throw schedulerJobError(
      "scheduler_job_cadence_invalid",
      "cannot combine cadenceIntervalSeconds with cronExpr/timezone",
    );
  }

  if (isSingleton && (hasCron || hasTz)) {
    throw schedulerJobError(
      "scheduler_job_cadence_invalid",
      `seeded singleton scheduler job must use interval cadence: ${id}`,
    );
  }

  if (isSingleton && projectId !== null) {
    throw new MaisterError(
      "CONFIG",
      `seeded singleton scheduler job must be global: ${id}`,
    );
  }

  let cadenceIntervalSeconds: number | null = null;
  let cronExpr: string | null = null;
  let timezone: string | null = null;
  let defaultNextRunAt: Date = new Date();

  if (hasInterval) {
    assertPositiveInt4(
      input.cadenceIntervalSeconds!,
      "cadence_interval_seconds",
    );
    cadenceIntervalSeconds = input.cadenceIntervalSeconds!;
  } else if (hasCron && hasTz) {
    const trimmedCron = input.cronExpr!.trim();
    const trimmedTz = input.timezone!.trim();

    if (
      trimmedCron.includes("\0") ||
      trimmedCron.length === 0 ||
      trimmedCron.length > 100
    ) {
      throw schedulerJobError(
        "scheduler_job_cadence_invalid",
        "scheduler cron_expr must be 1..100 characters",
      );
    }
    if (
      trimmedTz.includes("\0") ||
      trimmedTz.length === 0 ||
      trimmedTz.length > 64
    ) {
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

  const maxFailures = input.maxFailures ?? defaultMaxFailures(input.jobKind);

  assertPositiveInt4(maxFailures, "max_failures");

  const nextRunAt = input.nextRunAt ?? defaultNextRunAt;

  await withOptionalTransaction(database, async (tx) => {
    if (projectId !== null) {
      const projectCheck = await tx.execute(sql`
        SELECT id
        FROM projects
        WHERE id = ${projectId} AND archived_at IS NULL
        LIMIT 1
        FOR SHARE
      `);

      if (rowsOf<{ id: string }>(projectCheck).length === 0) {
        throw new MaisterError(
          "PRECONDITION",
          `active project not found: ${projectId}`,
        );
      }
    }

    if (input.jobKind === "flow_run") {
      await assertActiveFlowRunTask(tx, {
        projectId,
        taskId: String(target.taskId),
      });
    }

    const result = await tx.execute(sql`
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
        ${projectId},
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
  });

  log.info({ id, jobKind: input.jobKind }, "scheduler job created");

  return { id };
}

export async function updateSchedulerJob(
  jobId: string,
  input: UpdateSchedulerJobInput,
  db?: AdminDb,
): Promise<void> {
  assertCleanTextId(jobId, "jobId");

  const hasInterval = input.cadenceIntervalSeconds !== undefined;
  const hasCronPatch =
    input.cronExpr !== undefined || input.timezone !== undefined;

  if (hasInterval && hasCronPatch) {
    throw schedulerJobError(
      "scheduler_job_cadence_invalid",
      "cannot combine cadenceIntervalSeconds with cronExpr/timezone",
    );
  }

  if (hasInterval) {
    assertPositiveInt4(
      input.cadenceIntervalSeconds!,
      "cadence_interval_seconds",
    );
  }

  if (input.maxFailures !== undefined) {
    assertPositiveInt4(input.maxFailures, "max_failures");
  }

  const database = db ?? (getDb() as unknown as AdminDb);

  await withOptionalTransaction(database, async (tx) => {
    const existing = await tx.execute(sql`
      SELECT id, project_id, job_kind, cadence_interval_seconds, cron_expr, timezone, disabled_at
      FROM scheduler_jobs
      WHERE id = ${jobId}
      LIMIT 1
      FOR UPDATE
    `);
    const row = rowsOf<{
      id: string;
      project_id: string | null;
      job_kind: SchedulerJobKind;
      cadence_interval_seconds: number | null;
      cron_expr: string | null;
      timezone: string | null;
      disabled_at: Date | string | null;
    }>(existing)[0];

    if (!row) {
      throw schedulerJobError(
        "scheduler_job_missing",
        `scheduler job not found: ${jobId}`,
      );
    }

    if (row.project_id !== null) {
      const projectCheck = await tx.execute(sql`
        SELECT id
        FROM projects
        WHERE id = ${row.project_id} AND archived_at IS NULL
        LIMIT 1
        FOR SHARE
      `);

      if (rowsOf<{ id: string }>(projectCheck).length === 0) {
        log.warn(
          { jobId, projectId: row.project_id },
          "[FIX:scheduler-admin] rejected update for archived project job",
        );
        throw new MaisterError(
          "PRECONDITION",
          `active project not found: ${row.project_id}`,
        );
      }
    }

    const rowIsProtectedTarget =
      isSystemManagedSchedulerJobKind(row.job_kind) ||
      isSeededSingletonSchedulerJob({
        id: row.id ?? jobId,
        jobKind: row.job_kind,
      });

    if (input.target !== undefined && rowIsProtectedTarget) {
      throw schedulerJobError(
        "scheduler_job_target_invalid",
        `target cannot be edited for system-managed or seeded singleton scheduler job: ${jobId}`,
      );
    }

    const target =
      input.target === undefined
        ? undefined
        : normalizeAdminSchedulerTarget(row.job_kind, input.target);

    if (target !== undefined && row.job_kind === "flow_run") {
      await assertActiveFlowRunTask(tx, {
        projectId: row.project_id,
        taskId: String(target.taskId),
      });
    }

    const sets: SQL[] = [sql`updated_at = now()`];
    let computedCronNextRunAt: Date | null = null;
    let clampIntervalNextRunSeconds: number | null = null;
    const isReEnabling =
      input.enabled === true &&
      row.disabled_at !== null &&
      row.disabled_at !== undefined;

    if (target !== undefined) {
      sets.push(sql`target = ${JSON.stringify(target)}::jsonb`);
    } else if (input.enabled === true) {
      sets.push(sql`target = target - 'archivedDisabled'`);
    }

    if (hasInterval) {
      sets.push(
        sql`cadence_interval_seconds = ${input.cadenceIntervalSeconds}`,
      );
      sets.push(sql`cron_expr = NULL`);
      sets.push(sql`timezone = NULL`);
      if (row.cron_expr !== null && input.nextRunAt === undefined) {
        clampIntervalNextRunSeconds = input.cadenceIntervalSeconds!;
      }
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
        nextCron.includes("\0") ||
        nextCron.length === 0 ||
        nextCron.length > 100 ||
        nextTz.includes("\0") ||
        nextTz.length === 0 ||
        nextTz.length > 64
      ) {
        throw schedulerJobError(
          "scheduler_job_cadence_invalid",
          "cron schedule requires valid cronExpr (1..100) and timezone (1..64)",
        );
      }

      const cronChanged =
        row.cron_expr === null ||
        nextCron !== row.cron_expr ||
        nextTz !== row.timezone;

      try {
        validateCronExpression(nextCron, nextTz);
        if (input.nextRunAt === undefined && (cronChanged || isReEnabling)) {
          computedCronNextRunAt = nextFireAt(nextCron, nextTz, new Date());
        }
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
      isReEnabling &&
      input.nextRunAt === undefined &&
      row.cron_expr !== null &&
      row.timezone !== null
    ) {
      try {
        validateCronExpression(row.cron_expr, row.timezone);
        computedCronNextRunAt = nextFireAt(
          row.cron_expr,
          row.timezone,
          new Date(),
        );
      } catch (err) {
        throw schedulerJobError(
          "scheduler_job_cadence_invalid",
          err instanceof Error
            ? err.message
            : "stored cron expression is invalid; repair cronExpr/timezone before re-enabling",
        );
      }
    }

    if (input.maxFailures !== undefined) {
      sets.push(sql`max_failures = ${input.maxFailures}`);
    }
    if (input.nextRunAt !== undefined) {
      sets.push(sql`next_run_at = ${input.nextRunAt}`);
    } else if (computedCronNextRunAt !== null) {
      sets.push(sql`next_run_at = ${computedCronNextRunAt}`);
    } else if (clampIntervalNextRunSeconds !== null) {
      sets.push(
        sql`next_run_at = least(next_run_at, now() + (${clampIntervalNextRunSeconds}::bigint * interval '1 second'))`,
      );
    }
    if (input.enabled === true) {
      sets.push(sql`disabled_at = NULL`);
      sets.push(sql`consecutive_failures = 0`);
    }
    if (input.enabled === false) {
      sets.push(sql`disabled_at = now()`);
    }

    const result = await tx.execute(sql`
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
  });

  log.info({ jobId }, "scheduler job updated");
}

export async function deleteSchedulerJob(
  jobId: string,
  db?: AdminDb,
): Promise<void> {
  assertCleanTextId(jobId, "jobId");

  const database = db ?? (getDb() as unknown as AdminDb);

  await withOptionalTransaction(database, async (tx) => {
    const existing = await tx.execute(sql`
      SELECT id, job_kind FROM scheduler_jobs WHERE id = ${jobId} LIMIT 1 FOR UPDATE
    `);
    const row = rowsOf<{ id?: string; job_kind: SchedulerJobKind }>(
      existing,
    )[0];

    if (!row) {
      throw schedulerJobError(
        "scheduler_job_missing",
        `scheduler job not found: ${jobId}`,
      );
    }
    if (
      isSystemManagedSchedulerJobKind(row.job_kind) ||
      isSeededSingletonSchedulerJob({
        id: row.id ?? jobId,
        jobKind: row.job_kind,
      })
    ) {
      throw schedulerJobError(
        "scheduler_job_system_managed",
        `system-managed scheduler job cannot be deleted: ${jobId}`,
      );
    }

    const result = await tx.execute(sql`
      DELETE FROM scheduler_jobs WHERE id = ${jobId} RETURNING id
    `);

    if (rowsOf<{ id: string }>(result).length === 0) {
      throw schedulerJobError(
        "scheduler_job_missing",
        `scheduler job not found: ${jobId}`,
      );
    }
  });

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

async function assertActiveFlowRunTask(
  tx: AdminDb,
  input: { projectId: string | null; taskId: string },
): Promise<void> {
  const result = await tx.execute(sql`
    SELECT t.id, t.project_id
    FROM tasks t
    INNER JOIN projects p ON p.id = t.project_id
    WHERE t.id = ${input.taskId}
      AND p.archived_at IS NULL
    LIMIT 1
    FOR SHARE
  `);
  const task = rowsOf<{ id: string; project_id: string }>(result)[0];

  if (!task) {
    throw new MaisterError(
      "PRECONDITION",
      `active task not found: ${input.taskId}`,
    );
  }
  if (input.projectId !== null && task.project_id !== input.projectId) {
    throw new MaisterError(
      "PRECONDITION",
      `task ${input.taskId} does not belong to project ${input.projectId}`,
    );
  }
}

function rowsOf<T>(result: { rows?: unknown[] }): T[] {
  return (result.rows ?? []) as T[];
}
