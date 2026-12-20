import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "@/lib/tokens/ext-handler";
import type { RunSchedule } from "@/lib/db/schema";

import { and, eq, inArray, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

import { stageManualFire, dispatchStagedFire } from "./dispatch";
import { createSchedule, updateSchedule, deleteSchedule } from "./service";
import { calendarPreview } from "./cron";

import {
  activityPageBounds,
  utcTimestamp,
} from "@/lib/agents/activity-queries";
import { encodeAgentActivityCursor } from "@/lib/agents/activity-cursor";
import { filterDisclosableRunIds } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { runSchedules, tasks } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  checkScheduleTarget,
  lockScheduleAuthority,
  readScheduleBody,
  scheduleError,
  schedulePage,
  schedulePermissions,
  unavailable,
  writeSchedule,
} from "@/lib/scheduled-launches/external-http";
import { listProjectAutomations } from "@/lib/scheduled-launches/queries";
import { handleExt } from "@/lib/tokens/ext-handler";
import { tokenHasScope } from "@/lib/tokens/scopes";

const id = z.string().min(1).max(256);

export const recurringDraft = z.strictObject({
  taskId: id,
  name: z.string().trim().min(1).max(120),
  cron: z.string().trim().min(1).max(512),
  timezone: z.string().trim().min(1).max(512),
  enabled: z.boolean(),
  runnerId: id.nullable().optional(),
  overlapPolicy: z.enum(["skip", "queue_one", "start_anyway"]),
  targetRevision: z.string().regex(/^(0|[1-9][0-9]{0,9})$/),
});
const draft = recurringDraft;
const revision = z.strictObject({
  expectedRevision: z.number().int().positive(),
});
const change = revision.extend({ schedule: draft });
const kinds = {
  create: "externalTaskScheduleCreate",
  update: "externalTaskScheduleUpdate",
  delete: "externalTaskScheduleDelete",
  "run-now": "externalTaskScheduleRunNow",
} as const;

type Action = keyof typeof kinds | "list" | "get" | "attempts" | "preview";

export function recurringPreview(
  selection: z.infer<typeof draft>,
  now = new Date(),
) {
  return {
    digest: contentDigest(selection),
    blockers: [],
    ...calendarPreview(selection.cron, selection.timezone, now),
    impacts: [
      selection.overlapPolicy,
      selection.enabled ? "enabled" : "paused",
    ],
  };
}

async function history(
  db: Db,
  ctx: ExtCtx,
  scheduleId: string,
  { limit, cursor }: { limit: number; cursor?: string },
) {
  const scope = JSON.stringify([
    "task",
    ctx.actor.tokenId,
    ctx.projectId,
    scheduleId,
  ]);
  const { upper, at, id } = await activityPageBounds(db, scope, cursor);
  const { rows } = await db.execute<{
    id: string;
    stamp: string;
    occurrence_stamp: string;
    outcome: string;
    error_reason: string | null;
    run_id: string | null;
  }>(sql`
    SELECT a.id,${utcTimestamp(sql`a.created_at`)} AS stamp,a.occurrence_stamp,a.outcome,a.error_reason,a.run_id
      FROM run_schedule_attempts a WHERE a.project_id=${ctx.projectId} AND a.original_schedule_id=${scheduleId} AND a.created_at<=${upper}::timestamptz
      ${at ? sql`AND (a.created_at,a.id)<(${at}::timestamptz,${id})` : sql``}
      ORDER BY a.created_at DESC,a.id DESC LIMIT ${limit + 1}`);
  const pageRows = rows.slice(0, limit);
  const canReadRuns = tokenHasScope(ctx.actor.scopes, "runs:read");
  const candidateRunIds = canReadRuns
    ? pageRows
        .map((row) => row.run_id)
        .filter((value): value is string => Boolean(value))
    : [];
  const readableRuns =
    candidateRunIds.length > 0
      ? await filterDisclosableRunIds(
          db,
          { kind: "token", tokenId: ctx.actor.tokenId },
          candidateRunIds,
        )
      : new Set<string>();
  const items = [];

  for (const row of pageRows) {
    const runId =
      canReadRuns && row.run_id && readableRuns.has(row.run_id)
        ? row.run_id
        : null;
    const outcome =
      row.outcome === "launched"
        ? "completed"
        : row.outcome.startsWith("skipped_")
          ? "skipped"
          : ["incompatible_disabled", "launch_failed"].includes(row.outcome)
            ? "launch_failed"
            : "queued";

    items.push({
      attemptId: row.id,
      createdAt: row.stamp,
      occurrence: row.occurrence_stamp,
      allowedActions: [],
      outcome,
      reason: row.error_reason ?? row.outcome,
      ...(runId && { runId }),
    });
  }
  const last = rows[limit - 1];

  return {
    items,
    ...(rows.length > limit && {
      nextCursor: encodeAgentActivityCursor(scope, {
        upper,
        at: last.stamp,
        id: last.id,
      }),
    }),
  };
}

