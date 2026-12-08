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
const POSTGRES_SAFE_TEXT_RE =
  /^(?:[^\u0000\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$/;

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
  if (!POSTGRES_SAFE_TEXT_RE.test(value)) {
    throw new MaisterError(
      "CONFIG",
      `${fieldName} contains unsupported Unicode or NUL`,
    );
  }
  if (value.length === 0 || value.length > 128) {
    throw new MaisterError("CONFIG", `${fieldName} must be 1..128 characters`);
  }
}

function assertPositiveInt4(
  value: number,
  fieldName: string,
  cadenceReason = false,
): void {
  if (!Number.isInteger(value) || value <= 0 || value > MAX_PG_INT4) {
    const message = `scheduler ${fieldName} must be an integer between 1 and ${MAX_PG_INT4}: ${value}`;

    if (cadenceReason) {
      throw schedulerJobError("scheduler_job_cadence_invalid", message);
    }

    throw new MaisterError("CONFIG", message);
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
      true,
    );
    cadenceIntervalSeconds = input.cadenceIntervalSeconds!;
  } else if (hasCron && hasTz) {
    const trimmedCron = input.cronExpr!.trim();
    const trimmedTz = input.timezone!.trim();

    if (
      !POSTGRES_SAFE_TEXT_RE.test(trimmedCron) ||
      trimmedCron.length === 0 ||
      trimmedCron.length > 100
    ) {
      throw schedulerJobError(
        "scheduler_job_cadence_invalid",
        "scheduler cron_expr must be 1..100 characters",
      );
    }
    if (
      !POSTGRES_SAFE_TEXT_RE.test(trimmedTz) ||
      trimmedTz.length === 0 ||
      trimmedTz.length > 64
    ) {
      throw schedulerJobError(
        "scheduler_job_cadence_invalid",
        "scheduler timezone must be 1..64 characters",
      );
    }
    try {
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
    let effectiveProjectId = projectId;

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
      // Derive the owning active project from the authorized task record so
      // `flow_run` jobs never bypass archived-project invariants when
      // `projectId` is omitted.
      effectiveProjectId = await assertActiveFlowRunTask(tx, {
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
        ${effectiveProjectId},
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
      true,
    );
  }

  if (input.maxFailures !== undefined) {
    assertPositiveInt4(input.maxFailures, "max_failures");
  }

  const database = db ?? (getDb() as unknown as AdminDb);

  await withOptionalTransaction(database, async (tx) => {
    const existing = await tx.execute(sql`
      SELECT id, project_id, job_kind, target, cadence_interval_seconds, cron_expr, timezone, disabled_at
      FROM scheduler_jobs
      WHERE id = ${jobId}
      LIMIT 1
      FOR UPDATE
    `);
    const row = rowsOf<{
      id: string;
      project_id: string | null;
      job_kind: SchedulerJobKind;
      target?: Record<string, unknown> | null;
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

    const sets: SQL[] = [sql`updated_at = now()`];

    if (row.job_kind === "flow_run") {
      if (target !== undefined) {
        const derivedProjectId = await assertActiveFlowRunTask(tx, {
          projectId: row.project_id,
          taskId: String(target.taskId),
        });

        if (row.project_id === null) {
          sets.push(sql`project_id = ${derivedProjectId}`);
        }
      } else if (row.project_id === null) {
        const existingTaskId =
          row.target && typeof row.target.taskId === "string"
            ? row.target.taskId.trim()
            : "";

        if (existingTaskId.length > 0) {
          const derivedProjectId = await assertActiveFlowRunTask(tx, {
            projectId: null,
            taskId: existingTaskId,
          });

          sets.push(sql`project_id = ${derivedProjectId}`);
        }
      }
    }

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
        !POSTGRES_SAFE_TEXT_RE.test(nextCron) ||
        nextCron.length === 0 ||
        nextCron.length > 100 ||
        !POSTGRES_SAFE_TEXT_RE.test(nextTz) ||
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
        if (input.nextRunAt === undefined && (cronChanged || isReEnabling)) {
          computedCronNextRunAt = nextFireAt(nextCron, nextTz, new Date());
        } else {
          validateCronExpression(nextCron, nextTz);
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
      row.cron_expr !== null &&
      row.timezone !== null
    ) {
      try {
        if (input.nextRunAt === undefined) {
          computedCronNextRunAt = nextFireAt(
            row.cron_expr,
            row.timezone,
            new Date(),
          );
        } else {
          validateCronExpression(row.cron_expr, row.timezone);
        }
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
      SELECT id, project_id, job_kind
      FROM scheduler_jobs
      WHERE id = ${jobId}
      LIMIT 1
      FOR UPDATE
    `);
    const row = rowsOf<{
      id?: string;
      project_id?: string | null;
      job_kind: SchedulerJobKind;
    }>(existing)[0];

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

    if (row.project_id !== null && row.project_id !== undefined) {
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
          "[FIX:scheduler-admin] rejected delete for archived project job",
        );
        throw new MaisterError(
          "PRECONDITION",
          `active project not found: ${row.project_id}`,
        );
      }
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
): Promise<string> {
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

  return task.project_id;
}

function rowsOf<T>(result: { rows?: unknown[] }): T[] {
  return (result.rows ?? []) as T[];
}
