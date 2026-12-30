import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskPriority } from "@/lib/tasks/criticality";

import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import pino from "pino";

import { agentProjectLinks, runs, tasks } from "@/lib/db/schema";
import { readFullyReservedHosts } from "@/lib/execution-host/host-capacity";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  checkAttachmentCapacityForRun,
  correlatedAttachmentUsageSql,
  runAttachmentCapacityAvailableSql,
} from "@/lib/scheduler/attachment-capacity";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import {
  queuedRunHasAvailableSlots,
  retainedOwnerCanRunSql,
} from "@/lib/scheduler/promotion-candidates";
import { assignedQuestionResumeAllowedSql } from "@/lib/services/hitl/assigned-question-state";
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

export type HigherPriorityWaiterGroup = Readonly<{
  linkId: string | null;
  waiterCount: number;
  /** Remaining free slots on this attachment (`null` = unbounded / unlinked). */
  attachmentFreeSlots: number | null;
}>;

/**
 * F17: evaluate global pool contention and per-attachment contention
 * independently.
 * - A higher-priority waiter on attachment B never consumes attachment A's
 *   per-attachment slots.
 * - Each peer attachment B contributes at most `min(waitersOnB, freeSlotsOnB)`
 *   to global pool demand so a saturated or narrow attachment cannot defer an
 *   unrelated attachment when global slots remain free.
 */
export function evaluateHigherPriorityResumeContention(input: Readonly<{
  poolFree: number;
  myLinkId: string | null;
  myAttachmentFree: number;
  higherWaiterGroups: readonly HigherPriorityWaiterGroup[];
}>): Readonly<{
  deferred: boolean;
  sameAttachmentWaiting: number;
  effectiveGlobalWaiting: number;
}> {
  let sameAttachmentWaiting = 0;
  let effectiveGlobalWaiting = 0;

  for (const group of input.higherWaiterGroups) {
    const waiters = Math.max(0, group.waiterCount);

    if (waiters === 0) continue;
    if (
      input.myLinkId !== null &&
      group.linkId !== null &&
      group.linkId === input.myLinkId
    ) {
      sameAttachmentWaiting += waiters;
    }

    const boundedDemand =
      group.attachmentFreeSlots === null
        ? waiters
        : Math.min(waiters, Math.max(0, group.attachmentFreeSlots));

    effectiveGlobalWaiting += boundedDemand;
  }

  const sameAttachmentContended =
    input.myLinkId !== null &&
    Number.isFinite(input.myAttachmentFree) &&
    sameAttachmentWaiting >= input.myAttachmentFree;
  const globalPoolContended = effectiveGlobalWaiting >= input.poolFree;

  return {
    deferred: sameAttachmentContended || globalPoolContended,
    sameAttachmentWaiting,
    effectiveGlobalWaiting,
  };
}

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
  const myAttachmentFree =
    attachmentCap && attachmentCap.limit !== null
      ? Math.max(0, attachmentCap.limit - attachmentCap.effectiveUsed)
      : Number.POSITIVE_INFINITY;
  const myWeight = weightOf(taskPriority);
  const fullHosts = await readFullyReservedHosts(tx);
  const retainedCanRun = retainedOwnerCanRunSql(tx, fullHosts);

  const higherWaiterRows = await tx
    .select({
      resolvedLinkId: sql<string | null>`${agentProjectLinks.id}`,
      maxConcurrentRuns: agentProjectLinks.maxConcurrentRuns,
      attachmentUsed: sql<number | null>`CASE
        WHEN ${agentProjectLinks.id} IS NOT NULL AND ${agentProjectLinks.maxConcurrentRuns} IS NOT NULL
        THEN (${correlatedAttachmentUsageSql('"agent_project_links"')})::int
        ELSE NULL
      END`,
    })
    .from(runs)
    .leftJoin(tasks, eq(runs.taskId, tasks.id))
    .leftJoin(
      agentProjectLinks,
      sql`${runs.companyId} IS NULL
        AND ${runs.projectId} IS NOT NULL
        AND ${agentProjectLinks.projectId} = ${runs.projectId}
        AND (
          (${runs.agentLinkId} IS NOT NULL AND ${agentProjectLinks.id} = ${runs.agentLinkId})
          OR (${runs.agentLinkId} IS NULL AND ${agentProjectLinks.agentId} = coalesce(${runs.sourceAgentId}, ${runs.agentId}))
        )`,
    )
    .where(
      and(
        eq(runs.runKind, "agent"),
        eq(runs.status, "NeedsInputIdle"),
        isNotNull(runs.resumeRequestedAt),
        ne(runs.id, run.id),
        sql`(${tasks.id} IS NULL OR ${tasks.queuePaused} = false)`,
        sql`(${agentProjectLinks.id} IS NULL OR ${agentProjectLinks.enabled} = true)`,
        sql`${priorityWeightSql(tasks.priority)} > ${myWeight}`,
        queuedRunHasAvailableSlots(),
        runAttachmentCapacityAvailableSql(),
        assignedQuestionResumeAllowedSql(runs.id),
        retainedCanRun,
      ),
    );

  const grouped = new Map<
    string,
    { linkId: string | null; waiterCount: number; attachmentFreeSlots: number | null }
  >();
  let unlinkedCount = 0;

  for (const row of higherWaiterRows) {
    if (!row.resolvedLinkId) {
      unlinkedCount += 1;
      continue;
    }
    const existing = grouped.get(row.resolvedLinkId);

    if (existing) {
      existing.waiterCount += 1;
    } else {
      const freeSlots =
        row.maxConcurrentRuns !== null && row.attachmentUsed !== null
          ? Math.max(0, row.maxConcurrentRuns - Number(row.attachmentUsed))
          : null;

      grouped.set(row.resolvedLinkId, {
        linkId: row.resolvedLinkId,
        waiterCount: 1,
        attachmentFreeSlots: freeSlots,
      });
    }
  }

  const higherWaiterGroups: HigherPriorityWaiterGroup[] = [
    ...grouped.values(),
    ...(unlinkedCount > 0
      ? [
          {
            linkId: null,
            waiterCount: unlinkedCount,
            attachmentFreeSlots: null,
          },
        ]
      : []),
  ];

  const contention = evaluateHigherPriorityResumeContention({
    poolFree,
    myLinkId: attachmentCap?.linkId ?? null,
    myAttachmentFree,
    higherWaiterGroups,
  });

  if (contention.deferred) {
    log.debug(
      {
        runId: run.id,
        myPriority: taskPriority ?? "normal",
        poolFree,
        myAttachmentFree: Number.isFinite(myAttachmentFree)
          ? myAttachmentFree
          : null,
        sameAttachmentWaiting: contention.sameAttachmentWaiting,
        effectiveGlobalWaiting: contention.effectiveGlobalWaiting,
      },
      "released agent resume deferred to higher-priority C3 waiter",
    );

    return { allowed: false, reason: "higher_priority_waiting" };
  }

  return { allowed: true };
}
