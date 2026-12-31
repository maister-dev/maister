import "server-only";

import {
  claimConversationTurn,
  preflightConversationClaim,
  type ConversationClaim,
} from "@/lib/agent-conversations/admission";
import type {
  Db as HostDb,
  ExecutionDbTransaction,
} from "@/lib/execution-host/db";
import type { ClaimedScratchIdleResume } from "@/lib/scratch-runs/idle-resume";
import type {
  C2CandidateRow,
  C2ClaimGuard,
} from "@/lib/scheduler/c2-eligibility";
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
import { isMaisterError, MaisterError } from "@/lib/errors";
import { getLatestAssignment } from "@/lib/execution-host/assignments";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { loadFlowQuestionCheckpointHost } from "@/lib/execution-host/flow-question-source";
import {
  probeHostCapacityWaitReason,
  readFullyReservedHosts,
} from "@/lib/execution-host/host-capacity";
import { releasePausedLaunchSlots } from "@/lib/execution-host/project-placement";
import { findActiveLocalHost, getHostById } from "@/lib/execution-host/hosts";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { upgradeMaintenanceEngaged } from "@/lib/maintenance/upgrade-fence";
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
  unseenOrLiveFlowRunExists,
} from "@/lib/scheduler/c2-eligibility";
import {
  checkAttachmentCapacityForLinkId,
  checkAttachmentCapacityForRun,
} from "@/lib/scheduler/attachment-capacity";
import { clearSuppressedAssignedQuestionWakes } from "@/lib/services/hitl/assigned-question-state";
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
import {
  deferQueuedTaskLaunchIntent,
  holdQueuedTaskLaunchIntent,
} from "@/lib/tasks/launch-dispatch-disposition";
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
  freshTaskCandidates,
  orchestratorActiveChildrenAtCap,
  resumeHandleForQueuedRun,
  sharedWriterSiblingActive,
} from "./promotion-candidates";

const log = pino({
  name: "scheduler",
  level: process.env.LOG_LEVEL ?? "info",
});


export type ClaimedTaskLaunchIntent = NonNullable<
  Awaited<ReturnType<typeof claimTaskLaunchIntent>>
>;

export type RevokedAgentResume = {
  runId: string;
  reason: string;
  hostId: string;
};

export type PromotionDecision =
  | { kind: "conversation_preparation" }
  | { kind: "conversation"; id: string }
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
  | { kind: "c2"; candidate: C2CandidateRow; claimGuard: C2ClaimGuard };

type ConversationPreflight = {
  kind: "preflight_conversation";
  runIds: string[];
};

const MAX_CONVERSATION_PREFLIGHT_PASSES = 3;

export async function claimNextPromotionInTx(
  db: HostDb,
  pool: "flow" | "agent",
): Promise<{
  decision: PromotionDecision | null;
  revokedAgentResumes: RevokedAgentResume[];
}> {
  const claims = new Map<string, ConversationClaim>();
  const excluded = new Set<string>();
  const revokedAgentResumes: RevokedAgentResume[] = [];

  for (let pass = 0; pass <= MAX_CONVERSATION_PREFLIGHT_PASSES; pass++) {
    const result = await choosePromotion(
      db,
      pool,
      pass === 0 ? undefined : { claims, excluded, allowPreflight: pass < MAX_CONVERSATION_PREFLIGHT_PASSES },
    );

    revokedAgentResumes.push(...result.revokedAgentResumes);
    for (const runId of result.refusedPrivateRunIds) {
      claims.delete(runId);
      excluded.add(runId);
    }
    if (!result.decision && result.refusedPrivateRunIds.length > 0) {
      // A failed claim can fill the entire SQL window. Give ordinary peers
      // one fresh bounded selection without another supervisor probe.
      const fallback = await choosePromotion(db, pool, {
        claims: new Map(), excluded, allowPreflight: false,
      });

      revokedAgentResumes.push(...fallback.revokedAgentResumes);

      return {
        decision: fallback.decision?.kind === "preflight_conversation" ? null : fallback.decision,
        revokedAgentResumes,
      };
    }
    if (result.decision?.kind !== "preflight_conversation") {
      return { decision: result.decision, revokedAgentResumes };
    }
    if (pass >= MAX_CONVERSATION_PREFLIGHT_PASSES) {
      return { decision: null, revokedAgentResumes };
    }
    for (const runId of result.decision.runIds) {
      if (claims.has(runId) || excluded.has(runId)) continue;
      const claim = await preflightConversationClaim(db, runId);

      if (claim && claim.runId === runId) claims.set(runId, claim);
      else excluded.add(runId);
    }
  }

  return { decision: null, revokedAgentResumes };
}

type ConversationPreflightState = Readonly<{
  claims: ReadonlyMap<string, ConversationClaim>;
  excluded: ReadonlySet<string>;
  allowPreflight: boolean;
}>;