function summary(
  row: RunSchedule,
  targetRevision: number,
  rights: Awaited<ReturnType<typeof schedulePermissions>>,
) {
  const {
    id: scheduleId,
    name,
    taskId,
    timezone,
    runnerId,
    enabled,
    overlapPolicy,
    revision,
  } = row;

  return {
    kind: "task",
    scheduleId,
    revision,
    enabled,
    taskId,
    timezone,
    ...(enabled && { nextFireAt: row.nextFireAt.toISOString() }),
    taskSchedule: {
      name,
      taskId,
      timezone,
      runnerId,
      enabled,
      overlapPolicy,
      cron: row.cronExpr,
      targetRevision: String(targetRevision),
    },
    allowedActions: [
      "read",
      ...(rights.manage
        ? ["update", enabled ? "pause" : "resume", "delete"]
        : []),
      ...(rights.trigger ? ["run-now"] : []),
    ],
  };
}

async function readRecurring(
  db: Db,
  ctx: ExtCtx,
  scheduleId: string | undefined,
  action: "list" | "get" | "attempts",
  request: Request,
) {
  const { projectId, actor } = ctx;

  if (action === "attempts" && scheduleId) {
    const page = await history(db, ctx, scheduleId, schedulePage(request));

    if (
      !page.items.length &&
      !(
        await db.execute(sql`SELECT id FROM run_schedules WHERE project_id=${projectId} AND id=${scheduleId}
      UNION ALL SELECT id FROM run_schedule_attempts WHERE project_id=${projectId} AND original_schedule_id=${scheduleId} LIMIT 1`)
      ).rows.length
    )
      unavailable();

    return NextResponse.json(page);
  }
  const rights = await schedulePermissions(ctx);
  const page = scheduleId
    ? { rows: [{ id: scheduleId }], nextCursor: null }
    : await listProjectAutomations({
        projectId,
        recipient: { kind: "token", tokenId: actor.tokenId },
        kind: "recurring_task_schedule",
        ...schedulePage(request),
      });
  const ids = page.rows.map((r) => r.id);
  const rows = await db
    .select({ row: runSchedules, taskRevision: tasks.revision })
    .from(runSchedules)
    .innerJoin(tasks, eq(tasks.id, runSchedules.taskId))
    .where(
      and(
        eq(runSchedules.projectId, projectId),
        eq(tasks.projectId, projectId),
        inArray(runSchedules.id, ids),
      ),
    );
  const records = new Map(
    rows.map(({ row, taskRevision }) => [
      row.id,
      summary(row, taskRevision, rights),
    ]),
  );

  if (scheduleId) {
    const record = records.get(scheduleId);

    if (!record) unavailable();

    return NextResponse.json({
      ...record,
      lastAttempt: (await history(db, ctx, scheduleId, { limit: 1 })).items[0],
    });
  }

  return NextResponse.json({
    items: ids.flatMap((id) => records.get(id) ?? []),
    ...(page.nextCursor && { nextCursor: page.nextCursor }),
  });
}

