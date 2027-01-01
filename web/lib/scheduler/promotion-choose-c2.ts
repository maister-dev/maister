import "server-only";

import type { ExecutionDbTransaction } from "@/lib/execution-host/db";
import type {
  C2CandidateRow,
  C2ClaimGuard,
} from "@/lib/scheduler/c2-eligibility";
import type { TaskQueueSettings } from "@/lib/tasks/queue-settings";
import type { PromotionDecision } from "./promotion-claim-types";

import { and, eq, isNull, not, sql } from "drizzle-orm";
import pino from "pino";

import { tasks } from "@/lib/db/schema";
import { checkAttachmentCapacityForLinkId } from "@/lib/scheduler/attachment-capacity";
import {
  countLiveAutoFlowRuns,
  evaluateC2Candidate,
  giveUpC2TaskInTransaction,
  unseenOrLiveFlowRunExists,
} from "@/lib/scheduler/c2-eligibility";
import {
  projectShareAllowsC2,
  reserveAllowsC2,
} from "@/lib/tasks/admission-selector";
import {
  resolveEdgeDrain,
  resolveMaxInFlightAuto,
} from "@/lib/tasks/queue-settings";

const log = pino({
  name: "scheduler",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function tryClaimC2Candidate(args: {
  tx: ExecutionDbTransaction;
  pool: "flow" | "agent";
  candidate: C2CandidateRow;
  liveCount: number;
  outstandingClaims: number;
  cap: number;
  reserve: number;
  nowMs: number;
  now: Date;
  settingsFor: (
    projectId: string,
  ) => Promise<{ taskQueueSettings: TaskQueueSettings | null }>;
}): Promise<PromotionDecision | null> {
  const {
    tx,
    pool,
    candidate,
    liveCount,
    outstandingClaims,
    cap,
    reserve,
    nowMs,
    now,
    settingsFor,
  } = args;
  const settings = await settingsFor(candidate.projectId);

  if (!resolveEdgeDrain(settings)) {
    log.debug(
      { taskId: candidate.taskId, pool, reason: "edge_drain_off" },
      "promoteNextPending → C2 candidate skipped",
    );

    return null; // INV-7
  }
  if (pool === "flow") {
    if (!reserveAllowsC2(liveCount + outstandingClaims, cap, reserve)) {
      log.debug(
        {
          taskId: candidate.taskId,
          pool,
          liveCount,
          outstandingClaims,
          cap,
          reserve,
          reason: "flow_reserve",
        },
        "promoteNextPending → C2 candidate skipped",
      );

      return null; // INV-8 (Flow-only manual reserve)
    }
  } else if (liveCount + outstandingClaims >= cap) {
    log.debug(
      {
        taskId: candidate.taskId,
        pool,
        liveCount,
        outstandingClaims,
        cap,
        reason: "pool_cap",
      },
      "promoteNextPending → C2 candidate skipped",
    );

    return null;
  }

  const liveAuto = await countLiveAutoFlowRuns(tx, candidate.projectId);

  if (!projectShareAllowsC2(liveAuto, resolveMaxInFlightAuto(settings))) {
    log.debug(
      {
        taskId: candidate.taskId,
        pool,
        projectId: candidate.projectId,
        liveAuto,
        maxInFlightAuto: resolveMaxInFlightAuto(settings),
        reason: "project_share",
      },
      "promoteNextPending → C2 candidate skipped",
    );

    return null; // INV-9
  }

  if (pool === "agent" && candidate.assignedAgentLinkId) {
    const attachmentCap = await checkAttachmentCapacityForLinkId(tx, {
      projectId: candidate.projectId,
      linkId: candidate.assignedAgentLinkId,
    });

    if (attachmentCap && !attachmentCap.available) {
      log.debug(
        {
          taskId: candidate.taskId,
          pool,
          linkId: candidate.assignedAgentLinkId,
          used: attachmentCap.used,
          limit: attachmentCap.limit,
          reason: "attachment_cap",
        },
        "promoteNextPending → C2 candidate skipped",
      );

      return null;
    }
  }

  const eligibility = await evaluateC2Candidate(tx, candidate, nowMs);

  if (eligibility.kind === "give-up") {
    const held = await giveUpC2TaskInTransaction(tx, candidate, eligibility);

    log.warn(
      {
        taskId: candidate.taskId,
        pool,
        reason: eligibility.reason,
        held,
      },
      "promoteNextPending → C2 give-up evaluated",
    );

    return null;
  }

  if (eligibility.kind === "skip") {
    log.debug(
      { taskId: candidate.taskId, pool, reason: "ineligible_skip" },
      "promoteNextPending → C2 candidate skipped",
    );

    return null;
  }

  const targetMatch =
    candidate.flowId !== null
      ? [eq(tasks.flowId, candidate.flowId), isNull(tasks.assignedAgentLinkId)]
      : [
          isNull(tasks.flowId),
          eq(tasks.assignedAgentLinkId, candidate.assignedAgentLinkId!),
        ];
  const claimed = await tx
    .update(tasks)
    .set({
      queueClaimedAt: now,
      queueClaimGeneration: sql`${tasks.queueClaimGeneration} + 1`,
    })
    .where(
      and(
        eq(tasks.id, candidate.taskId),
        isNull(tasks.queueClaimedAt),
        eq(tasks.queueClaimGeneration, candidate.queueClaimGeneration),
        eq(tasks.attemptNumber, candidate.attemptNumber),
        candidate.currentQualificationId
          ? eq(tasks.currentQualificationId, candidate.currentQualificationId)
          : isNull(tasks.currentQualificationId),
        eq(tasks.targetRevision, candidate.targetRevision),
        ...(candidate.launchArmedAt
          ? [eq(tasks.launchArmedAt, candidate.launchArmedAt)]
          : [isNull(tasks.launchArmedAt)]),
        ...targetMatch,
        not(
          unseenOrLiveFlowRunExists(
            tx,
            candidate.taskId,
            eligibility.latestFlowRunStartedAt,
          ),
        ),
      ),
    )
    .returning({
      id: tasks.id,
      queueClaimGeneration: tasks.queueClaimGeneration,
      queueClaimedAt: tasks.queueClaimedAt,
    });

  if (claimed.length === 0 || !claimed[0].queueClaimedAt) {
    log.info(
      { taskId: candidate.taskId, projectId: candidate.projectId, pool },
      "promoteNextPending → C2 claim refused — the task's runs or target changed since the eligibility read",
    );

    return null;
  }

  const claimGuard: C2ClaimGuard = {
    generation: claimed[0].queueClaimGeneration,
    claimedAt: claimed[0].queueClaimedAt,
    launchArmedAt: candidate.launchArmedAt,
    targetRevision: candidate.targetRevision,
    flowId: candidate.flowId,
    assignedAgentLinkId: candidate.assignedAgentLinkId,
  };

  log.info(
    {
      taskId: candidate.taskId,
      projectId: candidate.projectId,
      pool,
      generation: claimGuard.generation,
    },
    "promoteNextPending → C2 claimed fresh Backlog task",
  );

  return { kind: "c2", candidate, claimGuard };
}
