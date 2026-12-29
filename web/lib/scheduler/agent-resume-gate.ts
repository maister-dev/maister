import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskPriority } from "@/lib/tasks/criticality";

import { and, count, eq, isNotNull, ne, sql } from "drizzle-orm";
import pino from "pino";

import { runs, tasks } from "@/lib/db/schema";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  checkAttachmentCapacityForRun,
  runAttachmentCapacityAvailableSql,
} from "@/lib/scheduler/attachment-capacity";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import { priorityWeightSql } from "@/lib/tasks/admission-selector";
import { weightOf } from "@/lib/tasks/criticality";

const log = pino({
  name: "agent-resume-gate",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ReleasedAgentResumeGateDecision =
  | Readonly<{ allowed: true }>
  | Readonly<{
      allowed: false;
      reason:
        | "queue_paused"
        | "pool_capacity"
        | "higher_priority_waiting"
        | typeof ATTACHMENT_CAPACITY_WAIT_REASON
        | string;
    }>;

/**
 * Shared C3 priority, pause, pool-cap, and attachment-cap gate for every
 * released agent claimant (`NeedsInputIdle` permission resume, release-to-idle
 * handoff, and persistent-message wake). Must be called inside a transaction
 * holding `takeSchedulerLock(tx)` after locking the target `runs` row.
 */
export async function checkReleasedAgentResumeGate(
  tx: Db,
  run: Readonly<{
    id: string;
    runKind: string;
    companyId: string | null;
    projectId: string | null;
    taskId: string | null;
    agentLinkId?: string | null;
    sourceAgentId?: string | null;
    agentId?: string | null;
    taskLaunchIntentId?: string | null;
  }>,
): Promise<ReleasedAgentResumeGateDecision> {
  let taskPriority: TaskPriority | null = null;

  if (run.taskId) {
    const [taskRow] = await tx
      .select({
        queuePaused: tasks.queuePaused,
        priority: tasks.priority,
      })
      .from(tasks)
      .where(eq(tasks.id, run.taskId));

    if (taskRow?.queuePaused) {
      log.debug(
        { runId: run.id, taskId: run.taskId, reason: "queue_paused" },
        "released agent resume deferred because task is paused",
      );

      return { allowed: false, reason: "queue_paused" };
    }
    taskPriority = (taskRow?.priority as TaskPriority | undefined) ?? null;
  }

  const effective = await effectivePoolCap(tx, "agent");
  const liveAgentRuns = await countLiveRuns(tx, "agent");

  if (effective.fence || liveAgentRuns >= effective.cap) {
    log.debug(
      {
        runId: run.id,
        liveAgentRuns,
        poolCap: effective.cap,
        fence: effective.fence,
      },
      "released agent resume deferred by agent pool capacity",
    );

    return {
      allowed: false,
      reason: effective.fence ?? "pool_capacity",
    };
  }

  const attachmentCap = await checkAttachmentCapacityForRun(tx, run);

  if (attachmentCap && !attachmentCap.available) {
    log.debug(
      {
        runId: run.id,
        linkId: attachmentCap.linkId,
        used: attachmentCap.used,
        limit: attachmentCap.limit,
        ownDebit: attachmentCap.ownDebit,
      },
      "released agent resume deferred by attachment capacity",
    );

    return { allowed: false, reason: ATTACHMENT_CAPACITY_WAIT_REASON };
  }

  const poolFree = effective.cap - liveAgentRuns;
  const attachmentFree =
    attachmentCap && attachmentCap.limit !== null
      ? attachmentCap.limit - attachmentCap.effectiveUsed
      : Number.POSITIVE_INFINITY;
  const remainingSlots = Math.min(poolFree, attachmentFree);
  const myWeight = weightOf(taskPriority);

  const higherWaitingRows = await tx
    .select({ count: count() })
    .from(runs)
    .leftJoin(tasks, eq(runs.taskId, tasks.id))
    .where(
      and(
        eq(runs.runKind, "agent"),
        eq(runs.status, "NeedsInputIdle"),
        isNotNull(runs.resumeRequestedAt),
        ne(runs.id, run.id),
        sql`(${tasks.id} IS NULL OR ${tasks.queuePaused} = false)`,
        sql`${priorityWeightSql(tasks.priority)} > ${myWeight}`,
        runAttachmentCapacityAvailableSql(),
      ),
    );
  const higherWaitingCount = Number(higherWaitingRows[0]?.count ?? 0);

  if (higherWaitingCount >= remainingSlots) {
    log.debug(
      {
        runId: run.id,
        myPriority: taskPriority ?? "normal",
        higherWaitingCount,
        remainingSlots,
      },
      "released agent resume deferred to higher-priority C3 waiter",
    );

    return { allowed: false, reason: "higher_priority_waiting" };
  }

  return { allowed: true };
}