export async function recurringResponse(
  request: Request,
  { slug, scheduleId }: { slug: string; scheduleId?: string },
  action: Action,
) {
  const db = getDb();
  const read = action === "list" || action === "get" || action === "attempts";
  const scopeLabel = read
    ? "schedules:read"
    : action === "run-now"
      ? "schedules:trigger"
      : "schedules:manage";
  const suffix = ["preview", "delete", "run-now", "attempts"].includes(action)
    ? "/" + action
    : "";
  const path =
    "/api/v1/ext/projects/[slug]/schedules" +
    (scheduleId ? "/[scheduleId]" : "") +
    suffix;
  const endpoint = request.method + " " + path;
  const destination = path
    .replace("[slug]", encodeURIComponent(slug))
    .replace("[scheduleId]", encodeURIComponent(scheduleId ?? ""));

  return handleExt(
    request,
    {
      db,
      slug,
      endpoint,
      method: request.method,
      scopeLabel,
      publicCredentials: ["P", "U"],
      successAuditInWork: !read && action !== "preview",
    },
    async (context) => {
      try {
        if (
          action !== "list" &&
          action !== "attempts" &&
          new URL(request.url).search
        )
          throw new MaisterError("CONFIG", "Unexpected query");
        if (read)
          return await readRecurring(db, context, scheduleId, action, request);
        const { projectId, actor } = context,
          actorUserId = actor.ownerUserId;

        if (!actorUserId) unavailable();
        const body =
          action === "preview" || action === "create"
            ? await readScheduleBody(request, draft)
            : action === "update"
              ? await readScheduleBody(request, change)
              : await readScheduleBody(request, revision);

        if (action === "preview") {
          const selection = draft.parse(body);

          await db.transaction(async (tx) => {
            await lockScheduleAuthority(tx, context, false);
            await checkScheduleTarget(tx, projectId, selection);
          });

          return NextResponse.json(recurringPreview(selection));
        }

        return await writeSchedule(
          {
            request,
            context,
            db,
            kind: kinds[action],
            endpoint,
            destination,
            body,
          },
          async (tx, claim) => {
            if (action === "create") {
              const selection = draft.parse(body);

              await checkScheduleTarget(tx, projectId, selection);
              const row = await createSchedule(
                {
                  ...selection,
                  projectId,
                  actorUserId,
                  cronExpr: selection.cron,
                },
                tx,
              );

              return {
                effect: {
                  nativeKind: "run_schedule",
                  nativeId: row.id,
                  revision: row.revision,
                  status: "stored",
                  httpStatus: 201,
                },
              };
            }
            if (!scheduleId || !("expectedRevision" in body)) unavailable();
            const { expectedRevision } = body;
            const target = { actorUserId, expectedRevision, database: tx };

            if (action === "run-now") {
              const staged = await stageManualFire(tx, {
                scheduleId,
                projectId,
                expectedRevision,
                operationId: claim.operationId,
                now: new Date(),
              });

              if (!staged.attemptId) unavailable();
              const intent = staged.intent;

              return {
                effect: {
                  nativeKind: "run_schedule_attempt",
                  nativeId: staged.attemptId,
                  revision: expectedRevision,
                  status: "queued",
                  httpStatus: 200,
                },
                ...(intent && {
                  dispatch: () => dispatchStagedFire(db, intent),
                }),
              };
            }
            if (action === "delete") {
              if (!(await deleteSchedule(projectId, scheduleId, target)))
                unavailable();

              return {
                effect: {
                  nativeKind: "run_schedule",
                  nativeId: scheduleId,
                  revision: expectedRevision,
                  status: "stored",
                  httpStatus: 200,
                },
              };
            }
            const { schedule } = change.parse(body);
            const [existing] = await tx
              .select()
              .from(runSchedules)
              .where(
                and(
                  eq(runSchedules.projectId, projectId),
                  eq(runSchedules.id, scheduleId),
                ),
              )
              .for("update");

            if (!existing || existing.taskId !== schedule.taskId) unavailable();
            await checkScheduleTarget(tx, projectId, schedule);
            const updated = await updateSchedule(
              projectId,
              scheduleId,
              { ...schedule, cronExpr: schedule.cron },
              target,
            );

            if (!updated) unavailable();

            return {
              effect: {
                nativeKind: "run_schedule",
                nativeId: scheduleId,
                revision: updated.revision,
                status: "stored",
                httpStatus: 200,
              },
            };
          },
        );
      } catch (error) {
        return scheduleError(error);
      }
    },
  );
}
