import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskPriority } from "@/lib/tasks/criticality";

import { eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import { agentProjectLinks, tasks } from "@/lib/db/schema";
import { readFullyReservedHosts } from "@/lib/execution-host/host-capacity";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  checkAttachmentCapacityForRun,
  correlatedAttachmentUsageSql,
} from "@/lib/scheduler/attachment-capacity";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import { countOutstandingC2Claims, evaluateC2Candidate, type C2CandidateRow } from "@/lib/scheduler/c2-eligibility";
import { createPromotionCandidateReaders, freshTaskCandidates, type HostSlot } from "@/lib/scheduler/promotion-candidates";
import { orderAdmissions, type AdmissionCandidate } from "@/lib/tasks/admission-selector";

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
  host?: HostSlot;
}>;

/**
 * Consume capacity in admission order. A waiter blocked by its own attachment
 * or supervisor cannot occupy a global slot or another owner's last slot.
 */
export function evaluateHigherPriorityResumeContention(input: Readonly<{
  poolFree: number;
  myLinkId: string | null;
  myAttachmentFree: number;
  myHost?: HostSlot;
  higherWaiterGroups: readonly HigherPriorityWaiterGroup[];
}>): Readonly<{
  deferred: boolean;
  sameAttachmentWaiting: number;
  effectiveGlobalWaiting: number;
}> {
  const byLink = new Map<string, number>();
  const byHost = new Map<string, number>();
  let effectiveGlobalWaiting = 0;

  for (const { linkId, host, attachmentFreeSlots, waiterCount } of input.higherWaiterGroups) {
    const linkUsed = linkId ? byLink.get(linkId) ?? 0 : 0;
    const hostUsed = host ? byHost.get(host.hostId) ?? 0 : 0;
    const boundedDemand = Math.min(
      waiterCount,
      (attachmentFreeSlots ?? Number.POSITIVE_INFINITY) - linkUsed,
      host ? host.total - host.occupied - hostUsed : Number.POSITIVE_INFINITY,
    );
    if (boundedDemand <= 0) continue;
    if (linkId) byLink.set(linkId, linkUsed + boundedDemand);
    if (host) byHost.set(host.hostId, hostUsed + boundedDemand);
    effectiveGlobalWaiting += boundedDemand;
  }

  const sameAttachmentWaiting = input.myLinkId ? byLink.get(input.myLinkId) ?? 0 : 0;
  const hostContended = input.myHost !== undefined &&
    (byHost.get(input.myHost.hostId) ?? 0) >= input.myHost.total - input.myHost.occupied;
  const sameAttachmentContended =
    input.myLinkId !== null &&
    Number.isFinite(input.myAttachmentFree) &&
    sameAttachmentWaiting >= input.myAttachmentFree;
  const globalPoolContended = effectiveGlobalWaiting >= input.poolFree;

  return {
    deferred: sameAttachmentContended || globalPoolContended || hostContended,
    sameAttachmentWaiting,
    effectiveGlobalWaiting,
  };
}

/**
 * Shared C3 priority, pause, pool, attachment and host contention gate for every
 * released agent claimant (`NeedsInputIdle` permission resume, release-to-idle
 * handoff, and persistent-message wake). Must be called inside a transaction
 * holding `takeSchedulerLock(tx)` after locking the target `runs` row.
 */
