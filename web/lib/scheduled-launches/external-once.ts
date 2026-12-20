import "server-only";

import type { ScheduledLaunchRequest } from "./types";
import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "@/lib/tokens/ext-handler";

import { Temporal } from "@js-temporal/polyfill";
import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

import { parseIfMatch, revisionHeaders } from "./http";
import {
  checkScheduleTarget,
  lockScheduleAuthority,
  readScheduleBody,
  scheduleError,
  schedulePage,
  schedulePermissions,
  unavailable,
  writeSchedule,
} from "./external-http";
import {
  getScheduledLaunchDto,
  listProjectAutomations,
  listScheduledLaunchEvents,
} from "./queries";
import { describeScheduledLaunchTime } from "./time";
import {
  createScheduledLaunch,
  cancelScheduledLaunch,
  rearmScheduledLaunch,
  claimScheduledLaunch,
  dispatchClaimedScheduledLaunch,
} from "./service";

import {
  activityPageBounds,
  utcTimestamp,
} from "@/lib/agents/activity-queries";
import { encodeAgentActivityCursor } from "@/lib/agents/activity-cursor";
import { filterDisclosableRunIds } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { requiresLaunchUnattended } from "@/lib/runs/execution-policy";
import { scheduleLaunchReason } from "@/lib/tasks/launch-reason";
import { handleExt } from "@/lib/tokens/ext-handler";
import { tokenHasScope } from "@/lib/tokens/scopes";

export const onceDraft = z.strictObject({
  taskId: z.string().min(1).max(256),
  at: z.iso.datetime({ offset: true }),
  timezone: z.string().min(1).max(512),
  targetRevision: z.string().regex(/^(0|[1-9][0-9]{0,9})$/),
});
const once = onceDraft;
const edits = z.strictObject({ schedule: once });
const kinds = {
  create: "externalScheduledLaunchCreate",
  reschedule: "externalScheduledLaunchReschedule",
  rearm: "externalScheduledLaunchRearm",
  cancel: "externalScheduledLaunchCancel",
  "run-now": "externalScheduledLaunchRunNow",
} as const;

type Action = keyof typeof kinds | "preview" | "get" | "list" | "attempts";
type Target = { slug: string; scheduleId?: string };

export function onceTime(input: Pick<z.infer<typeof once>, "at" | "timezone">) {
  try {
    const instant = Temporal.Instant.from(input.at);

    if (instant.epochNanoseconds % 1000000n !== 0n)
      throw new RangeError("Millisecond precision required");
    const scheduledLocalTime = instant
      .toZonedDateTimeISO(input.timezone)
      .toPlainDateTime()
      .toString();
    const time = { scheduledLocalTime, timezone: input.timezone };
    const description = describeScheduledLaunchTime({
      ...time,
      disambiguation: "earlier",
    });
    const disambiguation: "earlier" | "later" | undefined =
      description.isAmbiguous
        ? description.earlierAt ===
          new Date(instant.epochMilliseconds).toISOString()
          ? "earlier"
          : "later"
        : undefined;

    return { ...time, disambiguation };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new MaisterError("CONFIG", "Invalid schedule time or timezone");
  }
}

export function oncePreview(
  selection: z.infer<typeof once>,
  from = new Date(),
) {
  const time = onceTime(selection);
  const { resolvedAt } = describeScheduledLaunchTime(time);

  return {
    digest: contentDigest(selection),
    blockers: Date.parse(resolvedAt) <= from.getTime() ? ["past"] : [],
    nextFireAt: resolvedAt,
    occurrences: [resolvedAt],
    dstPolicy: time.disambiguation ?? "exact",
    timezone: selection.timezone,
    impacts: ["one_time_task_launch"],
  };
}