async function choosePromotion(
  db: HostDb,
  pool: "flow" | "agent",
  preflight?: ConversationPreflightState,
) {
  const revokedAgentResumes: RevokedAgentResume[] = [];
  const refusedPrivateRunIds = new Set<string>();

  const choose =
    async (tx: ExecutionDbTransaction): Promise<PromotionDecision | ConversationPreflight | null> => {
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
        reservedC2ByPool,
      });

      const continuations = await readContinuations(pool, cap, !preflight
        ? undefined
        : preflight.allowPreflight
          ? { kind: "exclude_ids", runIds: [...preflight.excluded] }
          : preflight.claims.size
            ? { kind: "only_ids", runIds: [...preflight.claims.keys()] }
            : { kind: "exclude_all" });
      const acceptedRows = await acceptedInPool({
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
        ...acceptedCandidates(acceptedRows),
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
            const reason = await probeHostCapacityWaitReason(
              tx,
              executionHostId,
              owner?.state === "active" ? owner.id : undefined,
            );

            if (reason) {
              log.debug(
                { intentId: ref.intentId, executionHostId, reason },
                "promoteNextPending → intent skipped by non-locking host capacity probe",
              );
              continue;
            }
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

            if (isTaskLaunchAdmissionWait(error))
              await deferQueuedTaskLaunchIntent(tx, ref.intentId, error);
            else await holdQueuedTaskLaunchIntent(tx, ref.intentId, error);
          }
          continue;
        }
        if (liveCount >= cap) continue;

        if (cand.cls === "C1" || cand.cls === "C3") {
          const runId = ref.runId as string;

          // Every skip below consumes this probe, including SKIP LOCKED and
          // savepoint refusals. A successful claim removes its own entry.
          if (ref.privateTurn && preflight?.claims.has(runId))
            refusedPrivateRunIds.add(runId);
          if (await yieldLastSlotToPeer(cand, await previewRetention(cand)))
            continue;
          const runKind = ref.runKind as string;
          if (ref.privateTurn && !preflight?.claims.has(runId)) {
            if (!preflight || preflight.allowPreflight) {
              // Release the scheduler lock for supervisor diagnostics. Bound the
              // probes to the current C1 window and reselect under a fresh lock.
              const runIds = continuations.flatMap(({ cls, ref }) =>
                cls === "C1" &&
                ref.privateTurn &&
                ref.runId &&
                !preflight?.claims.has(ref.runId) &&
                !preflight?.excluded.has(ref.runId)
                  ? [ref.runId]
                  : [],
              );

              if (runIds.length > 0)
                return { kind: "preflight_conversation", runIds };
            }
            continue;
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
                eq(
                  runs.status,
                  cand.cls === "C1" ? "Pending" : "NeedsInputIdle",
                ),
                assignmentBudgetAllowsDispatchSql(sql`runs.id`),
              ),
            )
            .for("no key update", { skipLocked: true });

          if (!claimedRun) {
            log.debug(
              { runId: ref.privateTurn ? undefined : runId, cls: cand.cls },
              "promoteNextPending → candidate locked or state changed, skipping",
            );
            continue;
          }
          const privateTurn = claimedRun.agentConversationId != null;
          const conversation = privateTurn
            ? preflight?.claims.get(runId)
            : undefined;
          if (
            privateTurn &&
            (!conversation ||
              pool !== "agent" ||
              cand.cls !== "C1" ||
              ref.waitId)
          )
            continue;
          if (claimedRun.runKind === "agent") {
            const attachmentCap = await checkAttachmentCapacityForRun(
              tx,
              claimedRun,
            );

            if (privateTurn && !attachmentCap) {
              log.warn(
                { cls: cand.cls, reason: "attachment_changed" },
                "Private turn lost attachment before claim",
              );
              continue;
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
              continue;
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
              continue;
            }
          }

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
            let c1Result: PromotionDecision | null = null;

            try {
              c1Result = await tx.transaction((sp) =>
                claimC1RunInTx({
                  tx: sp,
                  runId,
                  runKind,
                  conversation,
                  isAgent,
                  now,
                  waitId: typeof ref.waitId === "string" ? ref.waitId : null,
                  projectId:
                    typeof ref.projectId === "string" ? ref.projectId : null,
                  resumeStartedAt:
                    ref.resumeStartedAt instanceof Date
                      ? ref.resumeStartedAt
                      : null,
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
                continue;
              }
              if (
                isMaisterError(error) &&
                error.code === "EXECUTOR_UNAVAILABLE"
              ) {
                log.debug(
                  {
                    runId,
                    cls: cand.cls,
                    reason: error.details?.reason ?? "host_capacity",
                  },
                  "promoteNextPending → C1 claim rolled back savepoint on host refusal; advancing to next peer",
                );
                continue;
              }
              throw error;
            }

            if (c1Result) {
              if (privateTurn) refusedPrivateRunIds.delete(runId);

              return c1Result;
            }
            continue;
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
            if (
              isMaisterError(error) &&
              error.code === "EXECUTOR_UNAVAILABLE"
            ) {
              log.debug(
                {
                  runId,
                  cls: cand.cls,
                  reason: error.details?.reason ?? "host_capacity",
                },
                "promoteNextPending → C3 claim rolled back savepoint on host refusal; advancing to next peer",
              );
              continue;
            }
            throw error;
          }

          if (c3Outcome?.kind === "permanent_revocation") {
            await tx
              .update(runs)
              .set({ resumeRequestedAt: null })
              .where(
                and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")),
              );
            revokedAgentResumes.push(c3Outcome.revoked);
            continue;
          }
          if (c3Outcome) return c3Outcome;
          continue;
        }

        // C2 — fresh Backlog task (Flow or explicitly authorized automatic direct agent).
        const candidate = ref.candidate as C2CandidateRow;
        const settings = await settingsFor(candidate.projectId);

        if (!resolveEdgeDrain(settings)) {
          log.debug(
            { taskId: candidate.taskId, pool, reason: "edge_drain_off" },
            "promoteNextPending → C2 candidate skipped",
          );
          continue; // INV-7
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
            continue; // INV-8 (Flow-only manual reserve)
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
          continue;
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
          continue; // INV-9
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
            continue;
          }
        }

        const eligibility = await evaluateC2Candidate(tx, candidate, nowMs);

        if (eligibility.kind === "give-up") {
          const held = await giveUpC2TaskInTransaction(
            tx,
            candidate,
            eligibility,
          );

          log.warn(
            {
              taskId: candidate.taskId,
              pool,
              reason: eligibility.reason,
              held,
            },
            "promoteNextPending → C2 give-up evaluated",
          );
          continue;
        }

        if (eligibility.kind === "skip") {
          log.debug(
            { taskId: candidate.taskId, pool, reason: "ineligible_skip" },
            "promoteNextPending → C2 candidate skipped",
          );
          continue;
        }

        const targetMatch =
          candidate.flowId !== null
            ? [
                eq(tasks.flowId, candidate.flowId),
                isNull(tasks.assignedAgentLinkId),
              ]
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
            "[FIX:c2-claim] promoteNextPending → C2 claim refused — the task's runs or target changed since the eligibility read",
          );
          continue;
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

      return null;
    };

  // A paused debit belongs to another request. Commit its reconciliation
  // before taking the winning task's advisory lock to avoid a lock inversion.
  const first = await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    const released = await releasePausedLaunchSlots(tx, pool);
    if (released > 0) {
      log.info({ pool, released }, "[FIX:AB07] released inactive automatic launch reservations");
      return "released";
    }
    return choose(tx);
  });
  const decision = first === "released"
    ? await db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        return choose(tx);
      })
    : first;
  return { decision, revokedAgentResumes, refusedPrivateRunIds: [...refusedPrivateRunIds] };
}