export async function checkReleasedAgentResumeGate(
  tx: Db,
  run: Readonly<{
    id: string;
    resumeRequestedAt: Date | null;
    runKind: string;
    companyId: string | null;
    projectId: string | null;
    taskId: string | null;
    agentLinkId?: string | null;
    sourceAgentId?: string | null;
    agentId?: string | null;
    taskLaunchIntentId?: string | null;
  }>,
  placementHostId: string,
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
  // A new wake joins the back of the current C3 FIFO. Retries keep their
  // original position. Preparing and bound owners are already in liveAgentRuns.
  const mine: AdmissionCandidate = {
    cls: "C3",
    priority: taskPriority,
    fifoMs: run.resumeRequestedAt?.getTime() ?? Number.POSITIVE_INFINITY,
    ref: { runId: run.id },
  };
  const outstanding = await countOutstandingC2Claims(tx, "agent");
  const readers = createPromotionCandidateReaders({
    tx,
    pool: "agent",
    fullHosts: await readFullyReservedHosts(tx),
    reservedC2ByPool: { agent: outstanding, flow: await countOutstandingC2Claims(tx, "flow") },
  });
  const myHost = await readers.previewHost(placementHostId);
  if (await readers.yieldLastSlotToPeer(mine, myHost))
    return { allowed: false, reason: "higher_priority_waiting" };
  const queued = await readers.readContinuations("agent", effective.cap);
  const accepted = await readers.acceptedInPool({ pool: "agent", live: liveAgentRuns, cap: effective.cap });
  const contenders = orderAdmissions([
    mine,
    ...queued.filter((candidate) => candidate.ref.runId !== run.id),
    ...readers.acceptedCandidates(accepted.filter((row) => !row.ownsPreparation)),
    ...(outstanding < poolFree ? await freshTaskCandidates(tx, "agent") : []),
  ]);

  const demand: Array<Pick<HigherPriorityWaiterGroup, "linkId" | "host">> = [];
  for (const contender of contenders) {
    if (contender === mine) break;
    if (contender.ref.taskId && (await evaluateC2Candidate(
      tx, contender.ref.candidate as C2CandidateRow, Date.now(),
    )).kind !== "eligible") continue;
    // Reserved standalone C1 owners have already debited the attachment
    // and host. They still need a global slot when they become live.
    const host = await readers.previewCandidateHost(contender);
    if (host === "unavailable") {
      log.debug(
        { cls: contender.cls, reason: "placement_unavailable" },
        "[FIX:agent-resume] excluded unschedulable demand",
      );
      continue;
    }
    const linkId = contender.ref.ownsAttachmentDebit ? null : contender.ref.attachmentId ?? null;
    demand.push({ linkId, host });
    log.debug(
      {
        cls: contender.cls,
        freshTask: Boolean(contender.ref.taskId),
        reservedAttachment: Boolean(contender.ref.ownsAttachmentDebit),
        needsHostSlot: Boolean(host),
      },
      "[FIX:agent-resume] evaluated higher-priority demand",
    );
  }
  if (demand.length === 0) return { allowed: true };

  const linkIds = [...new Set(demand.flatMap(({ linkId }) => linkId ? [linkId] : []))];
  const limits = linkIds.length ? await tx.select({
    id: agentProjectLinks.id,
    free: sql<number | null>`CASE WHEN ${agentProjectLinks.maxConcurrentRuns} IS NOT NULL
      THEN ${agentProjectLinks.maxConcurrentRuns} - (${correlatedAttachmentUsageSql('"agent_project_links"')})::int END`,
  }).from(agentProjectLinks).where(inArray(agentProjectLinks.id, linkIds)) : [];
  const freeByLink = new Map(limits.map(({ id, free }) => [id, free]));
  const higherWaiterGroups = demand.map(({ linkId, host }) => ({
    linkId,
    host,
    waiterCount: 1,
    attachmentFreeSlots: linkId ? freeByLink.get(linkId) ?? null : null,
  }));

  const contention = evaluateHigherPriorityResumeContention({
    poolFree,
    myHost,
    myLinkId: attachmentCap?.linkId ?? null,
    myAttachmentFree,
    higherWaiterGroups,
  });

  if (contention.deferred) {
    log.debug(
      {
        runId: run.id,
        placementHostId,
        myPriority: taskPriority ?? "normal",
        poolFree,
        myAttachmentFree: Number.isFinite(myAttachmentFree)
          ? myAttachmentFree
          : null,
        sameAttachmentWaiting: contention.sameAttachmentWaiting,
        effectiveGlobalWaiting: contention.effectiveGlobalWaiting,
      },
      "released agent resume deferred by admission order",
    );

    return { allowed: false, reason: "higher_priority_waiting" };
  }

  return { allowed: true };
}
