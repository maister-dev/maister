import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExtCtx } from "@/lib/tokens/ext-handler";

import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

import {
  checkScheduleTarget,
  lockScheduleAuthority,
  readScheduleBody,
  scheduleError,
  schedulePage,
} from "./external-http";
import { onceDraft, oncePreview } from "./external-once";

import {
  agentRuleDraft,
  agentAttemptOutcome,
  previewAgentRule,
} from "@/lib/agents/external-schedules";
import { filterDisclosableRunIds } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { parseCursorPayload, signCursorPayload } from "@/lib/keyset-cursor";
import { recurringDraft, recurringPreview } from "@/lib/run-schedules/external";
import { scheduleLaunchReason } from "@/lib/tasks/launch-reason";
import { handleExt } from "@/lib/tokens/ext-handler";
import { tokenHasScope } from "@/lib/tokens/scopes";

const draft = z.union([onceDraft, recurringDraft, agentRuleDraft]);
const options = z.strictObject({
  from: z.iso.datetime({ offset: true }).optional(),
});

async function preview(db: Db, ctx: ExtCtx, request: Request) {
  const params = new URL(request.url).searchParams;
  const checked = options.safeParse(Object.fromEntries(params));

  if (!checked.success || params.size > 1)
    throw new MaisterError("CONFIG", "Invalid reference instant");
  const from = checked.data.from ? new Date(checked.data.from) : new Date();
  const { schedule: selection } = await readScheduleBody(
    request,
    z.strictObject({ schedule: draft }),
  );

  return db.transaction(async (tx) => {
    if ("agentId" in selection)
      return previewAgentRule(tx, ctx, selection, from);
    await lockScheduleAuthority(tx, ctx, false);
    await checkScheduleTarget(tx, ctx.projectId, selection);

    return "at" in selection
      ? oncePreview(selection, from)
      : recurringPreview(selection, from);
  });
}

type Source = "once" | "task" | "agent_cron" | "agent_event" | "agent_mention";
type ScheduleRow = {
  id: string;
  owner: string;
  kind: Source;
  revision: number;
  enabled: boolean;
  task_id: string | null;
  agent_id: string | null;
  timezone: string | null;
  next_at: string | null;
  attempt_id: string | null;
  created: string | null;
  outcome: string | null;
  reason: string | null;
  run_id: string | null;
  occurrence: string | null;
};

function outcome(row: ScheduleRow) {
  if (row.kind.startsWith("agent_")) return agentAttemptOutcome(row.outcome);
  if (row.outcome === "RunLinked" || row.outcome === "launched")
    return "completed";
  if (row.outcome?.startsWith("skipped_")) return "skipped";
  if (
    ["Failed", "Cleaned", "incompatible_disabled", "launch_failed"].includes(
      row.outcome ?? "",
    )
  )
    return "launch_failed";

  return "queued";
}

