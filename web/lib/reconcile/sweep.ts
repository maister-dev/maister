import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type {
  ExecutionHosts,
  SupervisorSessionRecord,
} from "@/lib/execution-host";
import type { EvidenceCrashReason } from "@/lib/reconcile-evidence";
import type { WorktreeInfo } from "@/lib/worktree";
import type {
  ReconcileReason,
  ReconcileSweepSummary,
  RunReconcileSweepOptions,
} from "./classify";
import type { CandidateRow } from "./candidates";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import {
  hasAgentSessionObserver,
  recordAgentObserverFailure,
  takeAgentObserverFailure,
} from "@/lib/agents/session-observer-registry";
import { parkRecoverableWritableResumeFailure } from "@/lib/agents/writable-resume-park";
import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import { cleanupRunMaterializations } from "@/lib/capabilities/cleanup";
import { getDb } from "@/lib/db/client";
import { recoverPersistedFlowNodeAnswers } from "@/lib/db/flow-node-answer-delivery";
import { runs, scratchRuns } from "@/lib/db/schema";
import { causeReason } from "@/lib/domain-events/taxonomy";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { createExecutionHosts, isFencedError } from "@/lib/execution-host";
import {
  currentCoordinator,
  wakeParkedCoordinator,
} from "@/lib/flows/graph/coordinator-wake";
import { resolveCurrentNodeContext } from "@/lib/flows/graph/current-node-kind";
import { reconcileGraceSeconds } from "@/lib/instance-config";
import { EVIDENCE_CRASH_REASONS } from "@/lib/reconcile-evidence";
import {
  NO_PROMPT_EVIDENCE,
  resolveAgentPromptEvidence,
  resolveConsensusPoisonEvidence,
  resolvePoisonedPromptEvidence,
  resolvePromptEvidence,
} from "@/lib/reconcile-evidence-db";
import {
  crashRunningRun,
  crashWaitingOnChildren,
  markAbandoned,
} from "@/lib/runs/state-transitions";
import { hasSyncDriver } from "@/lib/runs/sync-driver-registry";
import { promoteNextPending } from "@/lib/scheduler";
import { canRedriveConditionWait } from "@/lib/waits/lifecycle";
import { listWorktrees } from "@/lib/worktree";

import {
  classifyRunReconcile,
  evidenceClassification,
  mapReasonToCrashReason,
  ZERO_SUMMARY,
} from "./classify";
import {
  crashUnownedCli,
  hasPendingChildren,
  loadCandidates,
  observeCliDriver,
  parentStatusOf,
  PER_PASS_CONCURRENCY,
  resolveGraceAnchor,
  runStepKey,
  runWithConcurrency,
} from "./candidates";
import {
  checkWorkspaceHandles,
  closeTerminalRunAssignments,
  reapAbandonedRunSessions,
  recoverOrphanSharedTrees,
  remoteAbandonedRunSessions,
  stopGraphOnlyCutoverSessions,
  sweepStaleQueueClaims,
} from "./orphan-and-session-reap";

const log = pino({
  name: "reconcile",
  level: process.env.LOG_LEVEL ?? "info",
});

const isEvidenceCrashReason = (
  reason: ReconcileReason,
): reason is EvidenceCrashReason =>
  (EVIDENCE_CRASH_REASONS as readonly string[]).includes(reason);

async function runPreSweepRecoveries(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
  worktreesFor: (repoPath: string) => Promise<WorktreeInfo[]>;
  now: () => Date;
}): Promise<{ staleClaimsCleared: number }> {
  const { db, hosts, worktreesFor, now } = args;

  try {
    const { reconcilePlanReviewDecisionHandoffs } =
      await import("@/lib/services/hitl");
    const resumed = await reconcilePlanReviewDecisionHandoffs({ db });

    if (resumed > 0) {
      log.info(
        { resumed },
        "reconcile: recovered plan-review decision handoffs",
      );
    }
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "reconcile: plan-review handoff recovery failed — continuing sweep",
    );
  }

  try {
    await recoverPersistedFlowNodeAnswers(db);
  } catch (error) {
    log.warn({ err: error }, "Flow node answer receipt recovery unavailable");
  }

  try {
    const { recoverFlowNodeQuestions } =
      await import("@/lib/services/flow-node-question");

    await recoverFlowNodeQuestions(db, hosts);
  } catch (error) {
    log.warn(
      { code: isMaisterError(error) ? error.code : "INTERNAL" },
      "Flow node question recovery unavailable",
    );
  }

  const scratchSweepNow = now();

  try {
    const { reconcileLegacyPendingScratchRuns } =
      await import("@/lib/scratch-runs/pending-recovery");

    await reconcileLegacyPendingScratchRuns(db, { now: scratchSweepNow });
  } catch (error) {
    log.warn(
      { code: isMaisterError(error) ? error.code : "INTERNAL" },
      "Legacy pending scratch recovery unavailable",
    );
  }
  try {
    const { reconcileExpiredPendingScratchDeadlines } =
      await import("@/lib/scratch-runs/pending-recovery");

    await reconcileExpiredPendingScratchDeadlines(db, { now: scratchSweepNow });
  } catch (error) {
    log.warn(
      { code: isMaisterError(error) ? error.code : "INTERNAL" },
      "Expired pending scratch deadline recovery unavailable",
    );
  }
  try {
    const { recoverExpiredScratchPreCreateClaims } =
      await import("@/lib/scratch-runs/owned-create-dispatch");

    await recoverExpiredScratchPreCreateClaims(db, {
      executionHosts: hosts,
      now: scratchSweepNow,
    });
  } catch (error) {
    log.warn(
      { code: isMaisterError(error) ? error.code : "INTERNAL" },
      "Expired scratch pre-create recovery unavailable",
    );
  }

  await closeTerminalRunAssignments(db);
  const staleClaimsCleared = await sweepStaleQueueClaims(db, now());

  try {
    await recoverOrphanSharedTrees({ db, listWorktrees: worktreesFor });
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "reconcile: orphan shared-tree recovery threw — continuing sweep",
    );
  }

  return { staleClaimsCleared };
}

