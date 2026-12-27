import "server-only";

import type { Db as HostDb } from "@/lib/execution-host/db";
import type { ClaimedScratchIdleResume } from "@/lib/scratch-runs/idle-resume";
import type { C2CandidateRow } from "@/lib/scheduler/c2-eligibility";
import type { TaskPriority } from "@/lib/tasks/criticality";
import type { TaskQueueSettings } from "@/lib/tasks/queue-settings";

import { randomUUID } from "node:crypto";

import { and, eq, isNull, not, sql } from "drizzle-orm";
import pino from "pino";

import { WORKSPACE_INTEGRITY } from "../../../runtime/execution-host-profile";
import {
  executionAssignments,
  projects,
  runs,
  scratchRuns,
  taskLaunchIntents,
  tasks,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { getLatestAssignment } from "@/lib/execution-host/assignments";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { loadFlowQuestionCheckpointHost } from "@/lib/execution-host/flow-question-source";
import {
  readFullyReservedHosts,
  readHostCapacityWaitReason,
} from "@/lib/execution-host/host-capacity";
import { findActiveLocalHost, getHostById } from "@/lib/execution-host/hosts";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { CRASH_RECOVER_BUDGET_RESET } from "@/lib/runs/crash-recover";
import {
  claimAgentIdleResumeInTransaction,
  markResumed,
} from "@/lib/runs/state-transitions";
import {
  countLiveAutoFlowRuns,
  countOutstandingC2Claims,
  evaluateC2Candidate,
  giveUpC2TaskInTransaction,
  loadC2CandidateRows,
  unseenOrLiveFlowRunExists,
} from "@/lib/scheduler/c2-eligibility";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { SCRATCH_PRE_CREATE_LEASE_MS } from "@/lib/scratch-runs/launch-commit";
import { assignmentBudgetAllowsDispatchSql } from "@/lib/specialist-assignments/delegated-budget";
import {
  orderAdmissions,
  projectShareAllowsC2,
  reserveAllowsC2,
  type AdmissionCandidate,
} from "@/lib/tasks/admission-selector";
import { isTaskLaunchAdmissionWait } from "@/lib/tasks/launch-contention";
import { claimTaskLaunchIntent } from "@/lib/tasks/launch-dispatch-claim";
import {
  resolveAutoReserve,
  resolveEdgeDrain,
  resolveMaxInFlightAuto,
} from "@/lib/tasks/queue-settings";
import { admitConditionWaitResume } from "@/lib/waits/lifecycle";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

import {
  assertPromotedHostCapacity,
  createPromotionCandidateReaders,
  orchestratorActiveChildrenAtCap,
  resumeHandleForQueuedRun,
  sharedWriterSiblingActive,
} from "./promotion-candidates";

const log = pino({
  name: "scheduler",
  level: process.env.LOG_LEVEL ?? "info",
});

// ADR-121 (T13): cap per-candidate C2 eligibility work done under the lock.
const GATE_C2_SCAN_LIMIT = 50;

export type ClaimedTaskLaunchIntent = NonNullable<
  Awaited<ReturnType<typeof claimTaskLaunchIntent>>
>;

export type RevokedAgentResume = {
  runId: string;
  reason: string;
  hostId: string;
};

export type PromotionDecision =
  | { kind: "task_intent"; claim: ClaimedTaskLaunchIntent }
  | { kind: "task_bound"; intentId: string }
  | { kind: "scratch_create"; id: string; leaseToken: string }
  | {
      kind: "run";
      id: string;
      isResume: boolean;
      isAgent: boolean;
      isScratchResume: false;
    }
  | {
      kind: "run";
      id: string;
      isResume: true;
      isAgent: false;
      isScratchResume: true;
      scratchClaim: ClaimedScratchIdleResume;
    }
  | { kind: "c2"; candidate: C2CandidateRow };

export async function claimNextPromotionInTx(
  db: HostDb,
  pool: "flow" | "agent",
): Promise<{
  decision: PromotionDecision | null;
  revokedAgentResumes: RevokedAgentResume[];
}> {
  const revokedAgentResumes: RevokedAgentResume[] = [];

  const decision = await db.transaction(
    async (tx): Promise<PromotionDecision | null> => {
      await takeSchedulerLock(tx);

      const { cap, fence } = await effectivePoolCap(tx, pool);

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
      const reservedC2 = await countOutstandingC2Claims(tx);
      const {
        readContinuations,
        acceptedInPool,
        acceptedCandidates,
        previewIntent,
        previewRetention,
        yieldLastSlotToPeer,
      } = createPromotionCandidateReaders({
        tx,
        pool,
        fullHosts,
        reservedC2,
      });

      const continuations = await readContinuations(pool, cap);
      const acceptedRows = await acceptedInPool({
        pool,
        live: liveCount,
        cap,
      });
      const c2rows: C2CandidateRow[] =
        pool === "flow"
          ? (await loadC2CandidateRows(tx)).slice(0, GATE_C2_SCAN_LIMIT)
          : [];

      if (
        continuations.length === 0 &&
        c2rows.length === 0 &&
        acceptedRows.length === 0
      ) {
        return null;
      }

      const candidates: AdmissionCandidate[] = [
        ...acceptedCandidates(acceptedRows),
        ...continuations,
        ...c2rows.map((r) => ({
          cls: "C2" as const,
          priority: r.priority as TaskPriority | null,
          fifoMs: r.createdAt?.getTime() ?? 0,
          ref: { taskId: r.taskId, candidate: r },
        })),
      ];

      const ordered = orderAdmissions(candidates);
      const reserve = resolveAutoReserve();
      const outstandingClaims = await countOutstandingC2Claims(tx);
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
          const [intent] = await tx
            .select()
            .from(taskLaunchIntents)
            .where(eq(taskLaunchIntents.id, ref.intentId));
          const owner = intent?.runId
            ? await getLatestAssignment(tx, intent.runId)
            : null;
          const executionHostId =
            owner?.executionHostId ?? intent?.effectiveExecutionHostId;

          if (executionHostId) {
            const reason = await readHostCapacityWaitReason(
              tx,
              executionHostId,
              owner?.state === "active" ? owner.id : undefined,
            );

            if (reason) continue;
          }

          if (intent?.state === "run_bound")
            return {
              kind: "task_bound",
              intentId: intent.id,
            };
          if (
            intent?.state === "queued" &&
            (await yieldLastSlotToPeer(cand, await previewIntent(intent)))
          )
            continue;
          try {
            const claim = await claimTaskLaunchIntent(tx, ref.intentId);

            if (claim) return { kind: "task_intent", claim };
          } catch (error) {
            if (!isMaisterError(error)) throw error;
            const { holdQueuedTaskLaunchIntent, deferQueuedTaskLaunchIntent } =
              await import("@/lib/tasks/launch-dispatch");

            if (isTaskLaunchAdmissionWait(error))
              await deferQueuedTaskLaunchIntent(tx, ref.intentId, error);
            else await holdQueuedTaskLaunchIntent(tx, ref.intentId, error);
          }
          continue;
        }
        if (liveCount >= cap) continue;

        if (cand.cls === "C1" || cand.cls === "C3") {
          if (await yieldLastSlotToPeer(cand, await previewRetention(cand)))
            continue;
          const runId = ref.runId as string;
          const runKind = ref.runKind as string;
          // NO KEY UPDATE serializes against other writers on `runs` (e.g.
          // prompt-owner apply, concurrent promotion, idle-resume CAS) without
          // colliding with FOR KEY SHARE locks acquired by concurrent child-row
          // inserts/updates (such as execution_event_consumers during event
          // projection), which would otherwise make SKIP LOCKED silently drop
          // an eligible candidate.
          const [claimedRun] = await tx
            .select({ id: runs.id })
            .from(runs)
            .where(
              and(
                eq(runs.id, runId),
                eq(
                  runs.status,
                  cand.cls === "C1" ? "Pending" : "NeedsInputIdle",
                ),
                assignmentBudgetAllowsDispatchSql(sql`runs.id`),
              ),
            )
            .for("no key update", { skipLocked: true });

          if (!claimedRun) continue;
          const placed = await getLatestAssignment(tx, runId);

          if (
            placed &&
            (await readHostCapacityWaitReason(
              tx,
              placed.executionHostId,
              placed.state === "active" ? placed.id : undefined,
            ))
          )
            continue;

          if (
            ref.workspaceMode === "shared" &&
            ref.rootRunId &&
            (await sharedWriterSiblingActive(
              tx,
              ref.rootRunId as string,
              runId,
            ))
          ) {
            log.debug(
              { runId, rootRunId: ref.rootRunId, cls: cand.cls },
              "promoteNextPending → shared-tree writer busy, skipping candidate",
            );
            continue;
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
              continue;
            }
          }

          const isAgent = runKind === "agent";

          if (cand.cls === "C1") {
            const c1Result = await claimC1RunInTx({
              tx,
              runId,
              runKind,
              isAgent,
              now,
              waitId: typeof ref.waitId === "string" ? ref.waitId : null,
              projectId:
                typeof ref.projectId === "string" ? ref.projectId : null,
              resumeStartedAt:
                ref.resumeStartedAt instanceof Date
                  ? ref.resumeStartedAt
                  : null,
            });

            if (c1Result) return c1Result;
            continue;
          }

          const c3Result = await claimC3RunInTx({
            tx,
            runId,
            runKind,
            isAgent,
            revokedAgentResumes,
          });

          if (c3Result) return c3Result;
          continue;
        }

        // C2 — fresh Backlog task.
        const candidate = ref.candidate as C2CandidateRow;
        const settings = await settingsFor(candidate.projectId);

        if (!resolveEdgeDrain(settings)) continue; // INV-7
        if (!reserveAllowsC2(liveCount + outstandingClaims, cap, reserve)) {
          continue; // INV-8
        }

        const liveAuto = await countLiveAutoFlowRuns(tx, candidate.projectId);

        if (!projectShareAllowsC2(liveAuto, resolveMaxInFlightAuto(settings))) {
          continue; // INV-9
        }

        const eligibility = await evaluateC2Candidate(tx, candidate, nowMs);

        if (eligibility.kind === "give-up") {
          const held = await giveUpC2TaskInTransaction(
            tx,
            candidate,
            eligibility,
          );

          log.info(
            {
              taskId: candidate.taskId,
              reason: eligibility.reason,
              held,
            },
            "promoteNextPending → C2 give-up evaluated",
          );
          continue;
        }

        if (eligibility.kind === "skip") continue;

        const claimed = await tx
          .update(tasks)
          .set({ queueClaimedAt: now })
          .where(
            and(
              eq(tasks.id, candidate.taskId),
              isNull(tasks.queueClaimedAt),
              not(
                unseenOrLiveFlowRunExists(
                  tx,
                  candidate.taskId,
                  eligibility.latestFlowRunStartedAt,
                ),
              ),
            ),
          )
          .returning({ id: tasks.id });

        if (claimed.length === 0) {
          log.info(
            { taskId: candidate.taskId, projectId: candidate.projectId },
            "[FIX:c2-claim] promoteNextPending → C2 claim refused — the task's flow runs changed since the eligibility read",
          );
          continue;
        }

        log.info(
          { taskId: candidate.taskId, projectId: candidate.projectId },
          "promoteNextPending → C2 claimed fresh Backlog task",
        );

        return { kind: "c2", candidate };
      }

      return null;
    },
  );

  return { decision, revokedAgentResumes };
}