async function projectPage(db: Db, ctx: ExtCtx, request: Request) {
  const { projectId, actor } = ctx;
  const { cursor, limit } = schedulePage(request);
  const namespace = "maister.external-automations";
  const binding = { projectId, tokenId: actor.tokenId };
  const boundary = z.strictObject({
    projectId: z.literal(projectId),
    tokenId: z.literal(actor.tokenId),
    owner: z.string(),
    id: z.string(),
  });
  const start = cursor
    ? boundary.safeParse(parseCursorPayload(namespace, cursor))
    : null;

  if (start && !start.success)
    throw new MaisterError("CONFIG", "Invalid schedule cursor");
  // Page the three stores before looking up attempts. Mention grants are
  // discoverable here even though they have no calendar entry in the Web tab.
  const { rows } = await db.execute<ScheduleRow>(sql`
    WITH page AS MATERIALIZED (
      SELECT * FROM (
        SELECT 'once' AS owner,l.id,'once' AS kind,l.revision,l.state IN ('Scheduled','RetryWaiting') AS enabled,
          l.task_id,NULL::text AS agent_id,l.timezone,l.next_attempt_at AS next_at,NULL::int AS fence
          FROM scheduled_task_launches l WHERE l.project_id=${projectId}
        UNION ALL
        SELECT 'task',r.id,'task',r.revision,r.enabled,r.task_id,NULL,r.timezone,r.next_fire_at,NULL
          FROM run_schedules r WHERE r.project_id=${projectId}
        UNION ALL
        SELECT 'agent',s.id,'agent_'||s.trigger_type,b.schedules_revision,s.enabled AND b.enabled,
          NULL,s.agent_id,s.timezone,s.next_fire_at,s.last_attempt_fence
          FROM agent_schedules s JOIN agent_project_links b ON b.project_id=s.project_id AND b.agent_id=s.agent_id
          WHERE s.project_id=${projectId}
      ) schedules
      ${start ? sql`WHERE (owner,id)>(${start.data.owner},${start.data.id})` : sql``}
      ORDER BY owner,id LIMIT ${limit + 1}
    )
    SELECT p.*,a.id AS attempt_id,a.created_at AS created,a.run_id,a.outcome,a.reason,a.occurrence
    FROM page p LEFT JOIN LATERAL (
      (SELECT c.id,c.created_at,CASE WHEN c.state='RunLinked' THEN c.run_id END AS run_id,c.state AS outcome,
        (SELECT e.error_code FROM scheduled_task_launch_events e WHERE e.scheduled_launch_id=p.id AND e.claim_fence=c.claim_fence
          AND c.state='Failed' AND e.created_at BETWEEN c.created_at AND c.updated_at AND e.kind IN ('failed','retry_scheduled')
          ORDER BY e.created_at DESC,e.id DESC LIMIT 1) AS reason,NULL::text AS occurrence
       FROM scheduled_task_launch_attempts c WHERE p.owner='once' AND c.scheduled_launch_id=p.id ORDER BY c.created_at DESC,c.id DESC LIMIT 1)
      UNION ALL
      (SELECT t.id,t.created_at,t.run_id,t.outcome,t.error_reason,t.occurrence_stamp FROM run_schedule_attempts t
        WHERE p.owner='task' AND t.original_schedule_id=p.id AND t.project_id=${projectId} ORDER BY t.created_at DESC,t.id DESC LIMIT 1)
      UNION ALL
      SELECT g.id,g.claimed_at,g.run_id,g.outcome,g.reason_code,NULL FROM agent_trigger_attempts g
        WHERE p.owner='agent' AND g.schedule_id=p.id AND g.fence=p.fence AND g.project_id=${projectId} AND g.source_agent_id=p.agent_id
    ) a ON true ORDER BY p.owner,p.id`);
  const pageRows = rows.slice(0, limit);
  const canReadRuns = tokenHasScope(actor.scopes, "runs:read");
  const candidateRunIds = canReadRuns
    ? pageRows
        .map((row) => row.run_id)
        .filter((value): value is string => Boolean(value))
    : [];
  const readableRuns =
    candidateRunIds.length > 0
      ? await filterDisclosableRunIds(
          db,
          { kind: "token", tokenId: actor.tokenId },
          candidateRunIds,
        )
      : new Set<string>();
  const items = [];

  for (const row of pageRows) {
    const runId =
      canReadRuns && row.run_id && readableRuns.has(row.run_id)
        ? row.run_id
        : null;
    const reason =
      row.reason &&
      (/^[A-Z0-9_]{1,128}$/.test(row.reason) ||
        scheduleLaunchReason(row.reason) ||
        (row.owner === "agent" && /^[a-z0-9_]{1,128}$/.test(row.reason)))
        ? row.reason
        : undefined;

    items.push({
      scheduleId: row.id,
      kind: row.kind,
      enabled: row.enabled,
      revision: row.revision,
      allowedActions: ["read"],
      ...(row.agent_id && { agentId: row.agent_id }),
      ...(row.task_id && { taskId: row.task_id }),
      ...(row.timezone && { timezone: row.timezone }),
      ...(row.enabled &&
        row.next_at && { nextFireAt: new Date(row.next_at).toISOString() }),
      ...(row.attempt_id &&
        row.created && {
          lastAttempt: {
            attemptId: row.attempt_id,
            createdAt: new Date(row.created).toISOString(),
            outcome: outcome(row),
            reason,
            allowedActions: [],
            ...(runId && { runId }),
            ...(row.occurrence && { occurrence: row.occurrence }),
          },
        }),
    });
  }
  const last = rows[limit - 1];

  return {
    items,
    ...(rows.length > limit && {
      nextCursor: signCursorPayload(namespace, {
        ...binding,
        owner: last.owner,
        id: last.id,
      }),
    }),
  };
}

export async function automationResponse(
  request: Request,
  { slug }: { slug: string },
  action: "list" | "preview",
) {
  const db = getDb();
  const read = action === "list";
  const endpoint =
    request.method +
    " /api/v1/ext/projects/[slug]/automations" +
    (read ? "" : "/preview");

  return handleExt(
    request,
    {
      db,
      method: request.method,
      endpoint,
      slug,
      scopeLabel: read ? "schedules:read" : "schedules:manage",
      publicCredentials: ["P", "U"],
    },
    async (ctx) => {
      try {
        return NextResponse.json(
          read
            ? await projectPage(db, ctx, request)
            : await preview(db, ctx, request),
        );
      } catch (error) {
        return scheduleError(error);
      }
    },
  );
}