async function collectInventoryAndReapOrphans(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
}) {
  const { db, hosts } = args;
  const liveByRunStep = new Map<string, SupervisorSessionRecord>();
  let defaultInventoryAvailable = false;
  let cutoverSessionsStopped = 0;
  const orphanRecords: SupervisorSessionRecord[] = [];

  // Each question reads its own assignment's inventory. A default-host
  // outage must not strand another supervisor's pending terminations.
  try {
    const { recoverPendingAgentQuestions } =
      await import("@/lib/services/agent-question");

    await recoverPendingAgentQuestions({ db, executionHosts: hosts });
  } catch (error) {
    log.warn({ code: isMaisterError(error) ? error.code : "INTERNAL" },
      "[FIX:AA19] pending question recovery unavailable");
  }

  try {
    const records = await hosts.local().listSessions();

    orphanRecords.push(...records);

    try {
      const { recoverExpiredGateChatTurns } =
        await import("@/lib/services/gate-chat");
      const recovered = await recoverExpiredGateChatTurns({
        db,
        sessions: records,
        executionHosts: hosts,
      });

      if (recovered > 0) {
        log.warn(
          { recovered },
          "[FIX:gate-chat-recovery] reconcile restored expired gate-chat turns",
        );
      }
    } catch (err) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "[FIX:gate-chat-recovery] reconcile could not recover expired turns; continuing sweep",
      );
    }

    cutoverSessionsStopped = await stopGraphOnlyCutoverSessions({
      db,
      records,
      hosts,
    });
    for (const rec of records) {
      if (rec.status !== "live") continue;
      liveByRunStep.set(runStepKey(rec.runId, rec.stepId), rec);
    }
    defaultInventoryAvailable = true;
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "reconcile sweep: default inventory unavailable; continuing with addressed candidates",
    );
  }

  try {
    orphanRecords.push(...(await remoteAbandonedRunSessions(db, hosts)));
  } catch (err) {
    log.warn({ err }, "reconcile: peer orphan inventory unavailable");
  }
  const orphanSessionsReaped = await reapAbandonedRunSessions({
    db,
    records: orphanRecords,
    stopSession: async (record) => {
      const client = await hosts.forRun(record.runId, { teardown: true });

      await client.deleteSession(record.sessionId);
    },
  });

  const handlesLost = await checkWorkspaceHandles({ db, hosts });

  return {
    liveByRunStep,
    defaultInventoryAvailable,
    cutoverSessionsStopped,
    orphanSessionsReaped,
    handlesLost,
  };
}

type SweepCounters = {
  crashed: number;
  abandoned: number;
  redispatched: number;
  reattached: number;
  skipped: number;
  syncRecovered: number;
  reobserved: number;
  crashRecoverReentered: number;
  runningIdleSession: number;
  evidencePending: number;
  evidenceApplied: number;
  turnLost: number;
  ownerPoisoned: number;
};

type SweepRunFlowFn = (
  runId: string,
  runOpts?: Parameters<NonNullable<RunReconcileSweepOptions["runFlow"]>>[1],
) => Promise<void> | void;

