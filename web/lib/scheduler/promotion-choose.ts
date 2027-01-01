import "server-only";

import type {
  Db as HostDb,
  ExecutionDbTransaction,
} from "@/lib/execution-host/db";
import type {
  C2CandidateRow,
  C2ClaimGuard,
} from "@/lib/scheduler/c2-eligibility";
import type { AdmissionCandidate } from "@/lib/tasks/admission-selector";
import type { TaskQueueSettings } from "@/lib/tasks/queue-settings";
import type {
  C3ClaimOutcome,
  ClaimC1RunFn,
  ConversationPreflight,
  ConversationPreflightState,
  PromotionDecision,
  RevokedAgentResume,
} from "./promotion-claim-types";

import { and, eq, isNull, not, sql } from "drizzle-orm";
import pino from "pino";

import { projects, runs, taskLaunchIntents, tasks } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { getLatestAssignment } from "@/lib/execution-host/assignments";
import {
  probeHostCapacityWaitReason,
  readFullyReservedHosts,
} from "@/lib/execution-host/host-capacity";
import { releasePausedLaunchSlots } from "@/lib/execution-host/project-placement";
import { upgradeMaintenanceEngaged } from "@/lib/maintenance/upgrade-fence";
import {
  checkAttachmentCapacityForLinkId,
  checkAttachmentCapacityForRun,
} from "@/lib/scheduler/attachment-capacity";
import {
  countLiveAutoFlowRuns,
  countOutstandingC2Claims,
  evaluateC2Candidate,
  giveUpC2TaskInTransaction,
  unseenOrLiveFlowRunExists,
} from "@/lib/scheduler/c2-eligibility";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { clearSuppressedAssignedQuestionWakes } from "@/lib/services/hitl/assigned-question-state";
import { assignmentBudgetAllowsDispatchSql } from "@/lib/specialist-assignments/delegated-budget";
import {
  orderAdmissions,
  projectShareAllowsC2,
  reserveAllowsC2,
} from "@/lib/tasks/admission-selector";
import { isTaskLaunchAdmissionWait } from "@/lib/tasks/launch-contention";
import { claimTaskLaunchIntent } from "@/lib/tasks/launch-dispatch-claim";
import {
  deferQueuedTaskLaunchIntent,
  holdQueuedTaskLaunchIntent,
} from "@/lib/tasks/launch-dispatch-disposition";
import {
  resolveAutoReserve,
  resolveEdgeDrain,
  resolveMaxInFlightAuto,
} from "@/lib/tasks/queue-settings";

import {
  createPromotionCandidateReaders,
  freshTaskCandidates,
  orchestratorActiveChildrenAtCap,
  sharedWriterSiblingActive,
} from "./promotion-candidates";
import { claimC3RunInTx } from "./promotion-claim-c3";

const log = pino({
  name: "scheduler",
  level: process.env.LOG_LEVEL ?? "info",
});

type CandidateReaders = ReturnType<typeof createPromotionCandidateReaders>;

async function tryClaimTaskIntentCandidate(
  tx: ExecutionDbTransaction,
  cand: AdmissionCandidate,
  intentId: string,
  readers: Pick<CandidateReaders, "previewIntent" | "yieldLastSlotToPeer">,
): Promise<PromotionDecision | null> {
  const [intent] = await tx
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, intentId));
  const owner = intent?.runId
    ? await getLatestAssignment(tx, intent.runId)
    : null;
  const executionHostId =
    owner?.executionHostId ?? intent?.effectiveExecutionHostId;

  if (executionHostId) {
    const reason = await probeHostCapacityWaitReason(
      tx,
      executionHostId,
      owner?.state === "active" ? owner.id : undefined,
    );

    if (reason) {
      log.debug(
        { intentId, executionHostId, reason },
        "promoteNextPending → intent skipped by non-locking host capacity probe",
      );

      return null;
    }
  }

  if (intent?.state === "run_bound") {
    return { kind: "task_bound", intentId: intent.id };
  }
  if (
    intent?.state === "queued" &&
    (await readers.yieldLastSlotToPeer(cand, await readers.previewIntent(intent)))
  ) {
    return null;
  }
  try {
    const claim = await claimTaskLaunchIntent(tx, intentId);

    if (claim) return { kind: "task_intent", claim };
  } catch (error) {
    if (!isMaisterError(error)) throw error;

    if (isTaskLaunchAdmissionWait(error)) {
      await deferQueuedTaskLaunchIntent(tx, intentId, error);
    } else {
      await holdQueuedTaskLaunchIntent(tx, intentId, error);
    }
  }

  return null;
}