async function claimC1RunInTx(args: {
  tx: ExecutionDbTransaction;
  runId: string;
  runKind: string;
  isAgent: boolean;
  conversation?: ConversationClaim;
  now: Date;
  waitId: string | null;
  projectId: string | null;
  resumeStartedAt: Date | null;
}): Promise<PromotionDecision | null> {
  const {
    tx,
    runId,
    runKind,
    isAgent,
    now,
    waitId,
    projectId,
    resumeStartedAt,
  } = args;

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

  if (args.conversation) {
    const stage = await claimConversationTurn(tx, args.conversation);
    if (stage === "preparing") return { kind: "conversation_preparation" };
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

  if (flipped.length === 0) {
    if (args.conversation)
      throw new MaisterError("CONFLICT", "Private turn lost the C1 claim", {
        details: { reason: "turn_not_active" },
      });
    log.warn(
      { runId, runKind, cls: "C1" },
      "promoteNextPending → C1 Pending → Running CAS lost",
    );

    return null;
  }
  await assertPromotedHostCapacity(tx, runId);

  if (args.conversation) return { kind: "conversation", id: runId };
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

type C3ClaimOutcome =
  | PromotionDecision
  | { kind: "permanent_revocation"; revoked: RevokedAgentResume }
  | null;

async function claimC3RunInTx(args: {
  tx: HostDb;
  runId: string;
  runKind: string;
  isAgent: boolean;
}): Promise<C3ClaimOutcome> {
  const { tx, runId, runKind, isAgent } = args;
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
        ? !(
            await readActiveDeliveryLease(tx, host.id)
          )?.effectiveOperations.includes("createSession")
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
        (lease.effectiveOperations.includes("sendWorkspaceIntegrityCommand") &&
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
          log.warn(
            { runId, hostId: host.id, reason },
            "queued agent resume refused: execution host authorization revoked",
          );

          return {
            kind: "permanent_revocation",
            revoked: { runId, reason, hostId: host.id },
          };
        }
        log.debug(
          { runId, hostId: host.id, reason },
          "queued agent resume temporarily blocked on original host; staying parked",
        );

        return null;
      }
      throw error;
    }

    if (!resumed.ok) {
      log.warn(
        { runId, cls: "C3", reason: resumed.reason ?? "status-guard-mismatch" },
        "promoteNextPending → C3 agent idle resume CAS lost",
      );

      return null;
    }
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