async function settleReconcileCandidate(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
  opts: RunReconcileSweepOptions;
  runFlow: SweepRunFlowFn;
  promoteDispatch: (next: string) => Promise<void> | void;
  now: () => Date;
  nowMs: number;
  graceSeconds: number;
  liveByRunStep: Map<string, SupervisorSessionRecord>;
  worktreesByRepo: Map<string, Set<string>>;
  counters: SweepCounters;
  cand: CandidateRow;
}): Promise<void> {
  const {
    db,
    hosts,
    opts,
    runFlow,
    promoteDispatch,
    now,
    nowMs,
    graceSeconds,
    liveByRunStep,
    worktreesByRepo,
    counters,
    cand,
  } = args;

  const evidenceCrash = async (
    reason: EvidenceCrashReason,
    classified: { nodeAttemptId: string | null; commandId: string | null },
  ): Promise<{ ok: boolean; reason?: string }> => {
    if (!cand.currentStepId) return { ok: false, reason: "no-current-step" };
    const { applyTurnLostBoundary } =
      await import("@/lib/runs/turn-lost-boundary");
    const outcome = await applyTurnLostBoundary({
      db,
      runId: cand.runId,
      nodeId: cand.currentStepId,
      reason,
      fromStatuses: [cand.status],
      ...(classified.nodeAttemptId
        ? { expectedAttemptId: classified.nodeAttemptId }
        : {}),
      ...(classified.commandId ? { commandId: classified.commandId } : {}),
    });

    return outcome === "applied" ? { ok: true } : { ok: false, reason: outcome };
  };

  if (
    cand.runKind === "flow" &&
    cand.status === "Running" &&
    cand.assignmentId &&
    cand.currentStepId &&
    (await canRedriveConditionWait(
      db,
      cand.runId,
      cand.assignmentId,
      cand.currentStepId,
    ))
  ) {
    await runFlow(cand.runId);
    counters.redispatched += 1;

    return;
  }

  let scopedRecords: SupervisorSessionRecord[];

  try {
    if (cand.workspaceOwnership === "host_owned") {
      if (!cand.assignmentId) {
        counters.skipped += 1;
        log.warn(
          { runId: cand.runId },
          "reconcile: addressed workspace has no active assignment",
        );

        return;
      }
      const client = await hosts.forAssignment({ id: cand.assignmentId });

      scopedRecords = await client.sessionsForRun();
    } else {
      scopedRecords = await hosts.local().listSessionsForRun(cand.runId);
    }
  } catch (error) {
    counters.skipped += 1;
    log.warn(
      {
        runId: cand.runId,
        errorType: error instanceof Error ? error.name : typeof error,
      },
      "reconcile: process inventory unproven; retaining candidate",
    );

    return;
  }

  const worktreeExists =
    cand.workspaceOwnership === "host_owned"
      ? cand.workspaceRemovedAt === null
      : cand.worktreePath == null
        ? cand.runKind === "agent" || cand.projectId == null
        : cand.repoPath != null &&
          (worktreesByRepo.get(cand.repoPath)?.has(cand.worktreePath) ?? false);
  const live = cand.acpSessionId
    ? scopedRecords.find(
        (record) =>
          record.status === "live" &&
          record.acpSessionId === cand.acpSessionId,
      )
    : undefined;
  const liveRunStep = !live
    ? scopedRecords.find((record) => record.status === "live")
    : undefined;

  const { nodeKind: currentNodeKind } =
    cand.runKind === "scratch" ||
    cand.runKind === "agent" ||
    cand.runKind === "librarian" ||
    cand.runKind === "space_librarian" ||
    cand.status === "WaitingOnChildren"
      ? { nodeKind: null }
      : await resolveCurrentNodeContext(db, {
          flowRevisionId: cand.flowRevisionId,
          flowId: cand.flowId,
          currentStepId: cand.currentStepId,
        });

  const anchor = await resolveGraceAnchor(db, cand);
  const attemptStartedAt = anchor.at;

  if (!live) {
    log.debug(
      {
        runId: cand.runId,
        runKind: cand.runKind,
        source: anchor.source,
        anchorAt: anchor.at?.toISOString() ?? null,
        resumeStartedAt: cand.resumeStartedAt?.toISOString() ?? null,
      },
      "reconcile-anchor-resolved",
    );
  }

  const wantsEvidence =
    cand.runKind === "flow" &&
    !live &&
    !liveRunStep &&
    (currentNodeKind === "ai_coding" || currentNodeKind === "orchestrator");
  const wantsDbPoisonCheck =
    cand.runKind === "flow" && currentNodeKind !== null && !wantsEvidence;
  const promptEvidence =
    cand.runKind === "agent" && !live && !liveRunStep
      ? await resolveAgentPromptEvidence(db, { runId: cand.runId })
      : cand.runKind === "flow" &&
          currentNodeKind === "consensus" &&
          cand.currentStepId
        ? await resolveConsensusPoisonEvidence(db, {
            runId: cand.runId,
            nodeId: cand.currentStepId,
          })
        : wantsDbPoisonCheck && cand.currentStepId
          ? await resolvePoisonedPromptEvidence(db, {
              runId: cand.runId,
              nodeId: cand.currentStepId,
            })
          : wantsEvidence && cand.currentStepId
            ? await resolvePromptEvidence(db, hosts.transport, {
                runId: cand.runId,
                nodeId: cand.currentStepId,
              })
            : NO_PROMPT_EVIDENCE;

  const parentStatus =
    cand.parentRunId != null
      ? await parentStatusOf(db, cand.parentRunId)
      : null;
  const pendingChildren =
    cand.status === "WaitingOnChildren"
      ? await hasPendingChildren(db, cand.runId)
      : false;
  const nativeCoordinator =
    cand.status === "WaitingOnChildren" &&
    cand.companyId &&
    !live &&
    !pendingChildren
      ? await currentCoordinator(db, cand.runId)
      : null;

  const cliDriver =
    currentNodeKind === "cli" ? await observeCliDriver(db, cand.runId) : null;

  let scratchPreCreateLeased = false;

  if (cand.runKind === "scratch" && !live && !liveRunStep) {
    const [preCreateRow] = await db
      .select({
        preCreateStage: scratchRuns.preCreateStage,
        preCreateLeaseExpiresAt: scratchRuns.preCreateLeaseExpiresAt,
      })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, cand.runId))
      .limit(1);

    scratchPreCreateLeased =
      preCreateRow?.preCreateStage === "pending_inputs" ||
      preCreateRow?.preCreateStage === "ready_for_create" ||
      (preCreateRow?.preCreateStage === "claimed_for_create" &&
        preCreateRow.preCreateLeaseExpiresAt != null);
  }

  const { action, reason } = classifyRunReconcile(
    {
      runStatus: cand.status,
      retainedSpecialistWait: cand.retainedSpecialistWait,
      runKind: cand.runKind,
      acpSessionId: cand.acpSessionId,
      currentStepId: cand.currentStepId,
      currentNodeKind,
      worktreeExists,
      liveSession: Boolean(live),
      liveRunStepSession: Boolean(liveRunStep),
      cliDriverActive: cliDriver?.active ?? false,
      addressedCliWorkloadOwned: cliDriver?.addressedWorkloadOwned ?? false,
      scratchPreCreateLeased,
      crashRecoverPending:
        cand.runKind === "flow" &&
        cand.resumeStartedAt !== null &&
        cand.currentStepId !== null,
      resumeStartedAt: cand.resumeStartedAt,
      latestAttemptStartedAt: attemptStartedAt,
      nowMs,
      graceSeconds,
      parentRunId: cand.parentRunId,
      parentStatus,
      hasPendingChildren: pendingChildren,
      nativeCoordinator: nativeCoordinator?.status === "WaitingOnChildren",
      activeSyncAttempt: cand.activeSyncAttempt,
      syncDriverActive: cand.activeSyncAttempt
        ? hasSyncDriver(cand.runId)
        : false,
      agentObserverActive:
        cand.runKind === "agent" && live
          ? hasAgentSessionObserver(live.sessionId)
          : false,
      promptEvidence: promptEvidence.evidence,
      promptEvidenceStreamLost: promptEvidence.streamLost,
    },
    cand.runId,
  );

  switch (action) {
    case "wake-coordinator": {
      const result = await wakeParkedCoordinator({
        db,
        parentRunId: cand.runId,
        cause: "reconcile",
        expectedAttemptId: nativeCoordinator?.nodeAttemptId,
        resumeFlow: opts.runFlow,
        resumeOptions: { executionHosts: hosts },
      });

      if (result.kind === "woken") counters.reattached += 1;
      else counters.skipped += 1;

      return;
    }
    case "crash": {
      if (
        reason === "orchestrator-stuck" ||
        reason === "orphaned-orchestrator"
      ) {
        const { cascadeAbandonRunTreeAndStopSessions } =
          await import("@/lib/orchestrator/cascade");

        const ownSessions = scopedRecords.filter(
          (record) => record.status === "live",
        );

        for (const record of ownSessions) {
          try {
            const client = await hosts.forRun(cand.runId, { teardown: true });

            await client.deleteSession(record.sessionId);
          } catch (err) {
            if (
              (isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE") ||
              isFencedError(err)
            ) {
              counters.skipped += 1;
              log.warn(
                {
                  runId: cand.runId,
                  reason,
                  sessionId: record.sessionId,
                  err: err instanceof Error ? err.message : String(err),
                },
                "reconcile: could not confirm the orchestrator's own session stopped — leaving its sub-tree for the next tick",
              );

              return;
            }
            log.warn(
              {
                runId: cand.runId,
                reason,
                sessionId: record.sessionId,
                err: err instanceof Error ? err.message : String(err),
              },
              "reconcile: orchestrator session teardown failed terminally — proceeding",
            );
          }
        }

        await cascadeAbandonRunTreeAndStopSessions(
          cand.runId,
          cand.taskId,
          "orchestrator-stuck",
          {
            db,
            executionHosts: hosts,
            records: [...liveByRunStep.values()],
            logLabel: "[reconcile] orchestrator-stuck",
          },
        );
        let finalized: boolean;

        if (
          cand.companyId &&
          cand.runKind === "flow" &&
          cand.parentRunId &&
          reason === "orphaned-orchestrator"
        ) {
          const { finalizeCompanyFlowRun } =
            await import("@/lib/run-results/company-flow-terminal");

          finalized = await finalizeCompanyFlowRun({
            db,
            rootDb: db,
            hosts,
            runId: cand.runId,
            requested: "Crashed",
            errorCode: "CRASH",
            reason: "orphaned_child",
            orphan: {
              parentRunId: cand.parentRunId,
              status: "WaitingOnChildren",
              nodeId: cand.currentStepId,
            },
          });
        } else {
          finalized = (
            await crashWaitingOnChildren(
              cand.runId,
              mapReasonToCrashReason(reason),
              { db },
            )
          ).ok;
        }

        if (!finalized) {
          counters.skipped += 1;
          log.warn(
            { runId: cand.runId, reason },
            "reconcile: orchestrator wake won — crash skipped, but its sub-tree was already cascade-abandoned",
          );

          return;
        }

        if (cand.worktreePath) {
          await cleanupRunMaterializations({
            runId: cand.runId,
            worktreePath: cand.worktreePath,
            db,
          });
        }
        await systemCloseActiveAssignmentsForRun({
          db,
          runId: cand.runId,
          reason: `reconcile crashed orchestrator: ${reason}`,
        });
        await promoteNextPending({
          db,
          runFlow: promoteDispatch,
        });
        counters.crashed += 1;
        log.info(
          { runId: cand.runId, reason },
          "reconcile: crashed stuck orchestrator",
        );

        return;
      }
      if (cand.runKind === "agent") {
        // T20 (ADR-256): if an assigned primary Run's retained writable worktree
        // vanished before any prompt was dispatched on its resume epoch, park
        // the checkpoint recoverably instead of crashing and losing the answer.
        if (reason === "worktree-gone" && cand.assignmentId) {
          const [unstartedResume] = await db
            .select({ id: runs.id })
            .from(runs)
            .where(
              and(
                eq(runs.id, cand.runId),
                eq(runs.executionRole, "primary"),
                eq(runs.executionAssignmentId, cand.assignmentId),
                sql`EXISTS (
                  SELECT 1 FROM execution_assignments ea
                  WHERE ea.id = ${cand.assignmentId}
                    AND ea.state = 'active'
                    AND ea.placement_reason = 'resume'
                )`,
                sql`NOT EXISTS (
                  SELECT 1 FROM execution_commands ec
                  WHERE ec.run_id = ${cand.runId}
                    AND ec.execution_assignment_id = ${cand.assignmentId}
                    AND ec.kind IN ('session.create', 'session.prompt')
                )`,
              ),
            )
            .limit(1);

          if (
            unstartedResume &&
            (await parkRecoverableWritableResumeFailure(db, {
              runId: cand.runId,
              assignmentId: cand.assignmentId,
              reason: "resumed_worktree_missing",
            }))
          ) {
            counters.skipped += 1;

            return;
          }
        }
        const { finalizeAgentRun } = await import("@/lib/agents/finalization");
        const observerFailure = takeAgentObserverFailure(cand.runId);
        const crashOptions = {
          db,
          causeReason: causeReason(reason),
          reason: observerFailure
            ? `reconcile: ${reason} (observer gave up after ${observerFailure.attempts} attempts: ${observerFailure.code} ${observerFailure.message})`
            : `reconcile: ${reason}`,
          closeOpenHitl: true,
        };
        let result: { finalized: boolean };

        if (reason === "agent-session-gone") {
          const { prepareAgentRunFinalization } =
            await import("@/lib/agents/finalization");
          const prepared = await prepareAgentRunFinalization(
            cand.runId,
            "Crashed",
            crashOptions,
          );
          const application = await db.transaction(async (tx) => {
            const [locked] = await tx
              .select({
                id: runs.id,
                status: runs.status,
                assignmentId: runs.executionAssignmentId,
                resumeStartedAt: runs.resumeStartedAt,
              })
              .from(runs)
              .where(eq(runs.id, cand.runId))
              .for("update");

            if (
              !locked ||
              locked.status !== cand.status ||
              locked.assignmentId !== cand.assignmentId ||
              locked.resumeStartedAt?.getTime() !==
                cand.resumeStartedAt?.getTime()
            )
              return { finalized: false as const };
            const current = await resolveAgentPromptEvidence(tx, {
              runId: cand.runId,
            });

            if (current.commandId !== promptEvidence.commandId)
              return { finalized: false as const };
            const disposition = evidenceClassification({
              runKind: "agent",
              promptEvidence: current.evidence,
            });

            if (disposition !== null) {
              log.info(
                {
                  runId: cand.runId,
                  commandId: current.commandId,
                  evidence: current.evidence,
                  disposition: disposition.action,
                },
                "reconcile: current prompt evidence superseded the generic missing-session diagnosis",
              );

              return { finalized: false as const };
            }

            return prepared.apply(tx);
          });

          await prepared.afterCommit(application);
          result = application;
        } else {
          result = await finalizeAgentRun(cand.runId, "Crashed", crashOptions);
        }

        if (!result.finalized) {
          if (observerFailure)
            recordAgentObserverFailure(cand.runId, observerFailure);
          counters.skipped += 1;
          log.warn(
            { runId: cand.runId, reason },
            "reconcile: agent crash not finalized — current ownership, prompt application or a concurrent transition retained the Run",
          );

          return;
        }
        await systemCloseActiveAssignmentsForRun({
          db,
          runId: cand.runId,
          reason: `reconcile crashed run: ${reason}`,
        });
        counters.crashed += 1;
        log.info(
          {
            runId: cand.runId,
            reason,
            ...(observerFailure ? { observerFailure } : {}),
          },
          "reconcile: crashed agent",
        );

        return;
      }
      if (cand.runKind === "scratch") {
        const { markScratchCrashed } =
          await import("@/lib/scratch-runs/service");
        const { applied } = await markScratchCrashed({
          db,
          executionHosts: hosts,
          runId: cand.runId,
          err: new MaisterError("CRASH", `reconcile: ${reason}`, {
            details: { reason: causeReason(reason) },
          }),
        });

        if (!applied) {
          counters.skipped += 1;
          log.warn(
            { runId: cand.runId, reason, from: cand.status },
            "reconcile: scratch crash CAS lost — a concurrent transition moved the run; left alone",
          );

          return;
        }
      } else {
        if (reason === "owner-poisoned") {
          const ownSessions = [
            ...new Set(
              [
                live,
                liveRunStep,
                ...scopedRecords.filter((record) => record.status === "live"),
              ].filter((record) => record !== undefined),
            ),
          ];
          let stopped = true;

          for (const record of ownSessions) {
            try {
              const client = await hosts.forRun(cand.runId, { teardown: true });

              await client.deleteSession(record.sessionId);
            } catch (err) {
              if (
                (isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE") ||
                isFencedError(err)
              ) {
                stopped = false;
                break;
              }
            }
          }
          if (!stopped) {
            counters.skipped += 1;
            log.warn(
              { runId: cand.runId, reason },
              "reconcile: could not confirm the poisoned turn's session stopped — leaving the run for the next tick",
            );

            return;
          }
        }
        const crashResult = isEvidenceCrashReason(reason)
          ? await evidenceCrash(reason, promptEvidence)
          : reason === "cli-not-retry-safe"
            ? await crashUnownedCli(db, cand, cliDriver, graceSeconds, now)
            : await crashRunningRun(cand.runId, mapReasonToCrashReason(reason), {
                db,
                fromStatuses: [cand.status],
              });

        if (!crashResult.ok) {
          counters.skipped += 1;
          log.warn(
            {
              runId: cand.runId,
              reason,
              from: cand.status,
              cause: crashResult.reason,
            },
            "reconcile: crash CAS lost — a concurrent transition moved the run; left alone",
          );

          return;
        }
        if (cand.worktreePath) {
          await cleanupRunMaterializations({
            runId: cand.runId,
            worktreePath: cand.worktreePath,
            db,
          });
        }
      }
      await systemCloseActiveAssignmentsForRun({
        db,
        runId: cand.runId,
        reason: `reconcile crashed run: ${reason}`,
      });
      await promoteNextPending({
        db,
        runFlow: promoteDispatch,
      });
      counters.crashed += 1;
      if (reason === "turn-lost" || reason === "stream-lost")
        counters.turnLost += 1;
      if (reason === "owner-poisoned") counters.ownerPoisoned += 1;
      log.info({ runId: cand.runId, reason }, "reconcile: crashed");

      return;
    }
    case "abandon": {
      const [agent] =
        cand.runKind === "agent"
          ? await db
              .select({ kind: runs.agentKind })
              .from(runs)
              .where(eq(runs.id, cand.runId))
          : [];
      let finalized: boolean;

      if (cand.companyId && cand.runKind === "flow" && cand.parentRunId) {
        const { finalizeCompanyFlowRun } =
          await import("@/lib/run-results/company-flow-terminal");

        finalized = await finalizeCompanyFlowRun({
          db,
          rootDb: db,
          hosts,
          runId: cand.runId,
          requested: "Abandoned",
          cascadeParentRunId: cand.parentRunId,
          orphan: { status: "Pending", nodeId: null },
          errorCode: null,
          reason: "orphaned_child",
        });
      } else if (agent?.kind === "operational") {
        const { finalizeAgentRun } = await import("@/lib/agents/finalization");
        const result = await finalizeAgentRun(cand.runId, "Abandoned", {
          db,
          executionHosts: hosts,
          reason: `reconcile: ${reason}`,
          closeOpenHitl: true,
        });

        finalized = result.finalized;
      } else {
        const result = await markAbandoned(cand.runId, {
          db,
          cause: { code: null, reason: "orphan", source: "reconcile" },
        });

        finalized = result.ok;
      }

      if (!finalized) {
        counters.skipped += 1;
        log.info(
          { runId: cand.runId, reason },
          "reconcile: orphan abandon lost the status guard — skipped",
        );

        return;
      }
      await systemCloseActiveAssignmentsForRun({
        db,
        runId: cand.runId,
        reason: `reconcile abandoned orphan: ${reason}`,
      });
      counters.abandoned += 1;
      log.warn(
        { runId: cand.runId, parentRunId: cand.parentRunId, reason },
        "reconcile: abandoned a queued child of a dead coordinator",
      );

      return;
    }
    case "redispatch": {
      await runFlow(cand.runId);
      counters.redispatched += 1;
      log.info({ runId: cand.runId, reason }, "reconcile: redispatched");

      return;
    }
    case "recover": {
      counters.crashRecoverReentered += 1;
      log.info(
        { runId: cand.runId, targetStepId: cand.currentStepId, reason },
        "reconcile: crash-recover re-entry",
      );
      queueMicrotask(() => {
        void import("@/lib/runs/recover")
          .then((mod) =>
            mod.driveResume(cand.runId, { db, executionHosts: hosts }),
          )
          .catch((error: unknown) => {
            log.error(
              { runId: cand.runId, err: error },
              "reconcile: crash-recover re-entry failed",
            );
          });
      });

      return;
    }
    case "reattach": {
      if (cand.runKind !== "flow") {
        counters.skipped += 1;
        log.warn(
          { runId: cand.runId, runKind: cand.runKind, reason },
          "reconcile: refusing reattach for non-flow run — skipping",
        );

        return;
      }
      const crashResume =
        cand.resumeStartedAt !== null && cand.currentStepId !== null
          ? { crashResume: { targetStepId: cand.currentStepId } }
          : undefined;

      if (crashResume) {
        counters.crashRecoverReentered += 1;
        log.info(
          { runId: cand.runId, targetStepId: cand.currentStepId },
          "reconcile: crash-recover re-entry",
        );
      } else {
        counters.runningIdleSession += 1;
        log.warn(
          { runId: cand.runId, sessionId: cand.acpSessionId },
          "reconcile: running-with-idle-session",
        );
      }
      queueMicrotask(() => {
        void Promise.resolve()
          .then(() => runFlow(cand.runId, crashResume))
          .catch((error: unknown) => {
            log.error(
              { runId: cand.runId, err: error },
              "reconcile: durable Flow reattachment failed",
            );
          });
      });
      counters.reattached += 1;
      log.info({ runId: cand.runId, reason }, "reconcile: reattached");

      return;
    }
    case "reobserve": {
      if (!live) {
        counters.skipped += 1;

        return;
      }
      try {
        const { reobserveAgentSession } = await import("@/lib/agents/launch");
        const started = await reobserveAgentSession({
          db,
          runId: cand.runId,
          sessionId: live.sessionId,
          executionHosts: hosts,
        });

        if (!started) {
          counters.skipped += 1;
          log.debug(
            { runId: cand.runId, sessionId: live.sessionId, reason },
            "reconcile: agent session already observed or unplaced — nothing to re-observe",
          );

          return;
        }
        counters.reobserved += 1;
        log.warn(
          { runId: cand.runId, sessionId: live.sessionId, reason },
          "reconcile: re-observed a live agent session that had no reader",
        );
      } catch (err) {
        counters.skipped += 1;
        log.warn(
          {
            runId: cand.runId,
            sessionId: live.sessionId,
            reason,
            fenced: isFencedError(err),
            err: err instanceof Error ? err.message : String(err),
          },
          "reconcile: could not re-observe the agent session — retrying next tick",
        );
      }

      return;
    }
    case "sync-recover": {
      const { recoverSyncAttemptOnReconcile } =
        await import("@/lib/runs/sync-recovery");
      const result = await recoverSyncAttemptOnReconcile({
        db,
        runId: cand.runId,
        liveSessionId: live?.sessionId ?? null,
        executionHosts: hosts,
        now,
      });

      if (result.outcome === "noop") counters.skipped += 1;
      else counters.syncRecovered += 1;
      log.info(
        {
          runId: cand.runId,
          reason,
          window: result.window,
          outcome: result.outcome,
        },
        "reconcile: sync recovery",
      );

      return;
    }
    case "librarian-park": {
      if (cand.runKind === "space_librarian") {
        const { failSpaceDiscussionTurnForHostLoss } =
          await import("@/lib/spaces/scoped-turns");
        const outcome = await failSpaceDiscussionTurnForHostLoss(
          db,
          cand.runId,
        );

        log.warn(
          { runId: cand.runId, reason, outcome },
          "reconcile: space discussion turn lost its host",
        );
        if (outcome === "failed") counters.crashed += 1;
        else counters.skipped += 1;

        return;
      }
      const { failLibrarianTurnForHostLoss } =
        await import("@/lib/librarian/turn-recovery");
      const outcome = await failLibrarianTurnForHostLoss(db, cand.runId);

      log.warn(
        { runId: cand.runId, reason, outcome },
        "reconcile: librarian turn lost its host",
      );
      if (outcome === "parked") counters.crashed += 1;
      else counters.skipped += 1;

      return;
    }
    case "skip": {
      counters.skipped += 1;
      if (reason === "evidence-pending" || reason === "evidence-inflight")
        counters.evidencePending += 1;
      if (reason === "evidence-applied") counters.evidenceApplied += 1;
      if (reason === "orphaned-human-working") {
        log.warn(
          { runId: cand.runId, parentRunId: cand.parentRunId },
          "reconcile: HumanWorking child of a dead coordinator left in place — needs a person",
        );

        return;
      }
      log.debug({ runId: cand.runId, reason }, "reconcile: skipped");

      return;
    }
  }
}

export async function runReconcileSweep(
  opts: RunReconcileSweepOptions = {},
): Promise<ReconcileSweepSummary> {
  const db = (opts.db ?? getDb()) as ExecutionDb;
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  const worktreesFor = opts.listWorktrees ?? listWorktrees;
  const runFlow: SweepRunFlowFn =
    opts.runFlow ??
    (async (runId, runOpts) => {
      const mod = await import("@/lib/flows/runner");

      await mod.runFlow(runId, { ...runOpts, db, executionHosts: hosts });
    });
  // Fire-and-forget dispatch: return the promise so promoteNextPending's single catch owns it.
  const promoteDispatch = (next: string) => runFlow(next);
  const now = opts.now ?? (() => new Date());
  const graceSeconds = reconcileGraceSeconds();

  const { staleClaimsCleared } = await runPreSweepRecoveries({
    db,
    hosts,
    worktreesFor,
    now,
  });

  const {
    liveByRunStep,
    defaultInventoryAvailable,
    cutoverSessionsStopped,
    orphanSessionsReaped,
    handlesLost,
  } = await collectInventoryAndReapOrphans({ db, hosts });

  const candidates = (await loadCandidates(db)).filter(
    (candidate) =>
      defaultInventoryAvailable ||
      candidate.workspaceOwnership === "host_owned",
  );

  log.info({ candidates: candidates.length }, "reconcile sweep start");

  if (candidates.length === 0) {
    return {
      ...ZERO_SUMMARY,
      staleClaimsCleared,
      cutoverSessionsStopped,
      orphanSessionsReaped,
      handlesLost,
    };
  }

  const worktreesByRepo = new Map<string, Set<string>>();

  for (const repoPath of new Set(
    candidates
      .filter((c) => c.workspaceOwnership !== "host_owned")
      .map((c) => c.repoPath),
  )) {
    if (repoPath == null) continue;
    const infos = await worktreesFor(repoPath);

    worktreesByRepo.set(repoPath, new Set(infos.map((w) => w.path)));
  }

  const nowMs = now().getTime();
  const counters: SweepCounters = {
    crashed: 0,
    abandoned: 0,
    redispatched: 0,
    reattached: 0,
    skipped: 0,
    syncRecovered: 0,
    reobserved: 0,
    crashRecoverReentered: 0,
    runningIdleSession: 0,
    evidencePending: 0,
    evidenceApplied: 0,
    turnLost: 0,
    ownerPoisoned: 0,
  };

  await runWithConcurrency(candidates, PER_PASS_CONCURRENCY, (cand) =>
    settleReconcileCandidate({
      db,
      hosts,
      opts,
      runFlow,
      promoteDispatch,
      now,
      nowMs,
      graceSeconds,
      liveByRunStep,
      worktreesByRepo,
      counters,
      cand,
    }),
  );

  const summary: ReconcileSweepSummary = {
    candidates: candidates.length,
    ...counters,
    cutoverSessionsStopped,
    staleClaimsCleared,
    orphanSessionsReaped,
    handlesLost,
  };

  log.info(summary, "reconcile sweep complete");

  return summary;
}