async function tryClaimContinuationCandidate(args: {
  tx: ExecutionDbTransaction;
  pool: "flow" | "agent";
  cand: AdmissionCandidate;
  continuations: readonly AdmissionCandidate[];
  now: Date;
  preflight?: ConversationPreflightState;
  claimC1: ClaimC1RunFn;
  readers: Pick<CandidateReaders, "previewRetention" | "yieldLastSlotToPeer">;
  revokedAgentResumes: RevokedAgentResume[];
  refusedPrivateRunIds: Set<string>;
}): Promise<PromotionDecision | ConversationPreflight | null> {
  const {
    tx,
    pool,
    cand,
    continuations,
    now,
    preflight,
    claimC1,
    readers,
    revokedAgentResumes,
    refusedPrivateRunIds,
  } = args;
  const ref = cand.ref;
  const runId = ref.runId as string;

  // Every skip below consumes this probe, including SKIP LOCKED and
  // savepoint refusals. A successful claim removes its own entry.
  if (ref.privateTurn && preflight?.claims.has(runId)) {
    refusedPrivateRunIds.add(runId);
  }
  if (
    await readers.yieldLastSlotToPeer(
      cand,
      await readers.previewRetention(cand),
    )
  ) {
    return null;
  }
  const runKind = ref.runKind as string;

  if (ref.privateTurn && !preflight?.claims.has(runId)) {
    if (!preflight || preflight.allowPreflight) {
      // Release the scheduler lock for supervisor diagnostics. Bound the
      // probes to the current C1 window and reselect under a fresh lock.
      const runIds = continuations.flatMap(({ cls, ref: itemRef }) =>
        cls === "C1" &&
        itemRef.privateTurn &&
        itemRef.runId &&
        !preflight?.claims.has(itemRef.runId) &&
        !preflight?.excluded.has(itemRef.runId)
          ? [itemRef.runId]
          : [],
      );

      if (runIds.length > 0) {
        return { kind: "preflight_conversation", runIds };
      }
    }

    return null;
  }

  // NO KEY UPDATE serializes against other writers on `runs` (e.g.
  // prompt-owner apply, concurrent promotion, idle-resume CAS) without
  // colliding with FOR KEY SHARE locks acquired by concurrent child-row
  // inserts/updates (such as execution_event_consumers during event
  // projection), which would otherwise make SKIP LOCKED silently drop
  // an eligible candidate.
  const [claimedRun] = await tx
    .select({
      id: runs.id,
      runKind: runs.runKind,
      companyId: runs.companyId,
      projectId: runs.projectId,
      agentLinkId: runs.agentLinkId,
      agentConversationId: runs.agentConversationId,
      sourceAgentId: runs.sourceAgentId,
      agentId: runs.agentId,
      taskLaunchIntentId: runs.taskLaunchIntentId,
    })
    .from(runs)
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.status, cand.cls === "C1" ? "Pending" : "NeedsInputIdle"),
        assignmentBudgetAllowsDispatchSql(sql`runs.id`),
      ),
    )
    .for("no key update", { skipLocked: true });

  if (!claimedRun) {
    log.debug(
      { runId: ref.privateTurn ? undefined : runId, cls: cand.cls },
      "promoteNextPending → candidate locked or state changed, skipping",
    );

    return null;
  }
  const privateTurn = claimedRun.agentConversationId != null;
  const conversation = privateTurn ? preflight?.claims.get(runId) : undefined;

  if (
    privateTurn &&
    (!conversation || pool !== "agent" || cand.cls !== "C1" || ref.waitId)
  ) {
    return null;
  }
  if (claimedRun.runKind === "agent") {
    const attachmentCap = await checkAttachmentCapacityForRun(tx, claimedRun);

    if (privateTurn && !attachmentCap) {
      log.warn(
        { cls: cand.cls, reason: "attachment_changed" },
        "Private turn lost attachment before claim",
      );

      return null;
    }
    if (attachmentCap && !attachmentCap.available) {
      log.debug(
        {
          runId: privateTurn ? undefined : runId,
          cls: cand.cls,
          linkId: attachmentCap.linkId,
          used: attachmentCap.used,
          limit: attachmentCap.limit,
        },
        "promoteNextPending → attachment at cap on recheck, skipping candidate",
      );

      return null;
    }
  }
  const placed = await getLatestAssignment(tx, runId);

  if (placed) {
    const hostWait = await probeHostCapacityWaitReason(
      tx,
      placed.executionHostId,
      placed.state === "active" ? placed.id : undefined,
    );

    if (hostWait) {
      log.debug(
        {
          runId: privateTurn ? undefined : runId,
          cls: cand.cls,
          hostId: placed.executionHostId,
          reason: hostWait,
        },
        "promoteNextPending → host capacity wait on probe, skipping candidate",
      );

      return null;
    }
  }

  if (
    ref.workspaceMode === "shared" &&
    ref.rootRunId &&
    (await sharedWriterSiblingActive(tx, ref.rootRunId as string, runId))
  ) {
    log.debug(
      { runId, rootRunId: ref.rootRunId, cls: cand.cls },
      "promoteNextPending → shared-tree writer busy, skipping candidate",
    );

    return null;
  }

  if (ref.parentRunId) {
    const active = await orchestratorActiveChildrenAtCap(
      tx,
      ref.parentRunId as string,
      runId,
    );

    if (active?.atCap) {
      log.debug(
        {
          childRunId: runId,
          parentRunId: ref.parentRunId,
          active: active.active,
          cap: active.cap,
          cls: cand.cls,
        },
        "[delegation.active-cap] skipping candidate — parent at its active-children cap",
      );

      return null;
    }
  }

  const isAgent = runKind === "agent";

  if (cand.cls === "C1") {
    let c1Result: PromotionDecision | null = null;

    try {
      c1Result = await tx.transaction((sp) =>
        claimC1({
          tx: sp,
          runId,
          runKind,
          conversation,
          isAgent,
          now,
          waitId: typeof ref.waitId === "string" ? ref.waitId : null,
          projectId: typeof ref.projectId === "string" ? ref.projectId : null,
          resumeStartedAt:
            ref.resumeStartedAt instanceof Date ? ref.resumeStartedAt : null,
        }),
      );
    } catch (error) {
      if (
        privateTurn &&
        isMaisterError(error) &&
        [
          "CONFLICT",
          "PRECONDITION",
          "EXECUTOR_UNAVAILABLE",
          "UNAUTHORIZED",
          "ACCOUNT_INACTIVE",
          "PASSWORD_CHANGE_REQUIRED",
        ].includes(error.code)
      ) {
        log.warn(
          { code: error.code, cls: cand.cls },
          "Private claim refused, moving to next peer",
        );

        return null;
      }
      if (isMaisterError(error) && error.code === "EXECUTOR_UNAVAILABLE") {
        log.debug(
          {
            runId,
            cls: cand.cls,
            reason: error.details?.reason ?? "host_capacity",
          },
          "promoteNextPending → C1 claim rolled back savepoint on host refusal; advancing to next peer",
        );

        return null;
      }
      throw error;
    }

    if (c1Result) {
      if (privateTurn) refusedPrivateRunIds.delete(runId);

      return c1Result;
    }

    return null;
  }

  let c3Outcome: C3ClaimOutcome = null;

  try {
    c3Outcome = await tx.transaction((sp) =>
      claimC3RunInTx({
        tx: sp,
        runId,
        runKind,
        isAgent,
      }),
    );
  } catch (error) {
    if (isMaisterError(error) && error.code === "EXECUTOR_UNAVAILABLE") {
      log.debug(
        {
          runId,
          cls: cand.cls,
          reason: error.details?.reason ?? "host_capacity",
        },
        "promoteNextPending → C3 claim rolled back savepoint on host refusal; advancing to next peer",
      );

      return null;
    }
    throw error;
  }

  if (c3Outcome?.kind === "permanent_revocation") {
    await tx
      .update(runs)
      .set({ resumeRequestedAt: null })
      .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
    revokedAgentResumes.push(c3Outcome.revoked);

    return null;
  }

  return c3Outcome;
}

