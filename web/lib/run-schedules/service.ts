import "server-only";

import type { RunSchedule, RunScheduleOverlapPolicy } from "@/lib/db/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { and, eq, isNull } from "drizzle-orm";
import pino from "pino";

import { fenceScheduleChange } from "./attempts";

import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { nextFireAt, validateCronExpression } from "@/lib/run-schedules/cron";
import { deriveDefaultScheduleName } from "@/lib/run-schedules/cron-builder";

const { platformAcpRunners, projects, runSchedules, tasks } = schema;

const log = pino({
  name: "run-schedules",
  level: process.env.LOG_LEVEL ?? "info",
});

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

export type CreateScheduleInput = {
  projectId: string;
  taskId: string;
  name?: string | null;
  cronExpr: string;
  timezone: string;
  overlapPolicy?: RunScheduleOverlapPolicy;
  runnerId?: string | null;
  enabled?: boolean;
  actorUserId: string | null;
};

export type UpdateSchedulePatch = {
  name?: string | null;
  cronExpr?: string;
  timezone?: string;
  overlapPolicy?: RunScheduleOverlapPolicy;
  runnerId?: string | null;
  enabled?: boolean;
};

export type ScheduleActor = {
  expectedRevision?: number;
  database?: NodePgDatabase<typeof schema>;
  actorUserId: string | null;
};

export async function createSchedule(
  input: CreateScheduleInput,
  database: NodePgDatabase<typeof schema> = db(),
): Promise<RunSchedule> {
  const cronExpr = input.cronExpr.trim();
  const timezone = input.timezone.trim();

  validateCronExpression(cronExpr, timezone);

  const scheduleId = crypto.randomUUID();

  const { derivedNameUsed, row: inserted } = await database.transaction(
    async (tx) => {
      const projectRows = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(eq(projects.id, input.projectId), isNull(projects.archivedAt)),
        )
        .for("share");

      if (projectRows.length === 0) {
        throw new MaisterError(
          "PRECONDITION",
          `Active project not found: ${input.projectId}`,
        );
      }

      const taskRows = await tx
        .select({
          projectId: tasks.projectId,
          status: tasks.status,
          title: tasks.title,
        })
        .from(tasks)
        .where(eq(tasks.id, input.taskId));
      const task = taskRows[0];

      if (!task || task.projectId !== input.projectId) {
        throw new MaisterError(
          "PRECONDITION",
          `Task not found in project: ${input.taskId}`,
        );
      }
      // Terminal tasks can never fire — the launch gate refuses target_terminal,
      // so a schedule on one would only ever record skipped_target_terminal.
      if (task.status === "Done" || task.status === "Abandoned") {
        throw new MaisterError(
          "PRECONDITION",
          `Cannot schedule a terminal task (${task.status}): ${input.taskId}`,
        );
      }

      if (input.runnerId != null) {
        const runnerRows = await tx
          .select({ id: platformAcpRunners.id })
          .from(platformAcpRunners)
          .where(eq(platformAcpRunners.id, input.runnerId));

        if (runnerRows.length === 0) {
          throw new MaisterError("CONFIG", `Unknown runner: ${input.runnerId}`);
        }
      }

      const trimmedName = input.name?.trim() ?? "";
      const isDerived = trimmedName.length === 0;
      const resolvedName = isDerived
        ? deriveDefaultScheduleName(task.title)
        : Array.from(trimmedName).slice(0, 120).join("");
      const firstFireAt = nextFireAt(cronExpr, timezone, new Date());

      const rows = await tx
        .insert(runSchedules)
        .values({
          id: scheduleId,
          projectId: input.projectId,
          taskId: input.taskId,
          name: resolvedName,
          cronExpr,
          timezone,
          overlapPolicy: input.overlapPolicy ?? "skip",
          runnerId: input.runnerId ?? null,
          enabled: input.enabled ?? true,
          nextFireAt: firstFireAt,
          createdByUserId: input.actorUserId,
        })
        .returning();

      return { derivedNameUsed: isDerived, row: rows[0] };
    },
  );

  log.info(
    {
      scheduleId,
      projectId: input.projectId,
      action: "create",
      derivedNameUsed,
      actorUserId: input.actorUserId,
    },
    "run schedule created",
  );

  return inserted;
}

