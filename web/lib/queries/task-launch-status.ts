import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchStatusInput } from "@/lib/tasks/task-next-action";

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import pino from "pino";

import { taskLaunchIntents as intent, taskLaunchRequests as request } from "@/lib/db/schema";
import { getTaskQualificationSummaries } from "@/lib/tasks/qualification-queries";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  intentAttachmentCapacityAvailableSql,
} from "@/lib/scheduler/attachment-capacity";

type ActiveTaskLaunch = {
  auxiliary: boolean;
  state: NonNullable<TaskLaunchStatusInput["activeIntentState"]>;
  basisKind: NonNullable<TaskLaunchStatusInput["activeIntentBasis"]> | null;
  blockerReason: string | null;
};

const log = pino({ name: "task-launch-status", level: process.env.LOG_LEVEL ?? "info" });

/** The SQL prefilter cannot see the manual trigger in a repinned definition. */
export async function automaticAgentRouting(
  db: Db,
  tasks: readonly {
    taskId: string;
    assignedAgentLinkId: string | null;
    automaticArmState: TaskLaunchStatusInput["automaticArmState"];
  }[],
): ReturnType<typeof getTaskQualificationSummaries> {
  const ids = tasks.filter((task) =>
    task.assignedAgentLinkId && task.automaticArmState === "ready",
  ).map((task) => task.taskId);

  return getTaskQualificationSummaries(db, ids);
}

/**
 * Read the ordinary reservation in one snapshot across both sides of source
 * resolution. Every intent has a request, including legacy V1 intents.
 */
export async function activeTaskLaunches(
  db: Db,
  taskIds: string[],
): Promise<Map<string, ActiveTaskLaunch>> {
  if (!taskIds.length) return new Map();

  const rows = await db.select({
    taskId: request.taskId,
    // Mirror launch-role.ts for pre-assignment requests and accepted intents.
    auxiliary: sql<boolean>`coalesce(${request.executionWitness}->>'role' = 'auxiliary',
      ${intent.settingsSnapshot}->>'kind' = 'agent'
      OR ${intent.settingsSnapshot} #>> '{serverExecution,kind}' = 'agent_trigger'
      OR ${request.requestWitness} #>> '{request,agentId}' IS NOT NULL
      OR ${request.requestWitness} #>> '{serverSource,kind}' = 'agent_trigger', false)`,
    state: sql<ActiveTaskLaunch["state"]>`coalesce(${intent.state}, ${request.state})`,
    basisKind: sql<ActiveTaskLaunch["basisKind"]>`CASE
      WHEN ${intent.id} IS NOT NULL THEN ${intent.basis}->>'kind'
      WHEN ${request.principalKind} = 'system' AND ${request.principalId} = 'scheduler' THEN 'automatic'
      ELSE NULL
    END`,
    blockerReason: sql<string | null>`CASE
      WHEN ${request.state} = 'held' THEN ${request.terminalWitness}->>'reason'
      WHEN ${intent.reason} IS NOT NULL THEN ${intent.reason}
      WHEN ${intent.state} = 'queued' AND ${intent.settingsSnapshot}->>'kind' = 'agent'
        AND NOT (${intentAttachmentCapacityAvailableSql()})
        THEN ${ATTACHMENT_CAPACITY_WAIT_REASON}
      ELSE NULL
    END`,
  })
    .from(request)
    .leftJoin(intent, eq(intent.id, request.id))
    .where(and(
      inArray(request.taskId, taskIds),
      eq(request.reservationLane, "ordinary"),
      or(
        inArray(request.state, ["pending_source", "held"]),
        and(
          eq(request.state, "accepted"),
          isNull(intent.dispatchCommittedAt),
          inArray(intent.state, ["queued", "preparing", "run_bound", "held"]),
        ),
      ),
    ));

  log.debug({ tasks: taskIds.length, reservations: rows.length }, "[FIX:V26] read active task reservations");
  return new Map(rows.map(({ taskId, ...launch }) => [taskId, launch]));
}