async function tryClaimC2Candidate(args: {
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

export async function choosePromotion(
  db: HostDb,
  pool: "flow" | "agent",
  claimC1: ClaimC1RunFn,
  preflight?: ConversationPreflightState,
) {
  const revokedAgentResumes: RevokedAgentResume[] = [];
  const refusedPrivateRunIds = new Set<string>();

  const choose = async (
    tx: ExecutionDbTransaction,
  ): Promise<PromotionDecision | ConversationPreflight | null> => {
    if (upgradeMaintenanceEngaged()) return null;

    const { cap, fence } = await effectivePoolCap(tx, pool);

    if (pool === "agent") {
      await clearSuppressedAssignedQuestionWakes(tx);
    }

    if (fence) {
      log.info(
        { pool, reason: fence },
        "promoteNextPending → host pressured, leaving work queued",
      );

      return null;
    }

    const liveCount = await countLiveRuns(tx, pool);

    if (liveCount >= cap) {
      log.debug(
        { pool, liveCount, cap },
        "promoteNextPending → cap reached, leaving work queued",
      );
    }

    const fullHosts = await readFullyReservedHosts(tx);
    const reservedC2ByPool = {
      flow: await countOutstandingC2Claims(tx, "flow"),
      agent: await countOutstandingC2Claims(tx, "agent"),
    };
    const readers = createPromotionCandidateReaders({
      tx,
      pool,
      fullHosts,
      reservedC2ByPool,
    });

    const continuations = await readers.readContinuations(
      pool,
      cap,
      !preflight
        ? undefined
        : preflight.allowPreflight
          ? { kind: "exclude_ids", runIds: [...preflight.excluded] }
          : preflight.claims.size
            ? { kind: "only_ids", runIds: [...preflight.claims.keys()] }
            : { kind: "exclude_all" },
    );
    const acceptedRows = await readers.acceptedInPool({
      pool,
      live: liveCount,
      cap,
    });
    const c2rows = await freshTaskCandidates(tx, pool);

    if (
      continuations.length === 0 &&
      c2rows.length === 0 &&
      acceptedRows.length === 0
    ) {
      return null;
    }

    const candidates: AdmissionCandidate[] = [
      ...readers.acceptedCandidates(acceptedRows),
      ...continuations,
      ...c2rows,
    ];

    const ordered = orderAdmissions(candidates);
    const reserve = resolveAutoReserve();
    const outstandingClaims = reservedC2ByPool[pool];
    const settingsByProject = new Map<string, TaskQueueSettings | null>();

    async function settingsFor(
      projectId: string,
    ): Promise<{ taskQueueSettings: TaskQueueSettings | null }> {
      if (!settingsByProject.has(projectId)) {
        const rows = await tx
          .select({ taskQueueSettings: projects.taskQueueSettings })
          .from(projects)
          .where(eq(projects.id, projectId));

        settingsByProject.set(
          projectId,
          (rows[0]?.taskQueueSettings as TaskQueueSettings | null) ?? null,
        );
      }

      return { taskQueueSettings: settingsByProject.get(projectId) ?? null };
    }

    const nowMs = Date.now();
    const now = new Date();

    for (const cand of ordered) {
      const ref = cand.ref;

      if (typeof ref.intentId === "string") {
        const intentDecision = await tryClaimTaskIntentCandidate(
          tx,
          cand,
          ref.intentId,
          readers,
        );

        if (intentDecision) return intentDecision;
        continue;
      }
      if (liveCount >= cap) continue;

      if (cand.cls === "C1" || cand.cls === "C3") {
        const continuationDecision = await tryClaimContinuationCandidate({
          tx,
          pool,
          cand,
          continuations,
          now,
          preflight,
          claimC1,
          readers,
          revokedAgentResumes,
          refusedPrivateRunIds,
        });

        if (continuationDecision) return continuationDecision;
        continue;
      }

      const c2Decision = await tryClaimC2Candidate({
        tx,
        pool,
        candidate: ref.candidate as C2CandidateRow,
        liveCount,
        outstandingClaims,
        cap,
        reserve,
        nowMs,
        now,
        settingsFor,
      });

      if (c2Decision) return c2Decision;
    }

    return null;
  };

  // A paused debit belongs to another request. Commit its reconciliation
  // before taking the winning task's advisory lock to avoid a lock inversion.
  const first = await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    const released = await releasePausedLaunchSlots(tx, pool);

    if (released > 0) {
      log.info(
        { pool, released },
        "released inactive automatic launch reservations",
      );

      return "released";
    }

    return choose(tx);
  });
  const decision =
    first === "released"
      ? await db.transaction(async (tx) => {
          await takeSchedulerLock(tx);

          return choose(tx);
        })
      : first;

  return {
    decision,
    revokedAgentResumes,
    refusedPrivateRunIds: [...refusedPrivateRunIds],
  };
}