async function claimC1RunInTx(args: {
  tx: HostDb;
  runId: string;
  runKind: string;
  isAgent: boolean;
  now: Date;
  waitId: string | null;
  projectId: string | null;
  resumeStartedAt: Date | null;
}): Promise<PromotionDecision | null> {
  const { tx, runId, runKind, isAgent, now, waitId, projectId, resumeStartedAt } =
    args;

  if (runKind === "scratch") {
    const [lockedScratchRun] = await tx
      .select({
        id: runs.id,
        executionAssignmentId: runs.executionAssignmentId,
      })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.status, "Pending")));

    if (!lockedScratchRun) return null;
    if (lockedScratchRun.executionAssignmentId) {
      const [assignment] = await tx
        .select({
          state: executionAssignments.state,
          addressedStopRequestedAt:
            executionAssignments.addressedStopRequestedAt,
        })
        .from(executionAssignments)
        .where(
          eq(executionAssignments.id, lockedScratchRun.executionAssignmentId),
        )
        .for("share");

      if (
        assignment?.state === "active" &&
        assignment.addressedStopRequestedAt !== null
      ) {
        return null;
      }
    }

    const [lockedScratch] = await tx
      .select({
        runId: scratchRuns.runId,
        preCreateStage: scratchRuns.preCreateStage,
        expired: sql<boolean>`(${scratchRuns.preCreateDeadlineAt} IS NOT NULL AND ${scratchRuns.preCreateDeadlineAt} <= clock_timestamp())`,
      })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId))
      .for("update");

    if (
      !lockedScratch ||
      lockedScratch.preCreateStage !== "ready_for_create" ||
      lockedScratch.expired
    ) {
      return null;
    }

    const leaseToken = randomUUID();
    const flipped = await tx
      .update(runs)
      .set({
        status: "Running",
        startedAt: now,
        resumeStartedAt: now,
        ...CRASH_RECOVER_BUDGET_RESET,
      })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.status, "Pending"),
          workspacePreparationReadySql(sql`runs.id`),
        ),
      )
      .returning({ projectId: runs.projectId });

    if (flipped.length === 0) return null;

    await tx
      .update(scratchRuns)
      .set({
        preCreateStage: "claimed_for_create",
        preCreateLeaseToken: leaseToken,
        preCreateLeaseExpiresAt: sql`clock_timestamp() + ${SCRATCH_PRE_CREATE_LEASE_MS} * interval '1 millisecond'`,
        preCreateAttempts: sql`${scratchRuns.preCreateAttempts} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(scratchRuns.runId, runId),
          eq(scratchRuns.preCreateStage, "ready_for_create"),
        ),
      );
    await assertPromotedHostCapacity(tx, runId);

    if (flipped[0].projectId !== null)
      await emitWebhookEvent({
        db: tx,
        type: "run.started",
        projectId: flipped[0].projectId,
        runId,
        data: { trigger: "queue_promote" },
      });

    return {
      kind: "scratch_create",
      id: runId,
      leaseToken,
    };
  }

  if (waitId && projectId) {
    const admitted = await admitConditionWaitResume(tx, {
      runId,
      waitId,
      projectId,
    });

    if (!admitted) return null;
    await assertPromotedHostCapacity(tx, runId);

    return {
      kind: "run",
      id: runId,
      isAgent: false,
      isResume: false,
      isScratchResume: false,
    };
  }

  const targetAcpSessionId = isAgent
    ? null
    : await resumeHandleForQueuedRun(tx, runId);
  const isResume =
    !isAgent &&
    (targetAcpSessionId != null ||
      (runKind === "flow" && resumeStartedAt != null));

  const flipped = await tx
    .update(runs)
    .set(
      isResume
        ? {
            status: "Running",
            startedAt: now,
            resumeStartedAt: now,
            ...CRASH_RECOVER_BUDGET_RESET,
          }
        : { status: "Running", startedAt: now },
    )
    .where(and(eq(runs.id, runId), eq(runs.status, "Pending")))
    .returning({ projectId: runs.projectId });

  if (flipped.length === 0) return null;
  await assertPromotedHostCapacity(tx, runId);

  if (flipped[0].projectId !== null)
    await emitWebhookEvent({
      db: tx,
      type: "run.started",
      projectId: flipped[0].projectId,
      runId,
      data: { trigger: "queue_promote" },
    });

  return {
    kind: "run",
    id: runId,
    isResume,
    isAgent,
    isScratchResume: false,
  };
}

async function claimC3RunInTx(args: {
  tx: HostDb;
  runId: string;
  runKind: string;
  isAgent: boolean;
  revokedAgentResumes: RevokedAgentResume[];
}): Promise<PromotionDecision | null> {
  const { tx, runId, runKind, isAgent, revokedAgentResumes } = args;
  let claimedProjectId: string | null = null;

  if (runKind === "scratch") {
    const previous = await getLatestAssignment(tx, runId);
    const host = previous
      ? await getHostById(tx, previous.executionHostId)
      : null;

    if (
      !host ||
      host.retiredAt ||
      (host.kind === "outbound"
        ? !(await readActiveDeliveryLease(tx, host.id))?.effectiveOperations.includes(
            "createSession",
          )
        : host.readiness !== "ready")
    ) {
      log.warn(
        { runId, assignmentId: previous?.id ?? null },
        "promoteNextPending → queued scratch resume has no ready host; left queued",
      );

      return null;
    }
    const { claimScratchIdleResume } =
      await import("@/lib/scratch-runs/idle-resume");
    const resumed = await claimScratchIdleResume(tx, runId, { host });

    if (resumed.outcome !== "claimed") return null;
    await assertPromotedHostCapacity(tx, runId);
    const [claimed] = await tx
      .select({ projectId: runs.projectId })
      .from(runs)
      .where(eq(runs.id, runId));

    if (claimed?.projectId)
      await emitWebhookEvent({
        db: tx,
        type: "run.started",
        projectId: claimed.projectId,
        runId,
        data: { trigger: "queue_resume" },
      });

    return {
      kind: "run",
      id: runId,
      isResume: true,
      isAgent: false,
      isScratchResume: true,
      scratchClaim: resumed,
    };
  }

  if (isAgent) {
    const previous = await getLatestAssignment(tx, runId);
    const host = previous
      ? await getHostById(tx, previous.executionHostId)
      : null;
    const [agentMeta] = await tx
      .select({ agentKind: runs.agentKind })
      .from(runs)
      .where(eq(runs.id, runId));
    const lease =
      host && host.kind === "outbound"
        ? await readActiveDeliveryLease(tx, host.id)
        : null;
    const outboundReady = Boolean(
      lease?.effectiveOperations.includes("createSession") &&
        (agentMeta?.agentKind !== "operational" ||
          (lease.effectiveOperations.includes(
            "sendWorkspaceIntegrityCommand",
          ) &&
            lease.effectiveOperations.includes(WORKSPACE_INTEGRITY))),
    );

    if (
      !host ||
      host.retiredAt ||
      (host.kind === "outbound" ? !outboundReady : host.readiness !== "ready")
    ) {
      log.debug(
        {
          runId,
          hostId: host?.id ?? null,
          agentKind: agentMeta?.agentKind ?? null,
        },
        "queued agent resume original host not ready; staying parked on original host",
      );

      return null;
    }
    let resumed: Awaited<ReturnType<typeof claimAgentIdleResumeInTransaction>>;

    try {
      resumed = await tx.transaction((sp) =>
        claimAgentIdleResumeInTransaction(sp, runId, {
          placement: { host },
        }),
      );
    } catch (error) {
      const reason = isMaisterError(error) ? error.details?.reason : null;

      if (
        isMaisterError(error) &&
        error.code === "EXECUTOR_UNAVAILABLE" &&
        typeof reason === "string"
      ) {
        const permanentRevocation =
          reason === "project_binding_required" ||
          reason === "host_project_unauthorized" ||
          reason === "host_project_binding_missing" ||
          reason === "host_project_binding_stale" ||
          reason === "host_retired" ||
          reason === "host_identity_mismatch";

        if (permanentRevocation) {
          await tx
            .update(runs)
            .set({ resumeRequestedAt: null })
            .where(
              and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")),
            );
          revokedAgentResumes.push({
            runId,
            reason,
            hostId: host.id,
          });
          log.warn(
            { runId, hostId: host.id, reason },
            "queued agent resume refused: execution host authorization revoked",
          );

          return null;
        }
        log.debug(
          { runId, hostId: host.id, reason },
          "queued agent resume temporarily blocked on original host; staying parked",
        );

        return null;
      }
      throw error;
    }

    if (!resumed.ok) return null;
    const [claimed] = await tx
      .select({ projectId: runs.projectId })
      .from(runs)
      .where(eq(runs.id, runId));

    claimedProjectId = claimed?.projectId ?? null;
    log.info(
      {
        runId,
        hostId: host.id,
        priorEpoch: previous?.epoch ?? null,
        newEpoch: resumed.assignment?.epoch ?? null,
      },
      "resumed agent run on original execution host",
    );
  } else {
    const question = await loadFlowQuestionCheckpointHost(tx, runId);

    if (question.kind === "blocked") return null;
    const previous =
      question.kind === "not_flow_question"
        ? await getLatestAssignment(tx, runId)
        : null;
    const host =
      question.kind === "ready"
        ? question.host
        : previous
          ? await getHostById(tx, previous.executionHostId)
          : await findActiveLocalHost(tx);

    const ready =
      host &&
      !host.retiredAt &&
      (host.kind === "outbound"
        ? question.kind === "ready" ||
          Boolean(await readActiveDeliveryLease(tx, host.id))
        : host.readiness === "ready");

    if (!host || !ready) {
      log.warn(
        { runId, assignmentId: previous?.id ?? null },
        "queued Flow resume has no ready checkpoint host; left queued",
      );

      return null;
    }
    const resumed = await markResumed(runId, {
      db: tx,
      placement: { host },
    }).catch((error: unknown) => {
      const reason = isMaisterError(error) ? error.details?.reason : null;

      if (
        reason !== "node_question_responder_revoked" &&
        reason !== "node_question_resume_conflict" &&
        reason !== "node_question_checkpoint_unavailable" &&
        reason !== "node_question_closed"
      )
        throw error;

      log.info(
        { runId, reason },
        "queued Flow question resume changed before claim",
      );

      return null;
    });

    if (!resumed?.ok) return null;
    const flipped = await tx
      .update(runs)
      .set({ resumeRequestedAt: null })
      .where(eq(runs.id, runId))
      .returning({ projectId: runs.projectId });

    claimedProjectId = flipped[0]?.projectId ?? null;
  }

  await assertPromotedHostCapacity(tx, runId);
  if (claimedProjectId !== null)
    await emitWebhookEvent({
      db: tx,
      type: "run.started",
      projectId: claimedProjectId,
      runId,
      data: { trigger: "queue_resume" },
    });

  return {
    kind: "run",
    id: runId,
    isResume: true,
    isAgent,
    isScratchResume: false,
  };
}