function summary(
  row: {
    id: string;
    revision: number;
    state: string;
    timezone: string;
    nextAttemptAt: string | null;
    taskId?: string | null;
  },
  rights: Awaited<ReturnType<typeof schedulePermissions>>,
) {
  const enabled = row.state === "Scheduled" || row.state === "RetryWaiting";

  return {
    kind: "once",
    scheduleId: row.id,
    revision: row.revision,
    etag: '"' + row.revision + '"',
    enabled,
    timezone: row.timezone,
    ...(row.taskId && { taskId: row.taskId }),
    ...(row.nextAttemptAt && { nextFireAt: row.nextAttemptAt }),
    allowedActions: [
      "read",
      ...(enabled && rights.manage ? ["reschedule", "rearm", "cancel"] : []),
      ...(enabled && rights.trigger ? ["run-now"] : []),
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
    "once",
    ctx.actor.tokenId,
    ctx.projectId,
    scheduleId,
  ]);
  const { upper, at, id } = await activityPageBounds(db, scope, cursor);
  const { rows } = await db.execute<{
    id: string;
    stamp: string;
    kind: string | null;
    code: string | null;
    run_id: string | null;
  }>(sql`
    SELECT c.id,${utcTimestamp(sql`c.created_at`)} AS stamp,
      CASE WHEN c.state='RunLinked' THEN 'launched' WHEN c.state IN ('Failed','Cleaned') THEN 'failed' END AS kind,
      o.error_code AS code,r.id AS run_id
    FROM scheduled_task_launch_attempts c JOIN scheduled_task_launches l ON l.id=c.scheduled_launch_id
    LEFT JOIN LATERAL (SELECT e.error_code FROM scheduled_task_launch_events e
      WHERE e.scheduled_launch_id=c.scheduled_launch_id AND e.claim_fence=c.claim_fence
      AND e.created_at BETWEEN c.created_at AND c.updated_at AND e.kind IN ('failed','retry_scheduled')
      ORDER BY e.created_at DESC,e.id DESC LIMIT 1) o ON c.state='Failed'
    LEFT JOIN runs r ON r.id=c.run_id AND r.scheduled_launch_id=l.id AND c.state='RunLinked'
    WHERE l.project_id=${ctx.projectId} AND l.id=${scheduleId} AND c.created_at<=${upper}::timestamptz
    ${at ? sql`AND (c.created_at,c.id)<(${at}::timestamptz,${id})` : sql``}
    ORDER BY c.created_at DESC,c.id DESC LIMIT ${limit + 1}`);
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

    items.push({
      attemptId: row.id,
      createdAt: row.stamp,
      allowedActions: [],
      outcome:
        row.kind === "launched"
          ? "completed"
          : row.kind
            ? "launch_failed"
            : "queued",
      ...(row.code &&
        (scheduleLaunchReason(row.code) ||
          /^[A-Z_0-9]{1,128}$/.test(row.code)) && { reason: row.code }),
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

async function readOnce(
  db: Db,
  ctx: ExtCtx,
  scheduleId: string | undefined,
  action: "list" | "get" | "attempts",
  request: Request,
) {
  const { projectId, actor } = ctx;
  const rights = await schedulePermissions(ctx);

  if (action === "list") {
    const page = await listProjectAutomations({
      projectId,
      recipient: { kind: "token", tokenId: actor.tokenId },
      kind: "one_time_task_launch",
      ...schedulePage(request),
    });

    return NextResponse.json({
      items: page.rows.map((r) => {
        if (r.type !== "one_time_task_launch" || !r.revision) unavailable();

        return summary(
          { ...r, revision: r.revision, nextAttemptAt: r.nextActionAt },
          rights,
        );
      }),
      ...(page.nextCursor && { nextCursor: page.nextCursor }),
    });
  }
  if (!scheduleId) unavailable();
  const target = { projectId, scheduledLaunchId: scheduleId };
  const row = await getScheduledLaunchDto(target);

  if (!row) unavailable();
  if (action === "attempts")
    return NextResponse.json(
      await history(db, ctx, scheduleId, schedulePage(request)),
    );
  const events = await listScheduledLaunchEvents({ ...target, latest: 1 });
  const lastAttempt = events.length
    ? (await history(db, ctx, scheduleId, { limit: 1 })).items[0]
    : undefined;
  const {
    rows: [task],
  } = await db.execute(
    sql`SELECT revision FROM tasks WHERE project_id=${projectId} AND id=${row.task.id}`,
  );

  return NextResponse.json(
    {
      ...summary({ ...row, taskId: row.task.id }, rights),
      lastAttempt,
      ...(task && {
        once: {
          taskId: row.task.id,
          at: row.scheduledForAt,
          timezone: row.timezone,
          targetRevision: String(task.revision),
        },
      }),
    },
    { headers: revisionHeaders(row.revision) },
  );
}

// Next can supply an empty stream for a POST without a body.
async function requireEmptyBody(request: Request): Promise<void> {
  if (!request.body) return;
  const reader = request.body.getReader();

  try {
    for (;;) {
      const chunk = await reader.read();

      if (chunk.done) return;
      if (chunk.value.byteLength) {
        await reader.cancel();
        throw new MaisterError("CONFIG", "Unexpected body");
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function onceResponse(
  request: Request,
  { slug, scheduleId }: Target,
  action: Action,
) {
  const db = getDb();
  const read = action === "list" || action === "get" || action === "attempts";
  const scopeLabel = read
    ? "schedules:read"
    : action === "run-now"
      ? "schedules:trigger"
      : "schedules:manage";
  const suffix = ["preview", "rearm", "cancel", "run-now", "attempts"].includes(
    action,
  )
    ? "/" + action
    : "";
  const path =
    "/api/v1/ext/projects/[slug]/scheduled-launches" +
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
      method: request.method,
      endpoint,
      slug,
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
          return await readOnce(db, context, scheduleId, action, request);
        const projectId = context.projectId,
          actorUserId = context.actor.ownerUserId;

        if (!actorUserId) unavailable();
        const selection =
          action === "create" || action === "preview"
            ? await readScheduleBody(request, once)
            : action === "rearm" || action === "reschedule"
              ? (await readScheduleBody(request, edits)).schedule
              : undefined;

        if (!selection) await requireEmptyBody(request);
        if (action === "preview" && selection) {
          await db.transaction(async (tx) => {
            await lockScheduleAuthority(tx, context, false);
            await checkScheduleTarget(tx, projectId, selection);
          });

          return NextResponse.json(oncePreview(selection));
        }
        if (action === "preview")
          throw new MaisterError("CONFIG", "Missing schedule");
        const expectedRevision = scheduleId
          ? parseIfMatch(request.headers.get("if-match"))
          : undefined;

        return await writeSchedule(
          {
            db,
            request,
            context,
            endpoint,
            destination,
            kind: kinds[action],
            body: { selection, expectedRevision },
          },
          async (tx, claim) => {
            if (action === "create" && selection) {
              await checkScheduleTarget(tx, projectId, selection);
              const created = await createScheduledLaunch({
                db: tx,
                actorUserId,
                projectId,
                idempotencyKey: claim.nativeKey,
                taskId: selection.taskId,
                ...onceTime(selection),
                launchRequest: {},
              });

              return {
                effect: {
                  nativeId: created.intent.id,
                  nativeKind: "scheduled_launch",
                  httpStatus: 201,
                  status: "stored",
                  revision: created.intent.revision,
                },
              };
            }
            if (!scheduleId || expectedRevision === undefined) unavailable();
            const {
              rows: [row],
            } = await tx.execute<{
              task_id: string | null;
              launch_request: ScheduledLaunchRequest;
              occurrence: string | null;
              revision: number;
            }>(
              sql`SELECT task_id,launch_request,revision,
                (SELECT a.id FROM scheduled_task_launch_attempts a WHERE a.scheduled_launch_id=l.id AND a.request_hash=l.request_hash
                  AND l.state IN ('Dispatching','Launched') ORDER BY a.updated_at DESC LIMIT 1) AS occurrence
                FROM scheduled_task_launches l WHERE project_id=${projectId} AND id=${scheduleId} FOR UPDATE`,
            );

            if (!row) unavailable();
            if (row.occurrence)
              throw new MaisterError("CONFLICT", "Occurrence already claimed", {
                details: {
                  reason: "schedule_admitted",
                  occurrence: row.occurrence,
                },
              });
            if (
              row.revision !== expectedRevision ||
              (selection && row.task_id !== selection.taskId)
            )
              throw new MaisterError("CONFLICT", "Schedule changed", {
                details: { reason: "schedule_changed" },
              });
            if (selection) await checkScheduleTarget(tx, projectId, selection);
            const launchRequest = row.launch_request;
            const base = {
              db: tx,
              projectId,
              scheduledLaunchId: scheduleId,
              expectedRevision,
              actorUserId,
            };

            if (
              action !== "cancel" &&
              launchRequest.executionPolicy &&
              requiresLaunchUnattended(launchRequest.executionPolicy)
            )
              await lockScheduleAuthority(tx, context, true);
            if (action === "run-now") {
              const reservation = await claimScheduledLaunch({
                ...base,
                source: "run_now",
              });

              return {
                effect: {
                  nativeId: reservation.reservation.id,
                  nativeKind: "scheduled_launch_attempt",
                  httpStatus: 202,
                  status: "stored",
                  revision: row.revision,
                },
                dispatch: () =>
                  dispatchClaimedScheduledLaunch({
                    db,
                    projectId,
                    ...reservation,
                  }),
              };
            }
            const changed = selection
              ? await rearmScheduledLaunch({
                  ...base,
                  ...onceTime(selection),
                  launchRequest,
                })
              : await cancelScheduledLaunch(base);

            return {
              effect: {
                nativeId: changed.id,
                nativeKind: "scheduled_launch",
                httpStatus: 200,
                status: "stored",
                revision: changed.revision,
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