export async function updateSchedule(
  projectId: string,
  scheduleId: string,
  patch: UpdateSchedulePatch,
  actor: ScheduleActor,
): Promise<RunSchedule | null> {
  const updated = await (actor.database ?? db()).transaction(async (tx) => {
    const projectRows = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)))
      .for("share");

    if (projectRows.length === 0) return null;

    const rows = await tx
      .select()
      .from(runSchedules)
      .where(
        and(
          eq(runSchedules.id, scheduleId),
          eq(runSchedules.projectId, projectId),
        ),
      )
      .for("update");
    const current = rows[0];

    if (!current) return null;
    await fenceScheduleChange(tx, current, actor.expectedRevision);

    const patchedCronExpr =
      patch.cronExpr !== undefined ? patch.cronExpr.trim() : undefined;
    const patchedTimezone =
      patch.timezone !== undefined ? patch.timezone.trim() : undefined;
    const effectiveCronExpr = patchedCronExpr ?? current.cronExpr;
    const effectiveTimezone = patchedTimezone ?? current.timezone;

    if (patchedCronExpr !== undefined || patchedTimezone !== undefined) {
      validateCronExpression(effectiveCronExpr, effectiveTimezone);
    }

    if (patch.runnerId !== undefined && patch.runnerId !== null) {
      const runnerRows = await tx
        .select({ id: platformAcpRunners.id })
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, patch.runnerId));

      if (runnerRows.length === 0) {
        throw new MaisterError("CONFIG", `Unknown runner: ${patch.runnerId}`);
      }
    }

    const values: Partial<typeof runSchedules.$inferInsert> = {
      revision: current.revision + 1,
      updatedAt: new Date(),
    };

    let derivedNameUsed = false;

    if (patch.name !== undefined) {
      const trimmedName = patch.name?.trim() ?? "";

      if (trimmedName.length > 0) {
        values.name = Array.from(trimmedName).slice(0, 120).join("");
      } else {
        const taskRows = await tx
          .select({ title: tasks.title })
          .from(tasks)
          .where(eq(tasks.id, current.taskId));

        values.name = deriveDefaultScheduleName(taskRows[0]?.title);
        derivedNameUsed = true;
      }
    }
    if (patchedCronExpr !== undefined) values.cronExpr = patchedCronExpr;
    if (patchedTimezone !== undefined) values.timezone = patchedTimezone;
    if (patch.overlapPolicy !== undefined) {
      values.overlapPolicy = patch.overlapPolicy;
    }
    if (patch.runnerId !== undefined) values.runnerId = patch.runnerId;
    if (patch.enabled !== undefined) values.enabled = patch.enabled;

    // Re-arm only when cadence/timezone actually changes or on the
    // Paused→Active transition — a redundant enabled:true or unchanged
    // cron/timezone (e.g. bundled with a rename) must not push a due fire
    // forward.
    const recompute =
      (patchedCronExpr !== undefined && patchedCronExpr !== current.cronExpr) ||
      (patchedTimezone !== undefined && patchedTimezone !== current.timezone) ||
      (patch.enabled === true && !current.enabled);

    if (recompute) {
      values.nextFireAt = nextFireAt(
        effectiveCronExpr,
        effectiveTimezone,
        new Date(),
      );
    }

    if (patch.enabled === false) {
      values.queueOnePending = false;
      values.queuedFireAt = null;
    }

    const updatedRows = await tx
      .update(runSchedules)
      .set(values)
      .where(
        and(
          eq(runSchedules.id, scheduleId),
          eq(runSchedules.projectId, projectId),
        ),
      )
      .returning();

    return updatedRows[0] ? { row: updatedRows[0], derivedNameUsed } : null;
  });

  if (updated) {
    log.info(
      {
        scheduleId,
        projectId,
        action: "update",
        derivedNameUsed: updated.derivedNameUsed,
        actorUserId: actor.actorUserId,
      },
      "run schedule updated",
    );
  }

  return updated?.row ?? null;
}

export async function deleteSchedule(
  projectId: string,
  scheduleId: string,
  actor: ScheduleActor,
): Promise<boolean> {
  const deleted = await (actor.database ?? db()).transaction(async (tx) => {
    const projectRows = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)))
      .for("share");

    if (projectRows.length === 0) return false;

    const [current] = await tx
      .select()
      .from(runSchedules)
      .where(
        and(
          eq(runSchedules.id, scheduleId),
          eq(runSchedules.projectId, projectId),
        ),
      )
      .for("update");

    if (!current) return false;
    await fenceScheduleChange(tx, current, actor.expectedRevision);
    const rows = await tx
      .delete(runSchedules)
      .where(
        and(
          eq(runSchedules.id, scheduleId),
          eq(runSchedules.projectId, projectId),
        ),
      )
      .returning({ id: runSchedules.id });

    return rows.length > 0;
  });

  if (deleted) {
    log.info(
      {
        scheduleId,
        projectId,
        action: "delete",
        actorUserId: actor.actorUserId,
      },
      "run schedule deleted",
    );
  }

  return deleted;
}

export async function getScheduleForProject(
  projectId: string,
  scheduleId: string,
): Promise<RunSchedule | null> {
  const rows = await db()
    .select()
    .from(runSchedules)
    .where(
      and(
        eq(runSchedules.id, scheduleId),
        eq(runSchedules.projectId, projectId),
      ),
    );

  return rows[0] ?? null;
}
