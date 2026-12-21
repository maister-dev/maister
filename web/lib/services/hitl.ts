import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Db } from "@/lib/execution-host/db";
import type {
  BudgetAxis,
  BudgetScope,
  BudgetState,
} from "@/lib/runs/execution-policy";
import type { InteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import type { Db as LaunchDb } from "@/lib/execution-host/db";
import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";
import type { HumanAnswerAttribution } from "@/lib/hitl-response-contract";

import path from "node:path";

import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  sql,
} from "drizzle-orm";
import { NextResponse } from "next/server";
import pino from "pino";

import {
  answerAssignmentQuestion,
  answerAssignmentQuestionToken,
} from "./assignment-question-response";
import {
  assertPersonalHumanAnswerAllowed,
  authorizePersonalHumanAnswerSource,
  authorizeReviewFeedback,
  lockPersonalHumanAnswer,
  parseHumanAnswerNote,
  requiresPersonalHumanGrant,
} from "./human-hitl-authority";
import {
  assertPersonalReviewWorkspaceReady,
  isSpecialPlanReview,
} from "./personal-hitl-review";
import {
  acceptedAnswer,
  beginDeliveryRetry,
  markDeliveryFailure,
  recordApiAnswer,
} from "./hitl-answer-receipt";
import {
  authorizePendingReplay,
  authorizeStoredRecovery,
  currentAnswerAttempt,
  type RecoveryIdentity,
} from "./hitl-delivery-recovery";
import { bindAnswerContinuation } from "./hitl-continuation";

import {
  budgetExportConflict,
  budgetExportSchema,
  type BudgetExport,
} from "@/lib/execution-host/budget-park-authority";
import {
  exportBudgetPark,
  reviewBudgetExport,
} from "@/lib/workbench-lifecycle/budget-park";
import { ownsStructuredAskFileDelivery } from "@/lib/hitl-response-contract";
import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { authorizeRunStructuredAskSelections } from "@/lib/services/structured-ask-options";
import { claimStructuredAskMedia } from "@/lib/services/hitl-media-claim";
import {
  canonicalStructuredAskResponse,
  structuredAskDeclaration,
} from "@/lib/structured-ask";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";
import { decodeAssignmentQuestionSubject } from "@/lib/specialist-assignments/question-authority";
import { requireProjectAction } from "@/lib/authz";
import {
  claimAssignment,
  completeAssignment,
  ensureApiTokenActor,
  ensureUserActor,
  ensureCompanyUserActor,
  systemCloseActiveAssignmentsForRun,
  systemCloseActiveAssignmentsForHitlRequest,
} from "@/lib/assignments/service";
import { humanWorkOwner } from "@/lib/assignments/company-ownership";
import { assertCompanyRunReadAccess } from "@/lib/agents/company-run-read-access";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import { atomicWriteJson } from "@/lib/atomic";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  getNodeAttemptsForRun,
  markDownstreamStale,
  markNodeReworked,
  OPERATOR_INTERRUPT_DECISION,
} from "@/lib/flows/graph/ledger";
import { maxOperatorRestarts } from "@/lib/instance-config";
import {
  readHostCapacityWaitReason,
  reserveRunHostCapacity,
} from "@/lib/execution-host/host-capacity";
import { isHostPressuredError } from "@/lib/execution-host/host-pressure";
import { resolveRunPlacementHost } from "@/lib/execution-host/resolver";
import {
  createResumeBackoff,
  RESUME_STUCK_FAILURES,
} from "@/lib/services/host-pressure-resume-backoff";
import {
  OPERATOR_CORRECTION_MAX,
  WORKSPACE_POLICY_IDS,
  type NodeInterruptActor,
} from "@/lib/runs/node-interrupt";
import {
  assertConsensusDecision,
  assertHitlResponse,
  assertReviewDecision,
  isConsensusResolutionSchema,
  isReviewSchema,
  resolveConfidence,
} from "@/lib/flows/hitl-validate";
import { isPlanReviewDecisionRequestSchema } from "@/lib/flows/graph/plan-review-decisions";
import { hasFlowPermissionResume } from "@/lib/flows/graph/permission-resume";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { appendManagerRunStreamEvent } from "@/lib/runs/run-stream-event";
import { causeReason } from "@/lib/domain-events/taxonomy";
import { isMaisterErrorCode } from "@/lib/errors-core";
import { isLaunchedLineageRun } from "@/lib/evaluations/membership";
import { runFlow } from "@/lib/flows/runner";
import {
  assertFlowPermissionDelivery,
  completeFlowPermissionDelivery,
  prepareFlowPermissionResponse,
} from "@/lib/flows/graph/prompt-permission";
import {
  assertReviewFeedbackPresent,
  buildReviewFeedbackPreview,
} from "@/lib/review-comments/feedback-packet";
import { COMPANY_RUNTIME_NAMESPACE } from "@/lib/flow-paths";
import { isCompanyFlowResource } from "@/lib/agents/operational-context";
import { runtimeRoot } from "@/lib/runtime-root";
import { assertAgentQuestionResponse } from "@/lib/services/agent-question-response";
import { assertParkedAssistantAnswerable } from "@/lib/scratch-runs/authorization";
import {
  assertScratchRunVisibleForActor,
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import {
  closedAnswerReason,
  closedAnswerResponse,
  type HitlClosedReason,
} from "@/lib/hitl-closed-answer";
import { countOpenBlockingClarifications } from "@/lib/tasks/clarification-gate";
import {
  classifyForceRelaunchLaunchability,
  classifyManualTaskLaunchability,
  getLatestFlowRun,
} from "@/lib/runs/launchability";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { closeFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import {
  claimAgentIdleResumeInTransaction,
  markResumed,
} from "@/lib/runs/state-transitions";
import { revokeAgentRunTokensForRun } from "@/lib/agents/tokens";
import {
  reconcileAgentPermissionResume,
  readAgentPermissionResume,
} from "@/lib/agents/permission-resume";
import {
  assertAgentPermissionDelivery,
  prepareAgentPermissionResponse,
  completeAgentPermissionDelivery,
} from "@/lib/agents/permission";
import {
  assertBudgetBreachOptionAvailable,
  budgetBreachClaimRef,
  budgetMeterToPolicyField,
  coupledRaiseOverride,
  evaluateBudgetBreachClaim,
  parseBudgetBreachResponse,
  type BudgetBreachAvailabilityContext,
  type BudgetBreachDecision,
  type BudgetBreachMeter,
  type BudgetBreachScope,
  type BudgetBreachStagedDecision,
} from "@/lib/runs/budget-breach-fork";
import { logExecPolicyAction } from "@/lib/runs/exec-policy-audit";
import { budgetFromSnapshot } from "@/lib/runs/execution-policy";
import {
  countLiveRuns,
  effectivePoolCap,
  takeSchedulerLock,
} from "@/lib/scheduler";
import { sendTaskToTriageInTransaction } from "@/lib/services/triage";
import { isSessionPolicyLocked } from "@/lib/runs/rework-session-types";
import type { SessionPolicy, WorkspacePolicy } from "@/lib/config.schema";
import { requireNoLiveGateChatTurn } from "@/lib/services/gate-chat";
import { actorForUserId, recordTaskActivity } from "@/lib/social/activity";
import { addTaskComment } from "@/lib/social/comments";
import { getOpenRelationBlockers } from "@/lib/social/relations";
import {
  createExecutionHosts,
  isFencedError,
  mintPlacement,
  releaseAssignmentForRun,
  type BoundClient,
  type ExecutionHosts,
  type PreparedInput,
} from "@/lib/execution-host";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { isStoppableRunStatus } from "@/lib/workbench-lifecycle/policy";
import {
  archiveWorkbench,
  createWorkbenchHandoffBranch,
  getWorkbenchHandoffMetadata,
  isCleanWorkbenchPrecondition,
  snapshotWorkbenchCommit,
  dropWorkbench,
} from "@/lib/workbench-lifecycle/service";
import { headCommit, localBranchHead, remoteBranchHead } from "@/lib/worktree";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { assertInteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  budgetRestartDecisionRequired,
  readBudgetRestartLaunch,
} from "@/lib/tasks/launch-budget-restart";
import {
  prepareInteractiveTaskLaunchHandoff,
  applyPreparedTaskLaunch,
} from "@/lib/tasks/launch-intent";
import { lockTaskLaunchReservation } from "@/lib/tasks/launch-locks";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { emitTaskLaunchChanged } from "@/lib/tasks/launch-events";
import { taskLaunchReceipt } from "@/lib/tasks/launch-receipt";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";
import { createBudgetRestartLaunchSource } from "@/lib/tasks/launch-budget-authority";
import { retryDigest } from "@/lib/agents/retry-guards";
import { executionAssignments, taskLaunchIntents } from "@/lib/db/schema";

// FIXME(any): dual drizzle-orm peer-dep variants.
const {
  artifactInstances,
  assignments,
  hitlRequests,
  nodeAttempts,
  projects,
  runs,
  runSessionIncarnations,
  runSyncAttempts,
  scratchRuns,
  taskClarifications,
  tasks,
  workspaces,
} = schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "hitl-service",
  level: process.env.LOG_LEVEL ?? "info",
});

const TERMINAL_RUN_STATUS = new Set([
  "Failed",
  "Crashed",
  "Done",
  "Abandoned",
  "Review",
]);
const AGENT_QUESTION_SOURCE_STATUSES: Array<
  "Running" | "Failed" | "Crashed" | "Abandoned" | "Review"
> = ["Running", "Failed", "Crashed", "Abandoned", "Review"];
const AGENT_QUESTION_SOURCE_STATUS_SET = new Set<string>([
  "Done",
  ...AGENT_QUESTION_SOURCE_STATUSES,
]);

// A form/human/permission HITL is genuinely pending ONLY while the run awaits
// the response — NeedsInput or its idle checkpoint NeedsInputIdle. Any other
// status (notably HumanWorking, where a manual takeover is active) means the
// original HITL is no longer the live question: accepting it would store a
// pre-takeover decision whose step-keyed input-<stepId>.json artifact the
// post-return rerun could replay over the human's edits (form/human), or
// deliver a stale permission against a superseded session (permission),
// bypassing fresh review. The runner still owns NeedsInput → Running (M11b
// contract) — this guard never flips status. Used as the FRESH-write allow-list
// on every kind so a future non-terminal status can never slip a `!terminal`
// deny-list.
export const PENDING_HITL_RUN_STATUS = new Set([
  "NeedsInput",
  "NeedsInputIdle",
]);

// Acquire a row-level lock on the HITL request row inside a transaction.
async function lockHitlRow(tx: any, hitlRequestId: string): Promise<any> {
  const rows = await tx
    .select()
    .from(hitlRequests)
    .where(eq(hitlRequests.id, hitlRequestId))
    .for("update");

  return rows[0];
}

// A Plan-review parent is the serialization boundary for both child answers and
// direct parent rework. Acquire one transaction-scoped key before row locks so
// a child-assignment claim cannot invert the parent/child lock order under
// concurrent responses.
async function lockPlanReviewParent(
  tx: any,
  parentHitlRequestId: string,
): Promise<any> {
  const [source] = await tx
    .select({ runId: hitlRequests.runId })
    .from(hitlRequests)
    .where(eq(hitlRequests.id, parentHitlRequestId));

  if (!source) return undefined;
  await tx
    .select({ id: runs.id })
    .from(runs)
    .where(eq(runs.id, source.runId))
    .for("update");
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${parentHitlRequestId}))`,
  );

  const parent = await lockHitlRow(tx, parentHitlRequestId);

  if (parent && parent.runId !== source.runId)
    throw new MaisterError("CONFLICT", "plan-review parent binding changed");

  return parent;
}

// Schedule a runner wake-up for a delivered HITL row. Called from both
// the first-success path and the same-payload retry path so a process
// restart between Phase 3 commit and the original microtask cannot
// strand the run in NeedsInput.
// ADR-183 D-M6: the host refused the answer at its HARD outbox bound. The
// operator is told the host is behind — not merely that delivery stalled —
// and the answer stays retryable (its refused input is withdrawn on retry).
function deliveryUnavailableReason(
  err: unknown,
): "delivery_unavailable" | "event_outbox_backpressure" {
  return isHostPressuredError(err)
    ? "event_outbox_backpressure"
    : "delivery_unavailable";
}

function scheduleResume(runId: string): void {
  queueMicrotask(
    () =>
      void runFlow(runId).catch((err: unknown) =>
        log.error(
          {
            runId,
            code: isMaisterError(err) ? err.code : undefined,
            reason: isMaisterError(err) ? err.details?.reason : undefined,
            err: err instanceof Error ? err.message : String(err),
          },
          "background runFlow on resume failed",
        ),
      ),
  );
}

async function claimGraphResumeSlot(
  db: any,
  runId: string,
  executionHosts?: ExecutionHosts,
): Promise<"ready" | "queued" | "noop"> {
  const placementHost = await resolveRunPlacementHost(db, runId, {
    transport: executionHosts?.transport,
  });

  return db.transaction(async (tx: any) => {
    await takeSchedulerLock(tx);

    const [current]: Array<{ status: string }> = await tx
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId));

    if (!current) return "noop";

    if (current.status === "NeedsInput") return "ready";

    if (current.status !== "NeedsInputIdle") return "noop";

    if (
      (await countLiveRuns(tx, "flow")) >=
      (await effectivePoolCap(tx, "flow")).cap
    ) {
      await tx
        .update(runs)
        .set({
          resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
        })
        .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));

      return "queued";
    }

    const resumed = await markResumed(runId, {
      db: tx,
      placement: { host: placementHost },
    });

    if (!resumed.ok) return "noop";
    await tx
      .update(runs)
      .set({ resumeRequestedAt: null, keepaliveUntil: null })
      .where(eq(runs.id, runId));

    return "ready";
  });
}

// ADR-121 (INV-1): cap-safe agent idle-resume claim, shared by the hook_trip
// (claimAndResumeAgentRun) and budget-raise (scheduleBudgetBreachResume) wakes —
// the same D2 over-cap bypass T14 closed on the permission idle-resume path
// (resumeRun / the NeedsInputIdle permission branch below). A run in NeedsInput
// still HOLDS its agent slot, so it flips to Running directly (slot-neutral); a
// checkpointed NeedsInputIdle run FREED its slot, so at cap it DEFERS — stamps
// resume_requested_at (the C3 FIFO key) and leaves the run NeedsInputIdle for the
// unified admission gate to admit cap-safely on the next freed agent slot. The
// lock + count + flip share ONE transaction so two concurrent wakes cannot both
// observe the same free slot and both claim (the residual burst race). The CAS is
// still the serialization point: "noop" means the run already advanced (a prior
// resume won or it moved terminal), so a same-payload retry never double-spawns.
export type AgentResumeClaim =
  | {
      outcome: "claimed";
      // ADR-166: the generation startAgentSession binds to — freshly minted by
      // an idle wake, or the still-active one a NeedsInput run kept.
      assignmentId: string | null;
    }
  | { outcome: "queued" }
  | { outcome: "noop" };

export async function claimAgentResumeSlot(
  dbInput: Db | NodePgDatabase<Record<string, never>>,
  runId: string,
  executionHosts?: ExecutionHosts,
): Promise<AgentResumeClaim> {
  const db = dbInput as Db;
  const hosts = executionHosts ?? createExecutionHosts({ db });
  const [current] = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));

  let placementHost: Awaited<ReturnType<typeof resolveRunPlacementHost>>;
  try {
    placementHost = await resolveRunPlacementHost(db, runId, {
      transport: hosts.transport,
    });
  } catch (err) {
    const reason = isMaisterError(err) ? err.details?.reason : undefined;
    if (
      isMaisterError(err) &&
      err.code === "EXECUTOR_UNAVAILABLE" &&
      (reason === "host_channel_unavailable" || reason === "host_unavailable") &&
      (current?.status === "NeedsInputIdle" || current?.status === "NeedsInput")
    ) {
      await db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        await tx
          .update(runs)
          .set({
            resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
          })
          .where(
            and(
              eq(runs.id, runId),
              inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
            ),
          );
      });
      log.debug(
        { runId, waitReason: reason },
        "agent resume deferred while assigned execution host channel is unavailable",
      );
      return { outcome: "queued" };
    }
    throw err;
  }

  if (current?.status === "NeedsInputIdle" || current?.status === "NeedsInput")
    await reconcileAgentPermissionResume(db, runId, hosts.transport);

  return db.transaction(async (tx: any): Promise<AgentResumeClaim> => {
    await takeSchedulerLock(tx);

    const [cur]: Array<{
      status: string;
      executionAssignmentId: string | null;
    }> = await tx
      .select({
        status: runs.status,
        executionAssignmentId: runs.executionAssignmentId,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");

    if (!cur) return { outcome: "noop" };

    // NeedsInput holds the slot — flip directly, no cap gate needed.
    if (cur.status === "NeedsInput") {
      const handoff = await readAgentPermissionResume(tx, runId);

      if (handoff?.kind === "pending") {
        await tx
          .update(runs)
          .set({
            resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
          })
          .where(eq(runs.id, runId));

        return { outcome: "queued" };
      }
      if (handoff?.kind === "ready" && handoff.source.pause) {
        await tx
          .update(runs)
          .set({ status: "NeedsInputIdle", checkpointAt: new Date() })
          .where(eq(runs.id, runId));
        await releaseAssignmentForRun(tx, runId, "checkpointed");
        const hostWait = await readHostCapacityWaitReason(tx, placementHost.id);
        if (hostWait) {
          await tx
            .update(runs)
            .set({
              resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
            })
            .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
          log.debug(
            { runId, hostId: placementHost.id, waitReason: hostWait },
            "agent resume deferred by host capacity or availability",
          );
          return { outcome: "queued" };
        }
        await tx.execute(sql`SAVEPOINT agent_resume_claim`);
        const claim = await claimAgentIdleResumeInTransaction(tx, runId, {
          placement: { host: placementHost },
        });
        if (claim.ok) {
          const capacityWait = await reserveRunHostCapacity(tx, runId);
          if (capacityWait) {
            await tx.execute(sql`ROLLBACK TO SAVEPOINT agent_resume_claim`);
            await tx.execute(sql`RELEASE SAVEPOINT agent_resume_claim`);
            await tx
              .update(runs)
              .set({
                resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
              })
              .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
            log.warn(
              { runId, hostId: placementHost.id, waitReason: capacityWait },
              "agent resume deferred after host capacity reservation refusal",
            );
            return { outcome: "queued" };
          }
        }
        await tx.execute(sql`RELEASE SAVEPOINT agent_resume_claim`);

        return claim.ok
          ? { outcome: "claimed", assignmentId: claim.assignment?.id ?? null }
          : { outcome: "noop" };
      }
      const flipped = await tx
        .update(runs)
        .set({ status: "Running", keepaliveUntil: null, checkpointAt: null })
        .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInput")))
        .returning({ id: runs.id });

      return flipped.length > 0
        ? { outcome: "claimed", assignmentId: cur.executionAssignmentId }
        : { outcome: "noop" };
    }

    // NeedsInputIdle freed the slot — cap-gate the reclaim (INV-1 + host slot cap).
    if (cur.status === "NeedsInputIdle") {
      const hostWait = await readHostCapacityWaitReason(tx, placementHost.id);
      if (
        hostWait ||
        (await countLiveRuns(tx, "agent")) >=
          (await effectivePoolCap(tx, "agent")).cap
      ) {
        await tx
          .update(runs)
          .set({
            resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
          })
          .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
        if (hostWait) {
          log.debug(
            { runId, hostId: placementHost.id, waitReason: hostWait },
            "agent idle resume deferred by host capacity or availability",
          );
        }

        return { outcome: "queued" };
      }

      // ADR-166 D3: the idle wake is a new driver generation, minted inside
      // this claim. Guard capacity reservation with a SAVEPOINT so refusal
      // never leaks a mutated checkpointAt, burned epoch, or bound handoff.
      await tx.execute(sql`SAVEPOINT agent_idle_resume_claim`);
      const claim = await claimAgentIdleResumeInTransaction(tx, runId, {
        placement: { host: placementHost },
      });
      if (claim.ok) {
        const capacityWait = await reserveRunHostCapacity(tx, runId);
        if (capacityWait) {
          await tx.execute(sql`ROLLBACK TO SAVEPOINT agent_idle_resume_claim`);
          await tx.execute(sql`RELEASE SAVEPOINT agent_idle_resume_claim`);
          await tx
            .update(runs)
            .set({
              resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
            })
            .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
          log.warn(
            { runId, hostId: placementHost.id, waitReason: capacityWait },
            "agent idle resume deferred after host capacity reservation refusal",
          );
          return { outcome: "queued" };
        }
      }
      await tx.execute(sql`RELEASE SAVEPOINT agent_idle_resume_claim`);

      return claim.ok
        ? { outcome: "claimed", assignmentId: claim.assignment?.id ?? null }
        : { outcome: "noop" };
    }

    return { outcome: "noop" };
  });
}

// ADR-108 (M40): idempotent agent hook_trip resume claim. The agent run is left
// NeedsInput|NeedsInputIdle through the response tx; the claim happens HERE, off
// the response path (the runner — not the response tx — owns the transition,
// mirroring runFlow for a flow run). Cap-safe via claimAgentResumeSlot (ADR-121
// INV-1): at cap a checkpointed run defers to the C3 admission gate instead of
// bypassing the agent pool cap. Called from BOTH the first-success path and the
// already-delivered retry so a process restart between the respondedAt commit and
// the original claim cannot strand the run. The post-claim crash window (Running,
// no live session yet) is recovered by the crash-reconcile sweep, as for any run.
function claimAndResumeAgentRun(runId: string, db: any): void {
  void (async () => {
    const claim = await claimAgentResumeSlot(db, runId);

    if (claim.outcome === "queued") {
      log.info(
        { runId },
        "agent hook_trip resume — agent pool at cap; deferred (resume_requested_at stamped, gate will admit)",
      );

      return;
    }

    if (claim.outcome === "noop") {
      log.debug(
        { runId },
        "agent hook_trip resume — run already advanced, no re-claim",
      );

      return;
    }

    const { startAgentSession } = await import("@/lib/agents/launch");

    await startAgentSession(runId, { db, assignmentId: claim.assignmentId });
  })().catch((err: unknown) =>
    log.error(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "agent hook_trip resume failed",
    ),
  );
}

// Wake a run after a budget raise (ADR-106 M39 Phase 5). The mechanism depends on
// run_kind + the PAUSED status, which the onBudgetBreach disposition chose:
// `escalate` left the run in NeedsInput (slot held); `terminate_restorable` in
// NeedsInputIdle (checkpointed, slot freed). Both kept acp_session_id, so the
// resume restores context via session/resume.
//   - agent  → CAS NeedsInput|NeedsInputIdle → Running, then respawn the session.
//   - flow + NeedsInput     → runFlow (it claims NeedsInput→Running itself).
//   - flow + NeedsInputIdle → resumeRun (respawn) + the resume-driver.
async function scheduleBudgetBreachResume(args: {
  db: any;
  executionHosts: ExecutionHosts;
  runId: string;
  runKind: string;
  stepId: string;
}): Promise<void> {
  const { db, executionHosts, runId, runKind, stepId } = args;

  if (runKind === "agent") {
    // ADR-121 (INV-1): cap-safe reclaim — at cap a checkpointed run defers to the
    // C3 admission gate instead of bypassing the agent pool cap.
    const claim = await claimAgentResumeSlot(db, runId);

    if (claim.outcome === "queued") {
      log.info(
        { runId },
        "agent budget-raise resume — agent pool at cap; deferred (resume_requested_at stamped, gate will admit)",
      );

      return;
    }

    if (claim.outcome === "noop") return;
    const { startAgentSession } = await import("@/lib/agents/launch");

    queueMicrotask(() => {
      void startAgentSession(runId, {
        db,
        assignmentId: claim.assignmentId,
      }).catch((err: unknown) =>
        log.error(
          { runId, err: err instanceof Error ? err.message : String(err) },
          "agent budget-raise resume failed",
        ),
      );
    });

    return;
  }

  // flow: the paused status decides the resume path.
  const [cur] = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));

  if (cur?.status === "NeedsInputIdle") {
    const { resumeRun } = await import("@/lib/runs/resume");
    const { scheduleResumedSessionDrive } =
      await import("@/lib/runs/resume-driver");
    const r = await resumeRun(runId, { db, executionHosts });

    if (r.ok) {
      scheduleResumedSessionDrive({
        runId,
        db,
        supervisorSessionId: r.newSupervisorSessionId,
        acpSessionId: r.acpSessionId,
        stepId,
        executionHosts,
        assignmentId: r.assignmentId,
      });
    }

    return;
  }

  // flow + NeedsInput (escalate): runFlow claims NeedsInput→Running.
  scheduleResume(runId);
}

// Stable comparison so semantically identical retry payloads are idempotent
// even when an HTTP client serializes object keys in a different order.
// Arrays retain order because their order is part of the response contract.
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`);

    return `{${entries.join(",")}}`;
  }

  return JSON.stringify(value);
}

function payloadsEqual(a: unknown, b: unknown): boolean {
  try {
    return stableJson(a) === stableJson(b);
  } catch {
    return false;
  }
}

type ReviewPreviewFingerprints = {
  reviewSourceFingerprint: string;
  reviewFeedbackFingerprint: string;
};

const REVIEW_REWORK_TRANSPORT_KEYS = new Set([
  "response",
  "confidence",
  "additionalNote",
  "reviewSourceFingerprint",
  "reviewFeedbackFingerprint",
]);

function requireReviewPreviewFingerprints(
  body: RespondInput["body"],
): ReviewPreviewFingerprints {
  const unexpectedKeys = Object.keys(body).filter(
    (key) => !REVIEW_REWORK_TRANSPORT_KEYS.has(key),
  );

  if (unexpectedKeys.length > 0) {
    throw new MaisterError(
      "CONFIG",
      `review rework request has unsupported transport fields: ${unexpectedKeys.join(", ")}`,
    );
  }

  const source = body.reviewSourceFingerprint;
  const feedback = body.reviewFeedbackFingerprint;
  const isFingerprint = (value: unknown): value is string =>
    typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);

  if (!isFingerprint(source) || !isFingerprint(feedback)) {
    throw new MaisterError(
      "PRECONDITION",
      "request changes requires fresh review-source and feedback preview fingerprints",
    );
  }

  return {
    reviewSourceFingerprint: source,
    reviewFeedbackFingerprint: feedback,
  };
}

function assignmentResponsePayload(
  hitlSchema: unknown,
  response: unknown,
): Record<string, unknown> {
  if (
    isConsensusResolutionSchema(hitlSchema) &&
    response &&
    typeof response === "object" &&
    !Array.isArray(response)
  ) {
    const r = response as Record<string, unknown>;

    return {
      response: {
        decision: r.decision,
        resolutionPresent:
          typeof r.resolution === "string" && r.resolution.length > 0,
      },
    };
  }

  return { response: response as Record<string, unknown> };
}

export type HitlActor =
  | {
      kind: "user";
      userId: string;
      label: string;
      preauthorizedProjectId?: string | null;
      personalTokenId?: string;
    }
  | {
      kind: "api_token";
      publicCredential?: import("@/lib/tokens/verify").PublicCredential;
      tokenId: string;
      projectId: string;
      label: string;
      ownerUserId?: string | null;
    };

export type RespondInput = {
  runId: string;
  hitlRequestId: string;
  // The route preserves raw top-level keys because Zod's default object parser
  // strips unknown fields before the kind-specific decision contract can reject
  // them. Direct service callers omit it and use the typed body keys instead.
  bodyKeys?: readonly string[];
  body: {
    optionId?: string;
    response?: unknown;
    // M17 ADR-054: responder self-reported confidence in [0,1].
    confidence?: unknown;
    // Cost-budget governance: the raised token ceiling for a budget_breach
    // raise (validated fail-closed at the sink). May also ride `response`.
    raiseTo?: unknown;
    // ADR-125: tolerant top-level alias for response.dropWorkspace on abandon.
    dropWorkspace?: unknown;
    // ADR-138: opaque, preview-issued values required only for a fresh Flow
    // review rework. They are transport-only and are never stored in the
    // canonical HITL response or input artifact.
    reviewSourceFingerprint?: unknown;
    reviewFeedbackFingerprint?: unknown;
    [key: string]: unknown;
  };
};

async function resolveAnswerAttribution(
  tx: Pick<Db, "execute">,
  actor: HitlActor,
  projectId: string | null,
  companyId?: string | null,
): Promise<HumanAnswerAttribution | null> {
  if (actor.kind !== "user") return null;
  if (!actor.personalTokenId)
    return { version: 1, answeredVia: "session", ownerUserId: actor.userId };
  const identity = await lockPersonalHumanAnswer(tx, actor.personalTokenId);

  if (
    identity.ownerUserId !== actor.userId ||
    (projectId
      ? !(await lockProjectWriteGrant(tx, projectId, actor.userId, [
          "answerHitl",
        ]))
      : !companyId)
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Current project and responder authority are required",
    );

  return identity;
}

type HandlerArgs = {
  db: any;
  hitlRow: any;
  runRow: any;
  bodyKeys: readonly string[];
  body: RespondInput["body"];
  runId: string;
  hitlRequestId: string;
  startedAt: number;
  actor: HitlActor;
  recordSuccessAudit?: (db: any, statusCode: number) => Promise<void>;
  onAcceptanceAuditCommitted?: () => void;
  retryStoredStructuredAnswer?: true;
  recovery?: RecoveryIdentity;
  // ADR-166: every host-bound command of the run goes through a client bound
  // to its execution assignment.
  executionHosts: ExecutionHosts;
};

type ResponseAssignmentClaim = {
  assignmentId: string;
  actorId: string;
} | null;

function retainCompanyPermissionConsent(
  actor: HitlActor,
  claim: ResponseAssignmentClaim,
): Readonly<{ version: 1; userId: string; actorId: string }> {
  if (actor.kind !== "user" || claim === null)
    throw new MaisterError(
      "UNAUTHORIZED",
      "Company permission requires its retained responding human assignment",
      { details: { reason: "company_permission_consent_missing" } },
    );

  return { version: 1, userId: actor.userId, actorId: claim.actorId };
}

async function claimAssignmentForResponse(args: {
  db: any;
  hitlRequestId: string;
  projectId: string | null;
  actor: HitlActor;
}): Promise<ResponseAssignmentClaim> {
  const [assignment] = await args.db
    .select()
    .from(assignments)
    .where(eq(assignments.hitlRequestId, args.hitlRequestId));

  if (!assignment) return null;

  const owner = humanWorkOwner(assignment);
  let actor: Awaited<ReturnType<typeof ensureUserActor>>;

  if (owner.projectId === null) {
    if (args.actor.kind !== "user")
      throw new MaisterError(
        "UNAUTHORIZED",
        "Company human work requires a current human responder",
      );
    actor = await ensureCompanyUserActor({
      db: args.db,
      companyId: owner.companyId,
      userId: args.actor.userId,
      label: args.actor.label,
    });
  } else {
    actor =
      args.actor.kind === "user"
        ? await ensureUserActor({
            db: args.db,
            projectId: owner.projectId,
            userId: args.actor.userId,
            label: args.actor.label,
          })
        : await ensureApiTokenActor({
            db: args.db,
            projectId: owner.projectId,
            tokenId: args.actor.tokenId,
            ownerUserId: args.actor.ownerUserId ?? null,
            label: args.actor.label,
          });
  }

  if (
    assignment.status === "claimed" &&
    assignment.assigneeActorId !== actor.id
  ) {
    throw new MaisterError(
      "CONFLICT",
      `assignment is claimed by another actor: assignmentId=${assignment.id}`,
    );
  }

  if (assignment.status === "open") {
    await claimAssignment({
      db: args.db,
      assignmentId: assignment.id,
      actorId: actor.id,
    });
  } else if (
    assignment.status !== "claimed" &&
    assignment.status !== "completed"
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `assignment is not respondable: assignmentId=${assignment.id} status=${assignment.status}`,
    );
  }

  return { assignmentId: assignment.id, actorId: actor.id };
}

async function completeResponseAssignment(
  db: any,
  claim: ResponseAssignmentClaim,
  payload: Record<string, unknown> = {},
): Promise<void> {
  if (claim === null) return;

  await completeAssignment({
    db,
    assignmentId: claim.assignmentId,
    actorId: claim.actorId,
    eventKind: "responded",
    payload,
  });
}

async function recordSuccessAuditInTransaction(
  args: HandlerArgs,
  statusCode: number,
): Promise<void> {
  if (!args.recordSuccessAudit) return;

  await args.db.transaction(async (tx: any) => {
    await args.recordSuccessAudit?.(tx, statusCode);
  });
}

// The answer reached the agent, so the dialog that waited on it runs again —
// only while it still waits on it: `NeedsInput` with no other request open. A
// stale retry of a delivered answer must not restart a turn that has moved on
// (`WaitingForUser`) or unblock the NEXT request's dialog.
async function markScratchPermissionDelivered(
  db: any,
  runRow: any,
  runId: string,
  // The delivered request's session: only ITS other open requests hold the
  // dialog. An earlier session's row is held by no live session.
  hostSessionId: string,
): Promise<void> {
  if (runRow.runKind !== "scratch") return;

  const now = new Date();
  const resumed = await db
    .update(scratchRuns)
    .set({ dialogStatus: "Running", updatedAt: now })
    .where(
      and(
        eq(scratchRuns.runId, runId),
        eq(scratchRuns.dialogStatus, "NeedsInput"),
        notExists(
          db
            .select({ id: hitlRequests.id })
            .from(hitlRequests)
            .where(
              and(
                eq(hitlRequests.runId, runId),
                eq(hitlRequests.kind, "permission"),
                isNull(hitlRequests.respondedAt),
                isNull(hitlRequests.supersededAt),
                sql`${hitlRequests.schema}->>'supervisorSessionId' = ${hostSessionId}`,
              ),
            ),
        ),
      ),
    )
    .returning({ runId: scratchRuns.runId });

  if (resumed.length === 0) return;
  await db
    .update(runs)
    .set({ status: "Running" })
    .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInput")));
}

// Closed before anyone answered it (its session ended, or a resume retired
// it): nothing was delivered, and nothing can be now.
function closedUnansweredRefusal(): MaisterError {
  return new MaisterError("CONFLICT", "hitl request is no longer pending", {
    details: { reason: "not_awaiting_input" },
  });
}

// The refusal an answer earns when its request closed without the answer
// reaching the agent — the same bodies the live 409/410 arms answer.
function closedAnswerRefusal(reason: HitlClosedReason): NextResponse {
  if (reason === "permission_not_pending")
    return NextResponse.json(
      {
        code: "HITL_TIMEOUT",
        message: "This request is no longer pending; the run has moved on.",
        details: { reason: "permission_not_pending" },
      },
      { status: 410 },
    );
  if (reason === "delivery_rejected")
    return NextResponse.json(
      {
        code: "HITL_TIMEOUT",
        message:
          "The checkpointed permission could not accept your answer. Relaunch the run.",
        details: { reason: "permission_delivery_rejected" },
        terminal: true,
      },
      { status: 410 },
    );
  if (reason === "session_ended")
    return NextResponse.json(
      {
        code: "CONFLICT",
        message:
          "The agent session ended before your answer arrived, so it was not delivered.",
        details: { reason: "session_ended" },
      },
      { status: 409 },
    );

  return NextResponse.json(
    {
      code: "CONFLICT",
      message: "This request is no longer pending; the run has moved on.",
      details: { reason: "not_awaiting_input" },
    },
    { status: 409 },
  );
}

// ADR-141: a branch-sync AI-resolver run parks in NeedsInput on a resolver
// permission_request; the respond path (NOT the driver) owns NeedsInput → Running
// and re-stamps `agent_running_since` so the Task-11 active-time cap measures only
// continuous Running time. Guarded on an active `agent_running` sync attempt, so it
// is a no-op for every non-resolver run.
async function markSyncResolverPermissionDelivered(
  db: any,
  runId: string,
): Promise<void> {
  const now = new Date();
  const stamped = await db
    .update(runSyncAttempts)
    .set({ agentRunningSince: now, updatedAt: now })
    .where(
      and(
        eq(runSyncAttempts.runId, runId),
        eq(runSyncAttempts.phase, "agent_running"),
      ),
    )
    .returning({ id: runSyncAttempts.id });

  if (stamped.length === 0) return;

  await db
    .update(runs)
    .set({ status: "Running", keepaliveUntil: null, checkpointAt: null })
    .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInput")));
}

// ADR-177 amendment 2026-09-26 (D-G2): the incarnation states whose session
// can never answer a deferred again — the crash boundary owns their run.
const DEAD_INCARNATION_STATES: ReadonlySet<string> = new Set([
  "exited",
  "crashed",
  "lost",
  "deleted",
]);

// The state of the incarnation a permission was raised on: the flow prompt's
// own incarnation when the row names it, else the newest incarnation of the
// host session the row was addressed to. Null when neither is known.
async function permissionIncarnationState(
  tx: any,
  runId: string,
  hitlSchema: unknown,
): Promise<string | null> {
  const schema = (hitlSchema ?? {}) as {
    supervisorSessionId?: unknown;
    flowPrompt?: { incarnationId?: unknown };
  };
  const incarnationId = schema.flowPrompt?.incarnationId;

  if (typeof incarnationId === "string") {
    const [row] = await tx
      .select({ state: runSessionIncarnations.state })
      .from(runSessionIncarnations)
      .where(
        and(
          eq(runSessionIncarnations.id, incarnationId),
          eq(runSessionIncarnations.runId, runId),
        ),
      );

    if (row) return row.state;
  }
  if (typeof schema.supervisorSessionId !== "string") return null;
  const [row] = await tx
    .select({ state: runSessionIncarnations.state })
    .from(runSessionIncarnations)
    .where(
      and(
        eq(runSessionIncarnations.runId, runId),
        eq(runSessionIncarnations.hostSessionId, schema.supervisorSessionId),
      ),
    )
    .orderBy(desc(runSessionIncarnations.createdAt))
    .limit(1);

  return row?.state ?? null;
}

// `prepared`/`client`: the `session.input` command queued in the Phase-1 tx
// (ADR-166 D5) for the live NeedsInput case — null when the run is idle (the
// resume path re-issues the intent) or when nothing is left to deliver.
// A host replay (the same command id re-sent after an unknown outcome) means an
// earlier attempt already reached the agent: flag it beside the stored choice,
// which stays exactly what was claimed.
function withDeliveryReplayed(
  stored: unknown,
  optionId: string,
): Record<string, unknown> {
  const prior = (stored ?? {}) as Record<string, unknown>;
  const audit = (prior._audit ?? {}) as Record<string, unknown>;

  return { ...prior, optionId, _audit: { ...audit, deliveryReplayed: true } };
}

type PermissionClaim =
  | {
      kind: "claimed";
      runStatus: string;
      prepared: PreparedInput | null;
      client: BoundClient | null;
    }
  | { kind: "already-delivered"; runStatus: string }
  | { kind: "closed-undelivered"; reason: HitlClosedReason }
  | {
      kind: "noop-idempotent";
      runStatus: string;
      prepared: PreparedInput | null;
      client: BoundClient | null;
    };

async function handlePermissionResponse(
  args: HandlerArgs,
): Promise<NextResponse> {
  const { db, hitlRow, runRow, body, runId, hitlRequestId, startedAt } = args;
  const optionId = body.optionId;

  if (typeof optionId !== "string" || optionId.length === 0) {
    throw new MaisterError(
      "CONFIG",
      "optionId is required for kind=permission",
    );
  }

  const schema = hitlRow.schema as {
    requestId: string;
    supervisorSessionId: string;
    options?: Array<{ optionId: string }>;
  };

  if (
    typeof schema?.requestId !== "string" ||
    schema.requestId.length === 0 ||
    typeof schema?.supervisorSessionId !== "string" ||
    schema.supervisorSessionId.length === 0
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "permission HITL row is missing supervisor handles (requestId/supervisorSessionId)",
    );
  }

  if (Array.isArray(schema.options)) {
    const valid = schema.options.some((o) => o.optionId === optionId);

    if (!valid) {
      throw new MaisterError(
        "CONFIG",
        `optionId ${optionId} not in declared options`,
      );
    }
  }

  // A permission whose answer already rides an AUTHORIZED resume is no longer
  // answerable: the resume carries `optionId` in the next prompt instead of a
  // session.input, and `responded_at` deliberately stays NULL so the later
  // result/continuation handoff can still find this row through
  // `lockNodePermissionSource`. The row therefore keeps LOOKING actionable, and
  // every resubmit used to die deep inside `lockPermissionSource` as an
  // unexplained `permission_attempt_generation`. Refuse by name, and BEFORE the
  // assignment claim below, so a refused request leaves no trace. The question
  // is about THIS row: the resumed session can raise a fresh permission while
  // the resume that carried the previous answer is still pending, and that one
  // is answerable.
  if (
    runRow.runKind === "flow" &&
    (await hasFlowPermissionResume(db, runId, hitlRequestId))
  ) {
    throw new MaisterError(
      "CONFLICT",
      "this permission answer is already being delivered by a resume",
      {
        details: {
          reason: "permission_resume_in_flight",
          runId,
          hitlRequestId,
        },
      },
    );
  }

  // A closed row answers why before the assignment claim: the closers cancel
  // the assignment, whose refusal would hide the reason. Both states are
  // final, so the unlocked read is enough; Phase 1 re-reads them.
  if (hitlRow.respondedAt) {
    const closedBefore = closedAnswerReason(hitlRow.response);

    if (closedBefore) return closedAnswerRefusal(closedBefore);
    if (hitlRow.response === null) throw closedUnansweredRefusal();
  }
  const assignmentInput = {
    db,
    hitlRequestId,
    projectId: runRow.projectId,
    actor: args.actor,
  };
  const projectScratch =
    runRow.runKind === "scratch" && typeof runRow.projectId === "string";
  const claimUnderLock = projectScratch || args.recovery || hitlRow.acceptedId;
  let assignmentClaim = claimUnderLock
    ? null
    : await claimAssignmentForResponse(assignmentInput);

  // Phase 1: claim the row with a row-level lock. Two semantics co-exist:
  //   1. unclaimed → CAS the response with our optionId
  //   2. claimed with same optionId → idempotent retry; no UPDATE needed
  //   3. claimed with a different optionId → 409 conflicting choice
  //   4. respondedAt already set → 409 already delivered
  // Returns a tag describing which branch fired so the caller can
  // distinguish "we own the deferred and must deliver" from
  // "another request already finished — return 200 idempotently".

  const claim: PermissionClaim = await db.transaction(async (tx: any) => {
    if (projectScratch) {
      await lockScratchRunRows(tx, runId);
      const actor = args.actor;

      if (actor.kind === "user")
        await authorizeProjectScratchRun(
          tx,
          runId,
          actor.userId,
          "answerHitl",
          { authMode: actor.personalTokenId ? "user" : "session" },
        );
      else
        await assertScratchRunVisibleForActor(
          tx,
          runId,
          actor.ownerUserId ?? null,
        );
    }
    const runQuery = tx.select().from(runs).where(eq(runs.id, runId));
    const lockedRunRows = await (projectScratch
      ? runQuery
      : runQuery.for("update"));
    const lockedHitl = await lockHitlRow(tx, hitlRequestId);
    const lockedRun = lockedRunRows[0];

    if (!lockedHitl || !lockedRun) {
      throw new MaisterError("PRECONDITION", "row vanished mid-transaction");
    }
    if (typeof lockedRun.companyId === "string") {
      if (args.actor.kind !== "user")
        throw new MaisterError(
          "UNAUTHORIZED",
          "Company human consent requires a current human responder",
        );
      await authorizeCompanyHitlResponder(
        tx,
        args.actor.userId,
        runId,
        lockedRun.companyId,
      );
    }
    if (lockedHitl.supersededAt)
      throw new MaisterError(
        "CONFLICT",
        "permission was superseded by a checkpoint pause",
        { details: { reason: "not_awaiting_input" } },
      );
    // Closed, but its answer never reached the agent: refuse with why. Before
    // the terminal check — most boundaries that close a row end the run too.
    const closed = lockedHitl.respondedAt
      ? closedAnswerReason(lockedHitl.response)
      : null;

    if (closed) return { kind: "closed-undelivered", reason: closed } as const;
    if (TERMINAL_RUN_STATUS.has(lockedRun.status)) {
      throw new MaisterError(
        "CONFLICT",
        `run is terminal (${lockedRun.status}); cannot respond`,
        { details: { reason: "not_awaiting_input" } },
      );
    }
    // Before anything is stored: a refused answer leaves no trace.
    if (
      lockedRun.runKind === "scratch" &&
      lockedRun.projectId === null &&
      lockedRun.status === "NeedsInputIdle"
    ) {
      const [scratch] = await tx
        .select({
          createdByUserId: scratchRuns.createdByUserId,
          localPackageId: scratchRuns.localPackageId,
        })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, runId));

      await assertParkedAssistantAnswerable(
        scratch ?? { createdByUserId: null, localPackageId: null },
        args.actor.kind === "user" ? args.actor.userId : null,
        tx,
      );
    }
    if (args.recovery)
      await authorizeStoredRecovery(tx, lockedRun, lockedHitl, args.recovery);
    else if (lockedHitl.response?.optionId === optionId)
      await authorizePendingReplay(
        tx,
        lockedRun,
        lockedHitl,
        hitlRow,
        args.actor,
      );
    if (claimUnderLock)
      assignmentClaim = await claimAssignmentForResponse({
        ...assignmentInput,
        db: tx,
      });
    if (lockedHitl.respondedAt) {
      if (lockedHitl.response === null) throw closedUnansweredRefusal();
      const stored = (lockedHitl.response ?? {}) as { optionId?: string };

      if (stored.optionId === optionId) {
        return {
          kind: "already-delivered",
          runStatus: lockedRun.status as string,
        } as const;
      }
      throw new MaisterError("CONFLICT", "hitl request already delivered", {
        details: { reason: "already_delivered" },
      });
    }
    const stored = lockedHitl.response as { optionId?: string } | null;

    if (stored && stored.optionId && stored.optionId !== optionId) {
      throw new MaisterError(
        "CONFLICT",
        `permission already claimed with optionId="${stored.optionId}"; refusing to overwrite with "${optionId}"`,
        { details: { reason: "option_mismatch" } },
      );
    }
    // Queue the delivery command inside this claim tx (D5 ordering): the row
    // commits with the response and is delivered in Phase 2. An idle run has
    // no live session to address — its resume re-issues the intent instead.
    const prepareDelivery = async () => {
      if (lockedRun.status !== "NeedsInput") return null;
      await assertFlowPermissionDelivery(tx, lockedHitl.schema ?? {});
      const deliverySchema = lockedHitl.schema as typeof schema;
      const client = await args.executionHosts.forRun(runId);

      if (
        args.recovery ||
        (lockedHitl.deliveryCommandId &&
          args.actor.kind === "api_token" &&
          args.actor.publicCredential === "P")
      ) {
        await assertAgentPermissionDelivery(tx, deliverySchema);
        const prepared = await client.reattachPermissionInput(
          tx,
          lockedHitl.deliveryCommandId,
          deliverySchema.supervisorSessionId,
          {
            kind: "permission",
            action: "select",
            requestId: deliverySchema.requestId,
            optionId,
          },
        );

        return { client, prepared };
      }
      const prepared =
        (await prepareFlowPermissionResponse(tx, client, hitlRequestId)) ??
        (await prepareAgentPermissionResponse(tx, client, hitlRequestId)) ??
        (await client.prepareInput(tx, deliverySchema.supervisorSessionId, {
          kind: "permission",
          action: "select",
          requestId: deliverySchema.requestId,
          optionId,
        }));

      return { client, prepared };
    };

    if (stored && stored.optionId === optionId) {
      await beginDeliveryRetry(tx, lockedHitl);
      const delivery = await prepareDelivery();

      return {
        kind: "noop-idempotent",
        runStatus: lockedRun.status as string,
        prepared: delivery?.prepared ?? null,
        client: delivery?.client ?? null,
      } as const;
    }

    // Fresh claim: accept ONLY when the run is genuinely awaiting it
    // (NeedsInput / NeedsInputIdle). A `!terminal` deny-list alone would admit
    // any future non-terminal status (e.g. HumanWorking) into delivery; this
    // explicit allow-list mirrors the form path and closes that hole.
    if (!PENDING_HITL_RUN_STATUS.has(lockedRun.status)) {
      throw new MaisterError(
        "CONFLICT",
        `run is not awaiting this response (status=${lockedRun.status}); cannot respond`,
        { details: { reason: "not_awaiting_input" } },
      );
    }

    const companyConsent = isCompanyFlowResource(lockedRun)
      ? retainCompanyPermissionConsent(args.actor, assignmentClaim)
      : null;
    const receipt = acceptedAnswer();

    await tx
      .update(hitlRequests)
      .set({
        ...receipt,
        answerAttribution: await resolveAnswerAttribution(
          tx,
          args.actor,
          lockedRun.projectId,
          lockedRun.companyId,
        ),
        response: {
          optionId,
          ...(companyConsent ? { _audit: { companyConsent } } : {}),
        },
      })
      .where(
        and(
          eq(hitlRequests.id, hitlRequestId),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.response),
        ),
      );

    const delivery = await prepareDelivery();

    if (delivery?.prepared.commandId)
      await tx
        .update(hitlRequests)
        .set({ deliveryCommandId: delivery.prepared.commandId })
        .where(eq(hitlRequests.id, hitlRequestId));
    await recordApiAnswer(
      tx,
      hitlRequestId,
      args.actor,
      receipt.answerAcceptedAt,
      { optionId },
    );

    return {
      kind: "claimed",
      runStatus: lockedRun.status as string,
      prepared: delivery?.prepared ?? null,
      client: delivery?.client ?? null,
    } as const;
  });

  if (claim.kind === "closed-undelivered") {
    log.info(
      {
        runId,
        hitlRequestId,
        kind: "permission",
        phase: "closed-undelivered",
        closedReason: claim.reason,
        latencyMs: Date.now() - startedAt,
      },
      "permission answer closed without delivery — refusing the retry",
    );

    return closedAnswerRefusal(claim.reason);
  }

  if (claim.kind === "already-delivered") {
    // Self-heal a crash between the respondedAt marker and the scratch
    // status flip below: a process death after `respondedAt` committed but
    // before `markScratchPermissionDelivered` would otherwise strand a scratch
    // run (HITL delivered, dialogStatus never advanced). Idempotent — no-op for
    // flow runs and for an already-Running scratch run.
    await db.transaction(async (tx: any) => {
      await markScratchPermissionDelivered(
        tx,
        runRow,
        runId,
        schema.supervisorSessionId,
      );
      await markSyncResolverPermissionDelivered(tx, runId);
      await completeResponseAssignment(tx, assignmentClaim, { optionId });
      await args.recordSuccessAudit?.(tx, 200);
    });

    log.info(
      {
        runId,
        hitlRequestId,
        kind: "permission",
        phase: "already-delivered",
        latencyMs: Date.now() - startedAt,
      },
      "permission already delivered (idempotent retry)",
    );

    return NextResponse.json(
      { ok: true, runStatus: "NeedsInput" },
      { status: 200 },
    );
  }

  // ADR-180 D14: ONE resume path, two callers. The race-window branch
  // below answers the same question as the idle branch — "park and
  // resume" — so it calls this rather than growing a second path that
  // would drift.
  const runIdleResume = async (): Promise<NextResponse> => {
    const { resumeRun } = await import("@/lib/runs/resume");
    const { scheduleResumedSessionDrive } =
      await import("@/lib/runs/resume-driver");
    const r = await resumeRun(runId, {
      db,
      executionHosts: args.executionHosts,
      ...(args.recordSuccessAudit
        ? {
            recordSuccessAudit: async (tx: any) => {
              await args.recordSuccessAudit?.(tx, 202);
            },
          }
        : {}),
    });

    if (r.ok) {
      // M8 review finding #2: schedule the actual driver. Until
      // this lands, returning 202 here was a lie — the supervisor
      // session existed but no one read its stream, sent it a prompt,
      // or auto-delivered the stored intent.
      const driveId = scheduleResumedSessionDrive({
        runId,
        db,
        supervisorSessionId: r.newSupervisorSessionId,
        acpSessionId: r.acpSessionId,
        stepId: hitlRow.stepId,
        executionHosts: args.executionHosts,
        assignmentId: r.assignmentId,
      });

      log.info(
        {
          runId,
          hitlRequestId,
          branch: "idle",
          phase: "resume-authorized",
          newSupervisorSessionId: r.newSupervisorSessionId,
          driveId,
          latencyMs: Date.now() - startedAt,
        },
        "permission resume authorized; driver scheduled",
      );

      return NextResponse.json(
        {
          ok: true,
          runStatus: r.runStatus,
          state: "resume-in-progress",
        },
        { status: 202 },
      );
    }

    // M8 review finding #3: claim race lost is NOT a terminal
    // failure — another /respond invocation owns the resume. Return
    // 202 so the operator UI keeps showing "resume in progress" and
    // the next idempotent retry (after auto-deliver completes) hits
    // the already-delivered path and gets 200.
    if (r.code === "CLAIM_RACE") {
      log.info(
        {
          runId,
          hitlRequestId,
          branch: "idle",
          phase: "claim-race",
          latencyMs: Date.now() - startedAt,
        },
        "concurrent resume in progress — returning 202",
      );

      await recordSuccessAuditInTransaction(args, 202);

      return NextResponse.json(
        {
          ok: true,
          runStatus: "NeedsInput",
          state: "resume-in-progress",
        },
        { status: 202 },
      );
    }

    // ADR-121 (T14, G4): the flow pool is at cap — resumeRun deferred the resume
    // (stamped resume_requested_at). The response is stored; the unified admission
    // gate (C3) admits this run cap-safely on the next freed slot. Return 202 so
    // the UI keeps "resume in progress" exactly as for the spawned path.
    if (r.code === "QUEUED") {
      log.info(
        {
          runId,
          hitlRequestId,
          branch: "idle",
          phase: "resume-queued",
          latencyMs: Date.now() - startedAt,
        },
        "permission stored; flow pool at cap — resume queued for the next free slot",
      );

      await recordSuccessAuditInTransaction(args, 202);

      return NextResponse.json(
        {
          ok: true,
          runStatus: "NeedsInputIdle",
          state: "resume-in-progress",
        },
        { status: 202 },
      );
    }

    if (r.retryable) {
      log.warn(
        {
          runId,
          hitlRequestId,
          branch: "idle",
          phase: "resume-retryable",
          code: r.code,
          details: { reason: "delivery_unavailable" },
          latencyMs: Date.now() - startedAt,
        },
        "resume spawn failed — caller may retry",
      );

      return NextResponse.json(
        {
          code: r.code,
          message:
            "Your answer is saved; delivery is pending. Retry delivery to send it.",
          details: { reason: "delivery_unavailable" },
          terminal: false,
        },
        { status: 503 },
      );
    }

    log.warn(
      {
        runId,
        hitlRequestId,
        branch: "idle",
        phase: "resume-terminal",
        code: r.code,
        latencyMs: Date.now() - startedAt,
      },
      "resume spawn failed terminally — run transitioned to Failed",
    );
    await systemCloseActiveAssignmentsForRun({
      db,
      runId,
      reason: `permission resume failed terminally: ${r.code}`,
    });

    return NextResponse.json(
      {
        code: r.code,
        message: r.message,
        ...(r.code === "HITL_TIMEOUT"
          ? { details: { reason: "permission_delivery_rejected" } }
          : {}),
        terminal: true,
      },
      { status: 410 },
    );
  };

  // The agent idle wake is its own claim (agent pool cap, its own resume
  // evidence, `startAgentSession`). An agent run must never take the flow
  // resume: it requires a `workspaces` row a `none` / `repo_read` agent does
  // not have, and would fail the run terminally on an answered permission.
  const runAgentIdleResume = async (): Promise<NextResponse> => {
    let placementHost: Awaited<ReturnType<typeof resolveRunPlacementHost>>;

    try {
      placementHost = await resolveRunPlacementHost(db, runId, {
        transport: args.executionHosts.transport,
      });
      await reconcileAgentPermissionResume(
        db,
        runId,
        args.executionHosts.transport,
      );
    } catch (err) {
      if (!isMaisterError(err) || err.code !== "EXECUTOR_UNAVAILABLE")
        throw err;
      await markDeliveryFailure(
        db,
        hitlRequestId,
        deliveryUnavailableReason(err),
      );
      log.warn(
        {
          runId,
          hitlRequestId,
          branch: "agent-idle",
          phase: "resume-retryable",
          details: { reason: deliveryUnavailableReason(err) },
          latencyMs: Date.now() - startedAt,
        },
        "agent idle permission resume unavailable",
      );

      return NextResponse.json(
        {
          code: "EXECUTOR_UNAVAILABLE",
          message:
            "Your answer is saved; delivery is pending. Retry delivery to send it.",
          details: { reason: deliveryUnavailableReason(err) },
          terminal: false,
        },
        { status: 503 },
      );
    }

    // ADR-121 (T14, G4): cap-gate the agent idle-resume claim atomically (closes
    // the D2 over-cap bypass on the agent pool too). Under the scheduler lock,
    // count the agent pool; if at cap, DEFER — stamp resume_requested_at (the C3
    // FIFO key) and leave the run NeedsInputIdle for the gate to admit on a freed
    // slot. NeedsInputIdle is not counted; the claim flips it to Running
    // (counted), so live < cap before ⇒ live + 1 ≤ cap after.
    const claimed = await db.transaction(async (tx: any) => {
      await takeSchedulerLock(tx);
      const live = await countLiveRuns(tx, "agent");

      if (live >= (await effectivePoolCap(tx, "agent")).cap) {
        await tx
          .update(runs)
          .set({
            resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
          })
          .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
        await args.recordSuccessAudit?.(tx, 202);

        return "queued" as const;
      }

      // ADR-166 D3: the idle wake is a new driver generation, minted inside
      // this claim; startAgentSession binds to it.
      const claim = await claimAgentIdleResumeInTransaction(tx, runId, {
        placement: { host: placementHost },
        recordSuccessAudit: async (t: any) => {
          await args.recordSuccessAudit?.(t, 202);
        },
      });

      return claim.ok
        ? { assignmentId: claim.assignment?.id ?? null }
        : claim.reason === "pending-evidence"
          ? ("pending" as const)
          : (false as const);
    });

    if (claimed === "queued" || claimed === "pending") {
      log.info(
        {
          runId,
          hitlRequestId,
          branch: "agent-idle",
          phase: "resume-queued",
          reason: claimed === "queued" ? "capacity" : "source-evidence",
          latencyMs: Date.now() - startedAt,
        },
        "permission stored; agent resume awaits its normal claim",
      );

      return NextResponse.json(
        {
          ok: true,
          runStatus: "NeedsInputIdle",
          state: "resume-in-progress",
        },
        { status: 202 },
      );
    }

    if (!claimed) {
      log.info(
        {
          runId,
          hitlRequestId,
          branch: "agent-idle",
          phase: "claim-race",
          latencyMs: Date.now() - startedAt,
        },
        "concurrent agent resume in progress — returning 202",
      );

      await recordSuccessAuditInTransaction(args, 202);

      return NextResponse.json(
        {
          ok: true,
          runStatus: "Running",
          state: "resume-in-progress",
        },
        { status: 202 },
      );
    }

    const { startAgentSession } = await import("@/lib/agents/launch");

    queueMicrotask(() => {
      void startAgentSession(runId, {
        db,
        assignmentId: claimed.assignmentId,
      }).catch((err: unknown) => {
        log.error(
          {
            runId,
            hitlRequestId,
            err: err instanceof Error ? err.message : String(err),
          },
          "agent idle permission resume failed",
        );
      });
    });

    log.info(
      {
        runId,
        hitlRequestId,
        branch: "agent-idle",
        phase: "resume-scheduled",
        latencyMs: Date.now() - startedAt,
      },
      "permission stored; agent resume scheduled — auto-deliver async",
    );

    return NextResponse.json(
      {
        ok: true,
        runStatus: "Running",
        state: "resume-in-progress",
      },
      { status: 202 },
    );
  };

  // A scratch run parked by the host's permission cap (dialog still
  // `NeedsInput`). The flow-shaped `resumeRun` cannot drive it (no node, no
  // flow pool claim, no permission delivery to a dialog), so it has its own
  // claim — the one the freed-slot gate also uses — then respawns the session
  // with `session/resume` and re-prompts the interrupted turn; the scratch
  // permission handler answers the re-raised request from the stored row.
  const runScratchIdleResume = async (): Promise<NextResponse> => {
    const { claimScratchIdleResume, driveScratchIdleResume } =
      await import("@/lib/scratch-runs/idle-resume");
    // Whether Phase 1 stored this request's answer, or found it already stored.
    const storedHere = claim.kind === "claimed";
    const retryable = (err: unknown): NextResponse => {
      log.warn(
        {
          runId,
          hitlRequestId,
          branch: "scratch-idle",
          phase: "resume-retryable",
          code: isMaisterError(err) ? err.code : "UNKNOWN",
          details: { reason: "delivery_unavailable" },
          latencyMs: Date.now() - startedAt,
        },
        "scratch idle permission resume unavailable",
      );

      return NextResponse.json(
        {
          code: "EXECUTOR_UNAVAILABLE",
          message:
            "Your answer is saved; delivery is pending. Retry delivery to send it.",
          details: { reason: "delivery_unavailable" },
          terminal: false,
        },
        { status: 503 },
      );
    };
    let placementHost: Awaited<ReturnType<typeof resolveRunPlacementHost>>;

    try {
      placementHost = await resolveRunPlacementHost(db, runId, {
        transport: args.executionHosts.transport,
      });
    } catch (err) {
      if (!isMaisterError(err) || err.code !== "EXECUTOR_UNAVAILABLE")
        throw err;

      return retryable(err);
    }
    const claimed = await db.transaction(async (tx: any) => {
      await takeSchedulerLock(tx);
      // Every entry into an assistant resume passes the ADR-097 gate here —
      // the checkpointed-session arm too, whose answer was stored while the run
      // still looked live. Only a parked run: one another admission already
      // moved is that admission's, and the claim below answers the race.
      const [parked] =
        runRow.projectId === null
          ? await tx
              .select({ status: runs.status })
              .from(runs)
              .where(eq(runs.id, runId))
              .for("update")
          : [];

      if (parked?.status === "NeedsInputIdle") {
        const [scratch] = await tx
          .select({
            createdByUserId: scratchRuns.createdByUserId,
            localPackageId: scratchRuns.localPackageId,
          })
          .from(scratchRuns)
          .where(eq(scratchRuns.runId, runId));

        try {
          await assertParkedAssistantAnswerable(
            scratch ?? { createdByUserId: null, localPackageId: null },
            args.actor.kind === "user" ? args.actor.userId : null,
            tx,
          );
        } catch (err) {
          if (!isMaisterError(err)) throw err;
          // A refused answer this request stored is withdrawn, so nothing
          // resumes on it later and its owner can answer afresh. An identical
          // answer already stored belongs to whoever gave it.
          if (storedHere)
            await tx
              .update(hitlRequests)
              .set({ response: null })
              .where(
                and(
                  eq(hitlRequests.id, hitlRequestId),
                  isNull(hitlRequests.respondedAt),
                ),
              );
          log.warn(
            { runId, hitlRequestId, code: err.code, withdrawn: storedHere },
            "[FIX:assistant-resume-gate] scratch assistant resume refused",
          );

          return { outcome: "refused", error: err } as const;
        }
      }
      const claim = await claimScratchIdleResume(tx, runId, {
        host: placementHost,
      });

      // A claimed resume's 202 is audited with the respawn it depends on; a
      // refused one (`not_locked`) answers 409 and records no success.
      if (claim.outcome === "queued" || claim.outcome === "noop")
        await args.recordSuccessAudit?.(tx, 202);

      return claim;
    });

    if (claimed.outcome === "refused") throw claimed.error;
    if (claimed.outcome === "not_locked")
      throw new MaisterError(
        "CONFLICT",
        "edit-lock not held — reopen the package editor to continue",
        { details: { reason: "edit_lock_not_held" } },
      );
    if (claimed.outcome !== "claimed") {
      log.info(
        {
          runId,
          hitlRequestId,
          branch: "scratch-idle",
          phase: claimed.outcome === "queued" ? "resume-queued" : "claim-race",
          latencyMs: Date.now() - startedAt,
        },
        claimed.outcome === "queued"
          ? "permission stored; scratch resume awaits a free slot"
          : "concurrent scratch resume in progress — returning 202",
      );

      return NextResponse.json(
        {
          ok: true,
          runStatus:
            claimed.outcome === "queued" ? "NeedsInputIdle" : "Running",
          state: "resume-in-progress",
        },
        { status: 202 },
      );
    }
    try {
      await driveScratchIdleResume({
        db,
        hosts: args.executionHosts,
        runId,
        assignmentId: claimed.assignmentId,
        observed: claimed.observed,
        recordSuccessAudit: async (tx: any) => {
          await args.recordSuccessAudit?.(tx, 202);
        },
      });
    } catch (err) {
      if (isFencedError(err)) throw err;
      if (isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE")
        return retryable(err);
      throw err;
    }
    log.info(
      {
        runId,
        hitlRequestId,
        branch: "scratch-idle",
        phase: "resume-scheduled",
        latencyMs: Date.now() - startedAt,
      },
      "permission stored; scratch session resumed — auto-deliver async",
    );

    return NextResponse.json(
      { ok: true, runStatus: "Running", state: "resume-in-progress" },
      { status: 202 },
    );
  };

  const runIdleResumeForKind = (): Promise<NextResponse> =>
    runRow.runKind === "agent"
      ? runAgentIdleResume()
      : runRow.runKind === "scratch"
        ? runScratchIdleResume()
        : runIdleResume();

  // M8 T10 / D8: NeedsInputIdle branch. The intent is now in
  // hitl_requests.response (Phase 1). There is no live supervisor
  // session to deliverPermission to — we trigger a respawn via
  // resumeRun and return 202. The runner-agent's permission_request
  // handler (T11) will auto-deliver the stored intent against the new
  // requestId once the resumed session re-issues the permission.
  if (claim.runStatus === "NeedsInputIdle") return runIdleResumeForKind();

  // Phase 2: deliver the queued `session.input` command, then mark respondedAt.
  // `delivered` distinguishes a supervisor-side delivery FAILURE (deferred still
  // live → must be released, see catch) from a post-delivery DB failure (deferred
  // already resolved → must NOT be cancelled).
  let delivered = false;
  const { prepared, client } = claim;

  if (!prepared || !client) {
    throw new MaisterError(
      "PRECONDITION",
      `run is not awaiting this response (status=${claim.runStatus}); no delivery command was queued`,
    );
  }

  try {
    // The marker + scratch dialog flip + assignment completion + audit ride the
    // command's ack transaction (one atomic unit with the `succeeded` row), so
    // the durable success state cannot commit without its token audit.
    await prepared.deliver({
      onAck: async (tx: any, delivery) => {
        delivered = true;
        const currentHitl = await lockHitlRow(tx, hitlRequestId);
        const stamped = await tx
          .update(hitlRequests)
          .set({
            respondedAt: new Date(),
            ...(delivery.replayed
              ? {
                  response: withDeliveryReplayed(
                    currentHitl?.response,
                    optionId,
                  ),
                }
              : {}),
          })
          .where(
            and(
              eq(hitlRequests.id, hitlRequestId),
              isNull(hitlRequests.respondedAt),
            ),
          )
          .returning({ id: hitlRequests.id });

        await completeFlowPermissionDelivery(
          tx,
          hitlRequestId,
          prepared.commandId,
        );
        await completeAgentPermissionDelivery(
          tx,
          hitlRequestId,
          prepared.commandId,
        );
        await markScratchPermissionDelivered(
          tx,
          runRow,
          runId,
          schema.supervisorSessionId,
        );
        await markSyncResolverPermissionDelivered(tx, runId);
        await completeResponseAssignment(tx, assignmentClaim, { optionId });
        await args.recordSuccessAudit?.(tx, 200);

        // ADR-097: a project-less local-package assistant run has no project to
        // attribute this webhook to (webhook_events.project_id is NOT NULL and
        // consumers are project-scoped) — skip it.
        if (stamped.length > 0 && runRow.projectId) {
          await emitWebhookEvent({
            db: tx,
            type: "hitl.responded",
            projectId: runRow.projectId,
            runId,
            data: { hitlRequestId, kind: hitlRow.kind, via: "user" },
          });
        }
      },
    });

    log.info(
      {
        runId,
        hitlRequestId,
        kind: "permission",
        phase: "delivered",
        supervisorAck: true,
        idempotent: claim.kind === "noop-idempotent",
        latencyMs: Date.now() - startedAt,
      },
      "permission delivered",
    );

    return NextResponse.json({ ok: true, state: "delivered" }, { status: 200 });
  } catch (err) {
    // ADR-166 driver yield rule: a fenced delivery means another driver
    // generation owns this run (a resume raced the response) — write nothing,
    // release nothing; the stored intent is auto-delivered by that driver.
    if (isFencedError(err)) {
      log.warn(
        {
          runId,
          hitlRequestId,
          kind: "permission",
          phase: "fenced",
          assignmentId: client.assignment.id,
          assignmentEpoch: client.assignment.epoch,
          latencyMs: Date.now() - startedAt,
        },
        "permission delivery fenced — another driver owns the run",
      );

      throw err;
    }

    if (
      isMaisterError(err) &&
      err.code === "CONFLICT" &&
      err.details?.commandId === prepared.commandId &&
      (err.details.reason === "permission_ack_superseded" ||
        err.details.reason === "command_not_claimable")
    ) {
      // A competing delivery of this exact command still owns the deferred.
      // Losing its delivery CAS cannot authorize a cancellation command.
      const [current] = await db
        .select({ respondedAt: hitlRequests.respondedAt })
        .from(hitlRequests)
        .where(eq(hitlRequests.id, hitlRequestId));
      const completed =
        current?.respondedAt !== null && current?.respondedAt !== undefined;

      log.info(
        { runId, hitlRequestId, commandId: prepared.commandId, completed },
        "permission-delivery-rejoined",
      );

      return NextResponse.json(
        { ok: true, state: completed ? "delivered" : "delivery-in-progress" },
        { status: completed ? 200 : 202 },
      );
    }

    if (isMaisterError(err) && err.code === "HITL_TIMEOUT") {
      // ADR-177 amendment 2026-09-26 (D-G2): the host names WHY it holds no
      // deferred, and the route dispatches on that evidence plus the session's
      // own incarnation. It never writes a terminal run status: a dead
      // session's run is settled by the crash boundary — the owner
      // application of the prompt's terminal receipt — which also closes the
      // row. The run row is locked FIRST, then the HITL row: the claim's order
      // and the owner application's, so the two cannot invert (D-F1).
      const hostReason =
        typeof err.details?.reason === "string" ? err.details.reason : null;
      const outcome = await db.transaction(async (tx: any) => {
        await tx
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.id, runId))
          // Refusal classification depends on Run state and leaves its key intact.
          .for("no key update");
        const lockedHitl = await lockHitlRow(tx, hitlRequestId);

        if (lockedHitl?.respondedAt) {
          // A boundary (the crash projection, the finalization) closed it
          // while this delivery was in flight: never "delivered".
          const closed = closedAnswerReason(lockedHitl.response);

          return closed
            ? ({ transition: "closed-undelivered", reason: closed } as const)
            : ({ transition: "already-delivered" } as const);
        }
        // ADR-180: the session was PARKED with its deferreds cancelled, so the
        // stored answer is still good — the run resumes rather than failing.
        // Classify the refused delivery in the SAME transaction. `_delivery`
        // names a command the host REJECTED against a session that no longer
        // holds the deferred; a resumed session mints a fresh one. Left in
        // place it is an "unclassified admitted input", which the prompt-owner
        // resume claim refuses outright and an agent's session consumer
        // re-reads forever — the answer would be stuck rather than failed,
        // which is no better. The operator's choice itself is kept.
        const withdrawRefusedDelivery = async (): Promise<void> => {
          const stored = lockedHitl?.response as Record<string, unknown> | null;

          if (stored && stored._delivery !== undefined) {
            const { _delivery: _refused, ...kept } = stored;

            await tx
              .update(hitlRequests)
              .set({ response: kept })
              .where(eq(hitlRequests.id, hitlRequestId));
          }
        };

        if (hostReason === "session_checkpointed") {
          // The input refusal can arrive before both the exit and prompt terminal.
          // Record only the incarnation addressed by this delivery, under the Run lock.
          if (runRow.runKind === "scratch") {
            await tx
              .update(runSessionIncarnations)
              .set({
                state: "checkpointed",
                terminalReason: { reason: "checkpoint" },
              })
              .where(
                and(
                  eq(runSessionIncarnations.runId, runId),
                  eq(
                    runSessionIncarnations.hostSessionId,
                    schema.supervisorSessionId,
                  ),
                  inArray(runSessionIncarnations.state, ["created", "active"]),
                  sql`EXISTS (
                  SELECT 1 FROM execution_commands c
                  JOIN runs r ON r.id = c.run_id AND r.execution_assignment_id = c.execution_assignment_id
                  WHERE c.id = ${prepared.commandId} AND c.kind = 'session.input'
                    AND c.run_id = ${runId} AND r.status = 'NeedsInput'
                    AND c.execution_assignment_id = ${runSessionIncarnations.executionAssignmentId}
                    AND c.assignment_epoch = ${runSessionIncarnations.assignmentEpoch}
                    AND c.execution_host_id = ${runSessionIncarnations.executionHostId}
                    AND c.target_session_id = ${runSessionIncarnations.hostSessionId}
                )`,
                ),
              );
          }
          await withdrawRefusedDelivery();

          return { transition: "checkpointed-resume" } as const;
        }
        const incarnationState = await permissionIncarnationState(
          tx,
          runId,
          lockedHitl?.schema,
        );

        // A dead session — named by the host, or by a crashed/exited/lost
        // incarnation, or a host too old to name anything — keeps the stored
        // answer as evidence and writes nothing: unproven is never terminal.
        if (
          hostReason !== "permission_not_pending" ||
          (incarnationState !== null &&
            DEAD_INCARNATION_STATES.has(incarnationState))
        ) {
          await withdrawRefusedDelivery();

          return { transition: "session-ended", incarnationState } as const;
        }
        // M8 review pass 2 finding #1: a same-payload retry's refusal on a
        // live session may be the stale deferred a background resume already
        // re-issued — the resume delivers the intent, so this is not an error.
        if (claim.kind === "noop-idempotent") {
          return { transition: "in-flight-resume" } as const;
        }
        // The live session holds no such request: it was answered, cancelled
        // or never raised. The row closes; the run is not the route's to move.
        const closedAt = new Date();

        await tx
          .update(hitlRequests)
          .set({
            respondedAt: closedAt,
            response: closedAnswerResponse("permission_not_pending", closedAt),
          })
          .where(
            and(
              eq(hitlRequests.id, hitlRequestId),
              isNull(hitlRequests.respondedAt),
            ),
          );
        // The request is closed; so is the operator's claim on it — in the
        // same transaction, never an open assignment on a closed row.
        if (runRow.projectId)
          await systemCloseActiveAssignmentsForHitlRequest({
            db: tx,
            hitlRequestId,
            projectId: runRow.projectId,
            reason: "permission no longer pending on the live session",
          });

        return { transition: "not-pending", incarnationState } as const;
      });

      if (outcome.transition === "checkpointed-resume") {
        // Park through the SHARED CAS: a mismatch means one of the other four
        // writers already parked this run, which is not an error here.
        const { markCheckpointed } =
          await import("@/lib/runs/state-transitions");
        const parked = await markCheckpointed(runId, { db });

        log.info(
          {
            runId,
            hitlRequestId,
            kind: "permission",
            phase: "session-checkpointed-resume",
            parked: parked.ok,
            latencyMs: Date.now() - startedAt,
          },
          "answer landed on a checkpointed session — parking and resuming",
        );

        return runIdleResumeForKind();
      }

      if (outcome.transition === "in-flight-resume") {
        log.info(
          {
            runId,
            hitlRequestId,
            kind: "permission",
            phase: "in-flight-resume-202",
            latencyMs: Date.now() - startedAt,
          },
          "supervisor 404 on idempotent retry — resume likely in flight; returning 202",
        );

        await recordSuccessAuditInTransaction(args, 202);

        return NextResponse.json(
          {
            ok: true,
            runStatus: "NeedsInput",
            state: "resume-in-progress",
          },
          { status: 202 },
        );
      }

      if (outcome.transition === "closed-undelivered") {
        log.warn(
          {
            runId,
            hitlRequestId,
            kind: "permission",
            phase: "closed-undelivered",
            closedReason: outcome.reason,
            hostReason,
            latencyMs: Date.now() - startedAt,
          },
          "permission answer closed by a boundary while its delivery was in flight",
        );

        return closedAnswerRefusal(outcome.reason);
      }

      if (outcome.transition === "already-delivered") {
        await db.transaction(async (tx: any) => {
          await completeResponseAssignment(tx, assignmentClaim, { optionId });
          await args.recordSuccessAudit?.(tx, 200);
        });

        log.info(
          {
            runId,
            hitlRequestId,
            kind: "permission",
            phase: "concurrent-winner-200",
            latencyMs: Date.now() - startedAt,
          },
          "supervisor 404 raced a concurrent delivery — treating as success",
        );

        return NextResponse.json(
          { ok: true, runStatus: "NeedsInput" },
          { status: 200 },
        );
      }

      if (outcome.transition === "session-ended") {
        log.warn(
          {
            runId,
            hitlRequestId,
            kind: "permission",
            phase: "session-ended-409",
            incarnationState: outcome.incarnationState,
            hostReason,
            latencyMs: Date.now() - startedAt,
          },
          "permission-answer-after-session-ended",
        );

        return closedAnswerRefusal("session_ended");
      }

      log.info(
        {
          runId,
          hitlRequestId,
          kind: "permission",
          phase: "not-pending-410",
          incarnationState: outcome.incarnationState,
          latencyMs: Date.now() - startedAt,
        },
        "permission-answer-not-pending",
      );

      return closedAnswerRefusal("permission_not_pending");
    }

    if (isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE") {
      await markDeliveryFailure(
        db,
        hitlRequestId,
        deliveryUnavailableReason(err),
      );
      log.warn(
        {
          runId,
          hitlRequestId,
          kind: "permission",
          phase: "retry-503",
          details: { reason: deliveryUnavailableReason(err) },
          latencyMs: Date.now() - startedAt,
        },
        "answer stored — delivery unavailable",
      );

      return NextResponse.json(
        {
          code: "EXECUTOR_UNAVAILABLE",
          message:
            "Your answer is saved; delivery is pending. Retry delivery to send it.",
          details: { reason: deliveryUnavailableReason(err) },
        },
        { status: 503 },
      );
    }

    // Terminal/unexpected delivery failure (e.g. ACP_PROTOCOL 409). If the
    // delivery itself failed, the supervisor's permission deferred is still live
    // and would leak until its keep-alive timeout, blocking the agent. Release it
    // explicitly (best-effort) before propagating. `delivered === true` means the
    // failure happened AFTER a successful delivery (the deferred is already
    // resolved) — cancelling then would be wrong, so we skip it.
    if (!delivered) {
      const code = isMaisterError(err) ? err.code : "unknown";

      try {
        await client.deliverInput(schema.supervisorSessionId, {
          kind: "permission",
          action: "cancel",
          requestId: schema.requestId,
          reason: `permission delivery failed: ${code}`,
        });
        log.warn(
          {
            runId,
            hitlRequestId,
            kind: "permission",
            phase: "deferred-released",
            code,
          },
          "permission delivery failed terminally — released the live supervisor deferred",
        );
      } catch (cancelErr) {
        log.error(
          {
            runId,
            hitlRequestId,
            kind: "permission",
            phase: "deferred-release-failed",
            err:
              cancelErr instanceof Error
                ? cancelErr.message
                : String(cancelErr),
          },
          "failed to release supervisor permission deferred after delivery failure",
        );
      }
    }

    throw err;
  }
}

type FormClaim =
  | {
      kind: "claimed";
      storedResponse: unknown;
      runStatus: string;
      auditedAtAcceptance?: boolean;
      assignmentClaim: ResponseAssignmentClaim;
    }
  | {
      kind: "already-delivered";
      storedResponse: unknown;
      runStatus: string;
      assignmentClaim: ResponseAssignmentClaim;
    };

type PlanReviewParentState = {
  sourceArtifactId: string;
  answersVar: string;
  decisions: Array<{ id: string }>;
  assumptions: Array<{
    id: string;
    defaultDecision: { id: string; label: string };
  }>;
};

function planReviewParentState(schema: unknown): PlanReviewParentState | null {
  if (!schema || typeof schema !== "object") return null;
  const planReview = (schema as { planReview?: unknown }).planReview;

  if (!planReview || typeof planReview !== "object") return null;
  const value = planReview as Record<string, unknown>;

  if (
    typeof value.sourceArtifactId !== "string" ||
    typeof value.answersVar !== "string" ||
    !Array.isArray(value.decisions) ||
    !Array.isArray(value.assumptions)
  ) {
    return null;
  }

  const decisions = value.decisions
    .map((decision) => {
      if (!decision || typeof decision !== "object") return null;
      const id = (decision as { id?: unknown }).id;

      return typeof id === "string" ? { id } : null;
    })
    .filter((decision): decision is { id: string } => decision !== null);
  const assumptions = value.assumptions
    .map((assumption) => {
      if (!assumption || typeof assumption !== "object") return null;
      const record = assumption as {
        id?: unknown;
        defaultDecision?: { id?: unknown; label?: unknown };
      };

      if (
        typeof record.id !== "string" ||
        typeof record.defaultDecision?.id !== "string" ||
        typeof record.defaultDecision.label !== "string"
      ) {
        return null;
      }

      return {
        id: record.id,
        defaultDecision: {
          id: record.defaultDecision.id,
          label: record.defaultDecision.label,
        },
      };
    })
    .filter(
      (
        assumption,
      ): assumption is {
        id: string;
        defaultDecision: { id: string; label: string };
      } => assumption !== null,
    );

  if (
    decisions.length !== value.decisions.length ||
    assumptions.length !== value.assumptions.length
  ) {
    return null;
  }

  return {
    sourceArtifactId: value.sourceArtifactId,
    answersVar: value.answersVar,
    decisions,
    assumptions,
  };
}

function planReviewCommentsVar(schema: unknown): string | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const value = (schema as { commentsVar?: unknown }).commentsVar;

  return typeof value === "string" ? value : undefined;
}

function planReviewParentInput({
  decision,
  workspacePolicy,
  comments,
  commentsVar,
  answersVar,
  sourceArtifactId,
  answers,
  assumptions,
}: {
  decision: "approve" | "rework";
  workspacePolicy: string;
  comments: string;
  commentsVar?: string;
  answersVar: string;
  sourceArtifactId: string;
  answers: Array<{ decisionId: string; optionId: string }>;
  assumptions: Array<{
    id: string;
    defaultDecision: { id: string; label: string };
  }>;
}): Record<string, unknown> {
  const answerEnvelope = {
    schemaVersion: 1,
    sourceArtifactId,
    answers,
  };

  return {
    decision,
    workspacePolicy,
    comments,
    ...(commentsVar ? { [commentsVar]: comments } : {}),
    [answersVar]: answerEnvelope,
    ...(decision === "approve"
      ? {
          acceptedAssumptions: assumptions.map((assumption) => ({
            assumptionId: assumption.id,
            defaultDecision: assumption.defaultDecision,
          })),
        }
      : {}),
  };
}

async function planReviewInputPath(
  db: any,
  projectId: string,
  runId: string,
  stepId: string,
): Promise<string> {
  const projectRows = await db
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, projectId));
  const projectSlug = projectRows[0]?.slug;

  if (!projectSlug) {
    throw new MaisterError("PRECONDITION", "project slug not found");
  }

  return path.join(
    runtimeRoot(),
    ".maister",
    projectSlug,
    "runs",
    runId,
    `input-${stepId}.json`,
  );
}

async function assertCurrentPlanReviewArtifact(
  tx: any,
  sourceArtifactId: string,
  runId: string,
): Promise<void> {
  const [artifact] = await tx
    .select({
      id: artifactInstances.id,
      runId: artifactInstances.runId,
      validity: artifactInstances.validity,
    })
    .from(artifactInstances)
    .where(eq(artifactInstances.id, sourceArtifactId));

  if (
    !artifact ||
    artifact.runId !== runId ||
    artifact.validity !== "current"
  ) {
    throw new MaisterError(
      "CONFLICT",
      "plan review artifact is no longer current; open the replacement review",
    );
  }
}

function decisionAnswerFromResponse(
  response: unknown,
): { optionId: string } | null {
  if (!response || typeof response !== "object") return null;
  const optionId = (response as { optionId?: unknown }).optionId;

  return typeof optionId === "string" ? { optionId } : null;
}

async function completePlanReviewResponse(args: {
  db: any;
  runId: string;
  projectId: string;
  parentHitlRequestId: string;
  childHitlRequestId?: string;
  parentAssignmentClaim?: ResponseAssignmentClaim;
  childAssignmentClaim?: ResponseAssignmentClaim;
  recordSuccessAudit?: (db: any, statusCode: number) => Promise<void>;
}): Promise<void> {
  await args.db.transaction(async (tx: any) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, args.runId))
      .for("update");
    const now = new Date();

    if (args.childHitlRequestId) {
      await tx
        .update(hitlRequests)
        .set({ respondedAt: now })
        .where(
          and(
            eq(hitlRequests.id, args.childHitlRequestId),
            isNull(hitlRequests.respondedAt),
          ),
        );
      await completeResponseAssignment(tx, args.childAssignmentClaim ?? null);
    }

    const stamped = await tx
      .update(hitlRequests)
      .set({ respondedAt: now })
      .where(
        and(
          eq(hitlRequests.id, args.parentHitlRequestId),
          isNull(hitlRequests.respondedAt),
        ),
      )
      .returning({ id: hitlRequests.id });

    await completeResponseAssignment(tx, args.parentAssignmentClaim ?? null);
    await systemCloseActiveAssignmentsForHitlRequest({
      db: tx,
      hitlRequestId: args.parentHitlRequestId,
      projectId: args.projectId,
      reason: "plan-review rework delivered",
    });
    await args.recordSuccessAudit?.(tx, 202);

    if (stamped.length > 0) {
      await emitWebhookEvent({
        db: tx,
        type: "hitl.responded",
        projectId: args.projectId,
        runId: args.runId,
        data: {
          hitlRequestId: args.parentHitlRequestId,
          kind: "human",
          via: "user",
          planReview: {
            parentHitlRequestId: args.parentHitlRequestId,
            state: "rework-scheduled",
          },
        },
      });
    }
  });
}

type PlanReviewHandoff =
  | { kind: "not-ready" }
  | {
      kind: "already-delivered";
      runId: string;
    }
  | {
      kind: "pending-delivery";
      childHitlRequestIds: string[];
      parentDecision: "approve" | "rework";
      parentHitlRequestId: string;
      parentResponse: unknown;
      parentStepId: string;
      projectId: string;
      runId: string;
    };

async function loadPlanReviewHandoff(
  db: any,
  parentHitlRequestId: string,
): Promise<PlanReviewHandoff> {
  return db.transaction(async (tx: any) => {
    const parent = await lockPlanReviewParent(tx, parentHitlRequestId);

    if (
      !parent ||
      parent.kind !== "human" ||
      parent.response === null ||
      parent.response === undefined
    ) {
      return { kind: "not-ready" as const };
    }
    const parentState = planReviewParentState(parent.schema);

    if (!parentState) return { kind: "not-ready" as const };

    const runRows = await tx
      .select({
        currentStepId: runs.currentStepId,
        projectId: runs.projectId,
        status: runs.status,
      })
      .from(runs)
      .where(eq(runs.id, parent.runId))
      .for("update");
    const run = runRows[0];

    if (
      !run ||
      run.projectId === null ||
      run.currentStepId !== parent.stepId ||
      !PENDING_HITL_RUN_STATUS.has(run.status)
    ) {
      return { kind: "not-ready" as const };
    }

    await assertCurrentPlanReviewArtifact(
      tx,
      parentState.sourceArtifactId,
      parent.runId,
    );

    if (parent.respondedAt) {
      return { kind: "already-delivered" as const, runId: parent.runId };
    }

    const children = await tx
      .select({
        id: hitlRequests.id,
        kind: hitlRequests.kind,
        respondedAt: hitlRequests.respondedAt,
        response: hitlRequests.response,
      })
      .from(hitlRequests)
      .where(eq(hitlRequests.parentHitlRequestId, parent.id))
      .orderBy(asc(hitlRequests.id))
      .for("update");
    const childHitlRequestIds = children
      .filter(
        (child: {
          id: string;
          kind: string;
          respondedAt: Date | null;
          response: unknown;
        }) =>
          child.kind === "decision_request" &&
          child.respondedAt === null &&
          decisionAnswerFromResponse(child.response) !== null,
      )
      .map((child: { id: string }) => child.id);

    return {
      kind: "pending-delivery" as const,
      childHitlRequestIds,
      parentDecision: parent.decision === "approve" ? "approve" : "rework",
      parentHitlRequestId: parent.id,
      parentResponse: parent.response,
      parentStepId: parent.stepId,
      projectId: run.projectId,
      runId: parent.runId,
    };
  });
}

async function completeRecoveredPlanReviewHandoff(
  args: Extract<PlanReviewHandoff, { kind: "pending-delivery" }> & {
    db: any;
  },
): Promise<boolean> {
  return args.db.transaction(async (tx: any) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, args.runId))
      .for("update");
    const now = new Date();

    if (args.childHitlRequestIds.length > 0) {
      await tx
        .update(hitlRequests)
        .set({ respondedAt: now })
        .where(
          and(
            inArray(hitlRequests.id, args.childHitlRequestIds),
            isNull(hitlRequests.respondedAt),
          ),
        );

      for (const hitlRequestId of args.childHitlRequestIds) {
        await systemCloseActiveAssignmentsForHitlRequest({
          db: tx,
          hitlRequestId,
          projectId: args.projectId,
          reason: "plan-review response recovered after restart",
        });
      }
    }

    const stamped = await tx
      .update(hitlRequests)
      .set({ respondedAt: now })
      .where(
        and(
          eq(hitlRequests.id, args.parentHitlRequestId),
          isNull(hitlRequests.respondedAt),
        ),
      )
      .returning({ id: hitlRequests.id });

    if (stamped.length === 0) return false;

    await systemCloseActiveAssignmentsForHitlRequest({
      db: tx,
      hitlRequestId: args.parentHitlRequestId,
      projectId: args.projectId,
      reason: "plan-review response recovered after restart",
    });
    await emitWebhookEvent({
      db: tx,
      type: "hitl.responded",
      projectId: args.projectId,
      runId: args.runId,
      data: {
        hitlRequestId: args.parentHitlRequestId,
        kind: "human",
        via: "reconciliation",
        planReview: {
          parentHitlRequestId: args.parentHitlRequestId,
          state:
            args.parentDecision === "approve" ? "approved" : "rework-scheduled",
        },
      },
    });

    return true;
  });
}

export async function reconcilePlanReviewDecisionHandoffs(args: {
  db: any;
  limit?: number;
}): Promise<number> {
  const candidates = await args.db
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .innerJoin(
      artifactInstances,
      sql`${artifactInstances.id} = ${hitlRequests.schema} -> 'planReview' ->> 'sourceArtifactId'`,
    )
    .where(
      and(
        eq(hitlRequests.kind, "human"),
        isNotNull(hitlRequests.response),
        inArray(runs.status, Array.from(PENDING_HITL_RUN_STATUS)),
        eq(runs.currentStepId, hitlRequests.stepId),
        sql`${hitlRequests.schema} @> '{"planReview": {}}'::jsonb`,
        eq(artifactInstances.runId, runs.id),
        eq(artifactInstances.validity, "current"),
      ),
    )
    .orderBy(asc(hitlRequests.createdAt), asc(hitlRequests.id))
    .limit(args.limit ?? 50);
  let resumed = 0;

  for (const candidate of candidates) {
    try {
      const handoff = await loadPlanReviewHandoff(args.db, candidate.id);

      if (handoff.kind === "not-ready") continue;

      if (handoff.kind === "pending-delivery") {
        const inputPath = await planReviewInputPath(
          args.db,
          handoff.projectId,
          handoff.runId,
          handoff.parentStepId,
        );

        await atomicWriteJson(inputPath, handoff.parentResponse);

        const delivered = await completeRecoveredPlanReviewHandoff({
          ...handoff,
          db: args.db,
        });

        if (!delivered) continue;
      }

      const resume = await claimGraphResumeSlot(args.db, handoff.runId);

      if (resume === "ready") scheduleResume(handoff.runId);
      if (resume !== "noop") resumed += 1;

      log.info(
        {
          runId: handoff.runId,
          parentHitlRequestId: candidate.id,
          resume,
        },
        "[FIX:plan-review-handoff] reconciled durable response",
      );
    } catch (err) {
      log.warn(
        {
          parentHitlRequestId: candidate.id,
          err: err instanceof Error ? err.message : String(err),
        },
        "[FIX:plan-review-handoff] reconciliation failed; retaining intent for retry",
      );
    }
  }

  return resumed;
}

async function handlePlanReviewDecisionResponse(
  args: HandlerArgs,
): Promise<NextResponse> {
  const { db, hitlRow, runRow, body, bodyKeys, runId, hitlRequestId, actor } =
    args;
  const optionId = body.optionId;
  const parentHitlRequestId = hitlRow.parentHitlRequestId;

  if (
    bodyKeys.length !== 1 ||
    bodyKeys[0] !== "optionId" ||
    typeof optionId !== "string" ||
    body.response !== undefined ||
    body.confidence !== undefined ||
    body.raiseTo !== undefined ||
    body.dropWorkspace !== undefined
  ) {
    throw new MaisterError(
      "CONFIG",
      "decision_request requires exactly an optionId response",
    );
  }

  const childSchema = isPlanReviewDecisionRequestSchema(hitlRow.schema)
    ? hitlRow.schema
    : null;

  if (
    !childSchema ||
    !childSchema.options.some(
      (option: { id: string }) => option.id === optionId,
    )
  ) {
    throw new MaisterError(
      "NEEDS_INPUT",
      "optionId is not declared by this plan decision",
    );
  }
  if (typeof parentHitlRequestId !== "string") {
    throw new MaisterError(
      "PRECONDITION",
      "plan decision request has no parent review",
    );
  }

  const assignmentClaim = await claimAssignmentForResponse({
    db,
    hitlRequestId,
    projectId: runRow.projectId,
    actor,
  });
  const response = { optionId };
  const outcome = await db.transaction(async (tx: any) => {
    // Serialize child answers through the common parent before taking any
    // child-row locks. The transaction-scoped advisory key prevents a
    // child-assignment claim from inverting this lock order.
    const parent = await lockPlanReviewParent(tx, parentHitlRequestId);
    const child = await lockHitlRow(tx, hitlRequestId);

    if (
      !child ||
      child.kind !== "decision_request" ||
      child.parentHitlRequestId !== parentHitlRequestId
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "plan decision request disappeared",
      );
    }
    if (!parent || parent.kind !== "human" || parent.runId !== runId) {
      throw new MaisterError("CONFLICT", "plan decision parent is invalid");
    }
    const parentState = planReviewParentState(parent.schema);

    if (
      !parentState ||
      parentState.sourceArtifactId !== child.sourceArtifactId
    ) {
      throw new MaisterError(
        "CONFLICT",
        "plan decision parent provenance changed",
      );
    }
    await assertCurrentPlanReviewArtifact(
      tx,
      parentState.sourceArtifactId,
      runId,
    );

    const runRows = await tx
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const lockedRun = runRows[0];

    if (!lockedRun || !PENDING_HITL_RUN_STATUS.has(lockedRun.status)) {
      throw new MaisterError("CONFLICT", "run is not awaiting plan decisions");
    }
    if (child.respondedAt) {
      if (payloadsEqual(child.response, response)) {
        if (parent.respondedAt) {
          return {
            kind: "already-delivered" as const,
            parentHitlRequestId: parent.id,
          };
        }
      } else {
        throw new MaisterError("CONFLICT", "plan decision already answered");
      }
    }
    if (parent.respondedAt) {
      throw new MaisterError("CONFLICT", "parent review is already closed");
    }
    if (child.response !== null && child.response !== undefined) {
      if (!payloadsEqual(child.response, response)) {
        throw new MaisterError("CONFLICT", "plan decision answer conflicts");
      }
    } else {
      await tx
        .update(hitlRequests)
        .set({ response })
        .where(
          and(
            eq(hitlRequests.id, child.id),
            isNull(hitlRequests.respondedAt),
            isNull(hitlRequests.response),
          ),
        );
    }

    const siblings = await tx
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.parentHitlRequestId, parent.id))
      .orderBy(asc(hitlRequests.id))
      .for("update");
    const answers = new Map<string, string>();

    for (const sibling of siblings) {
      const siblingAnswer =
        sibling.id === child.id
          ? response
          : decisionAnswerFromResponse(sibling.response);

      if (siblingAnswer)
        answers.set(sibling.decisionId, siblingAnswer.optionId);
    }

    const remaining = parentState.decisions.filter(
      (decision) => !answers.has(decision.id),
    );

    if (remaining.length > 0) {
      if (parent.response !== null && parent.response !== undefined) {
        throw new MaisterError("CONFLICT", "parent review is closing");
      }

      const stamped = await tx
        .update(hitlRequests)
        .set({ respondedAt: new Date() })
        .where(
          and(
            eq(hitlRequests.id, hitlRequestId),
            isNull(hitlRequests.respondedAt),
          ),
        )
        .returning({ id: hitlRequests.id });

      if (stamped.length > 0) {
        await completeResponseAssignment(tx, assignmentClaim, { response });
        await args.recordSuccessAudit?.(tx, 200);
        await emitWebhookEvent({
          db: tx,
          type: "hitl.responded",
          projectId: runRow.projectId,
          runId,
          data: {
            hitlRequestId,
            kind: "decision_request",
            via: "user",
            planReview: {
              parentHitlRequestId: parent.id,
              sourceArtifactId: childSchema.sourceArtifactId,
              decisionId: childSchema.decisionId,
              remainingDecisionCount: remaining.length,
              state: "awaiting-decisions",
            },
          },
        });
      }

      return {
        kind: "awaiting-decisions" as const,
        remainingDecisionCount: remaining.length,
        parentHitlRequestId: parent.id,
      };
    }

    const orderedAnswers = parentState.decisions.map((decision) => ({
      decisionId: decision.id,
      optionId: answers.get(decision.id)!,
    }));
    const parentResponse = planReviewParentInput({
      decision: "rework",
      workspacePolicy: "keep",
      comments: "",
      commentsVar: planReviewCommentsVar(parent.schema),
      answersVar: parentState.answersVar,
      sourceArtifactId: parentState.sourceArtifactId,
      answers: orderedAnswers,
      assumptions: parentState.assumptions,
    });

    if (parent.response !== null && parent.response !== undefined) {
      if (!payloadsEqual(parent.response, parentResponse)) {
        throw new MaisterError("CONFLICT", "parent review is closing");
      }
    } else {
      await requireNoLiveGateChatTurn(tx, parent.id);
      await tx
        .update(hitlRequests)
        .set({
          response: parentResponse,
          decision: "rework",
          workspacePolicy: "keep",
        })
        .where(
          and(
            eq(hitlRequests.id, parent.id),
            isNull(hitlRequests.respondedAt),
            isNull(hitlRequests.response),
          ),
        );
    }

    return {
      kind: "rework-pending" as const,
      parentHitlRequestId: parent.id,
      parentStepId: parent.stepId,
      parentResponse,
    };
  });

  if (outcome.kind === "already-delivered") {
    const resume = await claimGraphResumeSlot(db, runId, args.executionHosts);

    if (resume === "ready") scheduleResume(runId);

    return NextResponse.json(
      {
        ok: true,
        state: resume === "queued" ? "resume-queued" : "rework-scheduled",
        remainingDecisionCount: 0,
      },
      { status: 202 },
    );
  }

  if (outcome.kind === "awaiting-decisions") {
    return NextResponse.json(
      {
        ok: true,
        state: "awaiting-decisions",
        remainingDecisionCount: outcome.remainingDecisionCount,
      },
      { status: 200 },
    );
  }

  const inputPath = await planReviewInputPath(
    db,
    runRow.projectId,
    runId,
    outcome.parentStepId,
  );

  try {
    await atomicWriteJson(inputPath, outcome.parentResponse);
  } catch (err) {
    log.warn(
      {
        runId,
        hitlRequestId,
        details: { reason: "delivery_unavailable" },
        err: err instanceof Error ? err.message : String(err),
      },
      "plan-review final answer input write failed — retryable",
    );

    return NextResponse.json(
      {
        code: "EXECUTOR_UNAVAILABLE",
        message:
          "Your answer is saved; delivery is pending. Retry delivery to send it.",
        details: { reason: "delivery_unavailable" },
      },
      { status: 503 },
    );
  }

  await completePlanReviewResponse({
    db,
    runId,
    projectId: runRow.projectId,
    parentHitlRequestId: outcome.parentHitlRequestId,
    childHitlRequestId: hitlRequestId,
    childAssignmentClaim: assignmentClaim,
    recordSuccessAudit: args.recordSuccessAudit,
  });
  const resume = await claimGraphResumeSlot(db, runId, args.executionHosts);

  if (resume === "ready") scheduleResume(runId);

  return NextResponse.json(
    {
      ok: true,
      state: resume === "queued" ? "resume-queued" : "rework-scheduled",
      remainingDecisionCount: 0,
    },
    { status: 202 },
  );
}

async function handlePlanReviewParentResponse(
  args: HandlerArgs,
): Promise<NextResponse> {
  const { db, hitlRow, runRow, body, runId, hitlRequestId, actor } = args;
  const parentState = planReviewParentState(hitlRow.schema);

  if (!parentState) {
    throw new MaisterError("CONFIG", "plan-review parent schema is malformed");
  }
  if (body.response === undefined) {
    throw new MaisterError("CONFIG", "plan-review response is required");
  }

  const resolved = assertReviewDecision(body.response, hitlRow.schema);

  if (resolved.decision !== "approve" && resolved.decision !== "rework") {
    throw new MaisterError(
      "NEEDS_INPUT",
      "plan-review requires approve or rework",
    );
  }
  const planDecision: "approve" | "rework" = resolved.decision;

  const submitted = body.response as { comments?: unknown };
  const comments =
    typeof submitted.comments === "string" ? submitted.comments : "";
  const assignmentClaim = await claimAssignmentForResponse({
    db,
    hitlRequestId,
    projectId: runRow.projectId,
    actor,
  });
  const phaseOne = await db.transaction(async (tx: any) => {
    const parent = await lockPlanReviewParent(tx, hitlRequestId);

    if (!parent || parent.kind !== "human") {
      throw new MaisterError("PRECONDITION", "plan-review parent disappeared");
    }
    const lockedState = planReviewParentState(parent.schema);

    if (!lockedState) {
      throw new MaisterError("CONFLICT", "plan-review parent contract changed");
    }
    await assertCurrentPlanReviewArtifact(
      tx,
      lockedState.sourceArtifactId,
      runId,
    );

    const runRows = await tx
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const lockedRun = runRows[0];

    if (!lockedRun || !PENDING_HITL_RUN_STATUS.has(lockedRun.status)) {
      throw new MaisterError("CONFLICT", "run is not awaiting plan review");
    }
    const siblings = await tx
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.parentHitlRequestId, parent.id))
      .orderBy(asc(hitlRequests.id))
      .for("update");
    const openChildren = siblings.filter(
      (child: { respondedAt: Date | null }) => child.respondedAt === null,
    );

    if (parent.respondedAt) {
      return { kind: "already-delivered" as const, parent };
    }
    if (planDecision === "approve" && openChildren.length > 0) {
      throw new MaisterError(
        "PRECONDITION",
        "all blocking plan decisions must be answered before approval",
      );
    }

    const answers = new Map<string, string>();

    for (const child of siblings) {
      const answer = decisionAnswerFromResponse(child.response);

      if (answer) answers.set(child.decisionId, answer.optionId);
    }
    const orderedAnswers = lockedState.decisions
      .map((decision) => {
        const optionId = answers.get(decision.id);

        return optionId ? { decisionId: decision.id, optionId } : null;
      })
      .filter(
        (answer): answer is { decisionId: string; optionId: string } =>
          answer !== null,
      );
    const parentResponse = planReviewParentInput({
      decision: planDecision,
      workspacePolicy: resolved.workspacePolicy ?? "keep",
      comments,
      commentsVar: planReviewCommentsVar(parent.schema),
      answersVar: lockedState.answersVar,
      sourceArtifactId: lockedState.sourceArtifactId,
      answers: orderedAnswers,
      assumptions: lockedState.assumptions,
    });

    if (parent.response !== null && parent.response !== undefined) {
      if (!payloadsEqual(parent.response, parentResponse)) {
        throw new MaisterError(
          "CONFLICT",
          "plan-review response is already pending delivery",
        );
      }

      return {
        kind: "pending-delivery" as const,
        parent,
        parentResponse,
        closedChildCount: 0,
      };
    }

    await requireNoLiveGateChatTurn(tx, parent.id);

    if (planDecision === "rework") {
      const now = new Date();

      for (const child of openChildren) {
        await tx
          .update(hitlRequests)
          .set({
            response: {
              kind: "parent_reworked",
              parentHitlRequestId: parent.id,
            },
            respondedAt: now,
          })
          .where(
            and(
              eq(hitlRequests.id, child.id),
              isNull(hitlRequests.respondedAt),
            ),
          );
        await systemCloseActiveAssignmentsForHitlRequest({
          db: tx,
          hitlRequestId: child.id,
          projectId: runRow.projectId,
          reason: "parent review reworked",
        });
      }
    }

    await tx
      .update(hitlRequests)
      .set({
        response: parentResponse,
        decision: planDecision,
        workspacePolicy: resolved.workspacePolicy ?? "keep",
        reworkTarget: resolved.reworkTarget ?? null,
      })
      .where(
        and(
          eq(hitlRequests.id, parent.id),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.response),
        ),
      );

    return {
      kind: "pending-delivery" as const,
      parent,
      parentResponse,
      closedChildCount: planDecision === "rework" ? openChildren.length : 0,
    };
  });

  if (phaseOne.kind === "already-delivered") {
    const resume = await claimGraphResumeSlot(db, runId, args.executionHosts);

    if (resume === "ready") scheduleResume(runId);

    return NextResponse.json(
      { ok: true, runStatus: "NeedsInput" },
      { status: 200 },
    );
  }

  const inputPath = await planReviewInputPath(
    db,
    runRow.projectId,
    runId,
    phaseOne.parent.stepId,
  );

  try {
    await atomicWriteJson(inputPath, phaseOne.parentResponse);
  } catch (err) {
    log.warn(
      {
        runId,
        hitlRequestId,
        details: { reason: "delivery_unavailable" },
        err: err instanceof Error ? err.message : String(err),
      },
      "plan-review parent input write failed — retryable",
    );

    return NextResponse.json(
      {
        code: "EXECUTOR_UNAVAILABLE",
        message:
          "Your answer is saved; delivery is pending. Retry delivery to send it.",
        details: { reason: "delivery_unavailable" },
      },
      { status: 503 },
    );
  }

  await db.transaction(async (tx: any) => {
    const stamped = await tx
      .update(hitlRequests)
      .set({ respondedAt: new Date() })
      .where(
        and(
          eq(hitlRequests.id, hitlRequestId),
          isNull(hitlRequests.respondedAt),
        ),
      )
      .returning({ id: hitlRequests.id });

    await completeResponseAssignment(tx, assignmentClaim);
    await args.recordSuccessAudit?.(tx, 200);

    if (stamped.length > 0) {
      await emitWebhookEvent({
        db: tx,
        type: "hitl.responded",
        projectId: runRow.projectId,
        runId,
        data: {
          hitlRequestId,
          kind: "human",
          via: "user",
          planReview: {
            parentHitlRequestId: hitlRequestId,
            remainingDecisionCount: 0,
            state: planDecision === "rework" ? "rework-scheduled" : "approved",
          },
        },
      });
    }
  });

  const resume = await claimGraphResumeSlot(db, runId, args.executionHosts);

  if (resume === "ready") scheduleResume(runId);

  log.info(
    {
      runId,
      hitlRequestId,
      decision: planDecision,
      closedChildCount: phaseOne.closedChildCount,
      resume,
    },
    "plan-review parent response delivered",
  );

  return NextResponse.json(
    { ok: true, runStatus: "NeedsInput" },
    { status: 200 },
  );
}

async function handleFormHumanResponse(
  args: HandlerArgs,
): Promise<NextResponse> {
  const { db, hitlRow, runRow, body, runId, hitlRequestId, startedAt } = args;

  if (TERMINAL_RUN_STATUS.has(runRow.status)) {
    throw new MaisterError(
      "CONFLICT",
      `run is terminal (${runRow.status}); cannot respond`,
      { details: { reason: "not_awaiting_input" } },
    );
  }

  // Phase 0: validate BEFORE any state mutation. Confidence is validated first
  // so an out-of-range value returns 422 NEEDS_INPUT before the response-missing
  // check (which returns 400 CONFIG) — preserving the error-priority ordering.
  //
  // Response derivation: body.response takes priority; if absent, the body
  // itself (minus the top-level `confidence` field) is used as the response
  // payload, enabling flat-body callers (body: { field: value, confidence: 0.8 }).
  const additionalNote = parseHumanAnswerNote(body.additionalNote);
  let confidence: number | undefined;
  let reviewFields: {
    decision?: string;
    workspacePolicy?: string | null;
    reworkTarget?: string | null;
    sessionPolicy?: SessionPolicy | null;
  } = {};
  let isReviewRework = false;
  let submittedConfirmationFingerprint: string | undefined;
  let canonicalResponse: unknown | null = null;

  if (isConsensusResolutionSchema(hitlRow.schema)) {
    const response = body.response;

    if (response === undefined) {
      throw new MaisterError(
        "CONFIG",
        `response is required for kind=${hitlRow.kind}`,
      );
    }
    const resolved = assertConsensusDecision(response, hitlRow.schema);

    canonicalResponse = resolved.response;
    reviewFields = {
      decision: resolved.decision,
      workspacePolicy: null,
      reworkTarget: null,
    };
  } else if (isReviewSchema(hitlRow.schema)) {
    // Review path: confidence flows through assertReviewDecision.
    const response = body.response;

    if (response === undefined) {
      throw new MaisterError(
        "CONFIG",
        `response is required for kind=${hitlRow.kind}`,
      );
    }
    const resolved = assertReviewDecision(
      response,
      hitlRow.schema,
      body.confidence,
    );

    confidence = resolved.confidence;
    reviewFields = {
      decision: resolved.decision,
      workspacePolicy: resolved.workspacePolicy ?? null,
      reworkTarget: resolved.reworkTarget ?? null,
      sessionPolicy: resolved.sessionPolicy ?? null,
    };
    if (resolved.reworkTarget) {
      isReviewRework = true;
      submittedConfirmationFingerprint = resolved.confirmationFingerprint;
      // Preview-issued confirmationFingerprint is a transport guard (like
      // reviewSourceFingerprint); strip it before storing or comparing `sameAnswer`.
      if (
        response !== null &&
        typeof response === "object" &&
        !Array.isArray(response) &&
        "confirmationFingerprint" in (response as Record<string, unknown>)
      ) {
        const { confirmationFingerprint: _omitted, ...rest } = response as Record<
          string,
          unknown
        >;
        void _omitted;
        canonicalResponse = rest;
      }
    }
  } else {
    // Non-review: validate confidence first (422 before CONFIG 400).
    confidence = resolveConfidence(body.confidence);

    const response = body.response;

    if (response === undefined) {
      throw new MaisterError(
        "CONFIG",
        `response is required for kind=${hitlRow.kind}`,
      );
    }
    assertHitlResponse(response, hitlRow.schema);
  }

  // Build the canonical response-to-store once. This value is used for the
  // fresh-write DB set, ALL idempotency comparisons, and the artifact write.
  // If confidence is present and response is a plain non-array object, echo it in.
  // The `hitl_requests.human_confidence` COLUMN is the source of truth for
  // confidence (always written below); the jsonb echo is a best-effort
  // convenience that only applies to object responses (review/form payloads in
  // practice) — for an array/primitive response the column still carries it.
  const rawResponse: unknown = canonicalStructuredAskResponse(
    hitlRow.schema,
    canonicalResponse ?? body.response,
  );
  const responseToStore: unknown =
    confidence !== undefined &&
    rawResponse !== null &&
    typeof rawResponse === "object" &&
    !Array.isArray(rawResponse)
      ? { ...(rawResponse as Record<string, unknown>), confidence }
      : rawResponse;

  let projectSlug: string;

  if (typeof runRow.companyId === "string") {
    if (!isCompanyFlowResource(runRow))
      throw new MaisterError(
        "PRECONDITION",
        "Company form or review delivery requires its retained native Flow owner",
      );
    projectSlug = COMPANY_RUNTIME_NAMESPACE;
  } else {
    const projectRows = await db
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, runRow.projectId));
    const slug = projectRows[0]?.slug;

    if (!slug) throw new MaisterError("PRECONDITION", "project slug not found");
    projectSlug = slug;
  }

  // Phase 1: claim the row before touching the filesystem. Concurrent
  // double-submits with the same payload are idempotent; conflicting
  // payloads return 409 BEFORE either request can write to disk.

  const claim: FormClaim = await db.transaction(async (tx: any) => {
    // Session create ACKs and gate-chat admission share Run -> HITL -> turn.
    const lockedRunRows = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const lockedRun = lockedRunRows[0];
    const lockedHitl = await lockHitlRow(tx, hitlRequestId);

    if (!lockedHitl || !lockedRun) {
      throw new MaisterError("PRECONDITION", "row vanished mid-transaction");
    }
    if (typeof lockedRun.companyId === "string") {
      if (args.actor.kind !== "user")
        throw new MaisterError(
          "UNAUTHORIZED",
          "Company form and review require a current human responder",
        );
      await authorizeCompanyHitlResponder(
        tx,
        args.actor.userId,
        runId,
        lockedRun.companyId,
      );
      if (lockedRun.companyCancellationIntent)
        throw new MaisterError(
          "CONFLICT",
          "Company Run cancellation is pending; reconcile the retained stop intent",
          { details: { reason: "company_cancellation_pending" } },
        );
    }
    if (TERMINAL_RUN_STATUS.has(lockedRun.status)) {
      throw new MaisterError(
        "CONFLICT",
        `run is terminal (${lockedRun.status}); cannot respond`,
        { details: { reason: "not_awaiting_input" } },
      );
    }
    const answerAttribution = await resolveAnswerAttribution(
      tx,
      args.actor,
      lockedRun.projectId,
      lockedRun.companyId,
    );
    if (isReviewRework && lockedRun.projectId)
      await authorizeReviewFeedback(
        tx,
        runId,
        lockedRun.projectId,
        answerAttribution,
      );
    else await authorizePersonalHumanAnswerSource(tx, answerAttribution, runId);

    if (args.recovery) {
      await authorizeStoredRecovery(tx, lockedRun, lockedHitl, args.recovery);
    } else if (args.retryStoredStructuredAnswer && args.actor.kind === "user") {
      if (
        lockedHitl.response &&
        !lockedHitl.respondedAt &&
        !(await currentAnswerAttempt(tx, lockedHitl, lockedRun))
      )
        throw new MaisterError(
          "CONFLICT",
          "This request no longer owns the active attempt",
        );
      if (
        lockedRun.projectId &&
        !(await lockProjectWriteGrant(
          tx,
          lockedRun.projectId,
          args.actor.userId,
          ["answerHitl"],
        ))
      )
        throw new MaisterError(
          "UNAUTHORIZED",
          "Current Human answer authority is required",
        );
      await authorizeRunKnowledgeDisclosure(
        tx,
        { kind: "user", userId: args.actor.userId },
        runId,
      );
    }
    const sameAnswer =
      payloadsEqual(lockedHitl.response, responseToStore) &&
      (lockedHitl.additionalNote ?? null) === additionalNote;

    // Idempotent recovery (already-delivered / same-payload re-claim) is exempt
    // from the pending-status guard below: those responses were already
    // accepted while the run was pending, and the runner may since have flipped
    // NeedsInput → Running (it owns that transition, M11b). The guard fires only
    // on the FRESH-write branch — a never-delivered response is rejected unless
    // the run is genuinely awaiting it, closing the HumanWorking replay hole.
    if (lockedHitl.respondedAt) {
      if (sameAnswer) {
        const assignmentClaim = await claimAssignmentForResponse({
          db: tx,
          hitlRequestId,
          projectId: runRow.projectId,
          actor: args.actor,
        });

        return {
          kind: "already-delivered",
          storedResponse: lockedHitl.response,
          runStatus: lockedRun.status as string,
          assignmentClaim,
        } as const;
      }
      throw new MaisterError("CONFLICT", "hitl request already delivered", {
        details: { reason: "already_delivered" },
      });
    }
    if (lockedHitl.response !== null && lockedHitl.response !== undefined) {
      if (!sameAnswer) {
        throw new MaisterError(
          "CONFLICT",
          "hitl request already claimed with a different response payload",
          { details: { reason: "option_mismatch" } },
        );
      }

      // same payload — idempotent retry. Fall through to artifact write.
      if (!args.recovery)
        await authorizePendingReplay(
          tx,
          lockedRun,
          lockedHitl,
          hitlRow,
          args.actor,
        );
      await beginDeliveryRetry(tx, lockedHitl);
      const assignmentClaim = await claimAssignmentForResponse({
        db: tx,
        hitlRequestId,
        projectId: runRow.projectId,
        actor: args.actor,
      });

      return {
        kind: "claimed",
        storedResponse: lockedHitl.response,
        runStatus: lockedRun.status as string,
        assignmentClaim,
      } as const;
    }

    if (args.retryStoredStructuredAnswer)
      throw new MaisterError(
        "CONFLICT",
        "No accepted Structured Ask answer is available",
      );
    assertPersonalHumanAnswerAllowed(answerAttribution);

    // Fresh response: accept ONLY when the run is genuinely awaiting it
    // (NeedsInput / NeedsInputIdle). HumanWorking (a manual takeover is active)
    // and every other non-pending status reject here so a pre-takeover decision
    // never gets stored + replayed by the post-return rerun.
    if (!PENDING_HITL_RUN_STATUS.has(lockedRun.status)) {
      throw new MaisterError(
        "CONFLICT",
        `run is not awaiting this response (status=${lockedRun.status}); cannot respond`,
        { details: { reason: "not_awaiting_input" } },
      );
    }

    // The same HITL row lock serializes a fresh decision with a durable
    // gate-chat turn. A live ACP question must settle (or its lease must
    // expire) before the review packet can be frozen; an already-claimed
    // canonical retry above stays intentionally independent of live chat.
    await requireNoLiveGateChatTurn(tx, hitlRequestId);
    if (answerAttribution)
      await authorizeRunStructuredAskSelections(
        tx,
        answerAttribution,
        lockedRun,
        lockedHitl.schema,
        rawResponse,
      );
    if (answerAttribution)
      await claimStructuredAskMedia(
        tx,
        lockedHitl,
        answerAttribution,
        rawResponse,
      );
    // ADR-252 (EDGE-RWS-04): evaluate preview fingerprints strictly AFTER the
    // same-payload idempotency branches above so an identical replay returns 200
    // even when the preview has moved on or fingerprints were omitted, while
    // failing fast on missing fingerprints before inspecting workspace dirtiness.
    const reviewPreviewFingerprints = isReviewRework
      ? requireReviewPreviewFingerprints(body)
      : null;

    if (
      answerAttribution?.answeredVia === "personal_token" &&
      isReviewSchema(lockedHitl.schema)
    )
      await assertPersonalReviewWorkspaceReady(
        tx,
        runId,
        lockedHitl.dirtyResolution,
      );

    if (isReviewRework && reviewPreviewFingerprints) {
      const preview = await buildReviewFeedbackPreview({
        db: tx,
        runId,
        hitlRequestId,
        response: rawResponse,
      });

      assertReviewFeedbackPresent({
        packet: preview.feedback,
        schema: lockedHitl.schema,
        response: rawResponse,
      });

      if (
        preview.reviewSource.fingerprint !==
          reviewPreviewFingerprints.reviewSourceFingerprint ||
        preview.feedback.fingerprint !==
          reviewPreviewFingerprints.reviewFeedbackFingerprint
      ) {
        log.warn(
          {
            runId,
            hitlRequestId,
            targetNodeId: preview.feedback.target.nodeId,
            reason: "stale_review_preview_fingerprint",
            sourceFingerprint: preview.reviewSource.fingerprint,
            feedbackFingerprint: preview.feedback.fingerprint,
          },
          "review rework rejected — preview is stale",
        );
        throw new MaisterError(
          "PRECONDITION",
          "review source or feedback changed; refresh the preview before requesting changes",
          { details: { reason: "stale_review_preview_fingerprint" } },
        );
      }

      const selectedWorkspacePolicy = (reviewFields.workspacePolicy ??
        "keep") as WorkspacePolicy;
      const selectedTarget = preview.reworkTargets?.find(
        (t) => t.targetNodeId === preview.feedback.target.nodeId,
      );

      if (
        selectedTarget &&
        reviewFields.sessionPolicy === "resume" &&
        isSessionPolicyLocked({
          workspacePolicy: selectedWorkspacePolicy,
          resolvedSessionPolicy: selectedTarget.resolvedSessionPolicy,
          allowSessionOverride: selectedTarget.allowSessionOverride,
          eligible: selectedTarget.eligibility.eligible,
        })
      ) {
        log.warn(
          {
            runId,
            hitlRequestId,
            targetNodeId: selectedTarget.targetNodeId,
            reason: "session_policy_locked",
          },
          "review rework rejected — sessionPolicy is locked to new_session",
        );
        throw new MaisterError(
          "CONFLICT",
          "sessionPolicy is locked to new_session for this rework target",
          { details: { reason: "session_policy_locked" } },
        );
      }

      if (
        selectedWorkspacePolicy !== "keep" &&
        (preview.confirmationFingerprint !== undefined ||
          submittedConfirmationFingerprint !== undefined) &&
        submittedConfirmationFingerprint !== preview.confirmationFingerprint
      ) {
        log.warn(
          {
            runId,
            hitlRequestId,
            targetNodeId: preview.feedback.target.nodeId,
            reason: "stale_review_preview_fingerprint",
          },
          "review rework rejected — confirmationFingerprint mismatch",
        );
        throw new MaisterError(
          "CONFLICT",
          "confirmationFingerprint is required and must match the latest preview for destructive workspace rework",
          { details: { reason: "stale_review_preview_fingerprint" } },
        );
      }

      log.info(
        {
          runId,
          hitlRequestId,
          nodeId: preview.feedback.target.nodeId,
          threadCount: preview.feedback.openThreadIds.length,
          gateChatMessageCount: preview.feedback.gateChatMessageCount,
          feedbackFingerprint: preview.feedback.fingerprint,
        },
        "review rework preview verified for response claim",
      );
    }

    const assignmentClaim = await claimAssignmentForResponse({
      db: tx,
      hitlRequestId,
      projectId: runRow.projectId,
      actor: args.actor,
    });

    const confidenceFields =
      confidence !== undefined ? { humanConfidence: confidence } : {};
    const receipt = acceptedAnswer();

    await tx
      .update(hitlRequests)
      .set({
        ...receipt,
        response: responseToStore,
        additionalNote,
        answerAttribution,
        ...reviewFields,
        ...confidenceFields,
      })
      .where(
        and(
          eq(hitlRequests.id, hitlRequestId),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.response),
        ),
      );

    await recordApiAnswer(
      tx,
      hitlRequestId,
      args.actor,
      receipt.answerAcceptedAt,
      {
        response: responseToStore,
        additionalNote,
        ...confidenceFields,
      },
    );
    if (answerAttribution?.answeredVia === "personal_token") {
      await args.recordSuccessAudit?.(tx, 202);
    }
    if (structuredAskDeclaration(lockedHitl.schema) !== undefined)
      await appendManagerRunStreamEvent(tx, {
        runId,
        sourceKey: "structured-ask:" + hitlRequestId + ":accepted",
        event: {
          type: "hitl.responded",
          data: { hitlRequestId, state: "accepted", nodeId: lockedHitl.stepId },
        },
      });
    log.info(
      { runId, hitlRequestId, answeredVia: answerAttribution?.answeredVia },
      "response accepted",
    );

    return {
      kind: "claimed",
      storedResponse: responseToStore,
      auditedAtAcceptance:
        answerAttribution?.answeredVia === "personal_token" &&
        Boolean(args.recordSuccessAudit),
      runStatus: lockedRun.status as string,
      assignmentClaim,
    } as const;
  });

  if (claim.kind === "claimed" && claim.auditedAtAcceptance)
    args.onAcceptanceAuditCommitted?.();
  if (
    claim.kind === "claimed" &&
    structuredAskDeclaration(hitlRow.schema) !== undefined
  )
    runEventWakeBus.wake(runId);

  if (claim.kind === "already-delivered") {
    await db.transaction(async (tx: any) => {
      await completeResponseAssignment(
        tx,
        claim.assignmentClaim,
        assignmentResponsePayload(hitlRow.schema, claim.storedResponse),
      );
      await args.recordSuccessAudit?.(tx, 200);
    });

    // Same-payload retry on an already-delivered row. If the run is
    // still in NeedsInput, the original microtask may have been lost
    // (process restart between commit and queueMicrotask, runner
    // crash, etc.) — re-queue the wake here so the retry is the
    // durable recovery path. Idempotent: runFlow's resume gate is a
    // no-op if the run has already advanced.
    const needsRequeue =
      claim.runStatus === "NeedsInput" ||
      (claim.runStatus === "NeedsInputIdle" &&
        (await claimGraphResumeSlot(db, runId, args.executionHosts)) ===
          "ready");

    if (needsRequeue) {
      scheduleResume(runId);
    }
    log.info(
      {
        runId,
        hitlRequestId,
        kind: hitlRow.kind,
        phase: "already-delivered",
        requeuedResume: needsRequeue,
        latencyMs: Date.now() - startedAt,
      },
      "form/human already delivered (idempotent retry)",
    );

    return NextResponse.json(
      {
        ok: true,
        runStatus: "NeedsInput",
        ...(isReviewRework
          ? {
              sessionPolicy: reviewFields.sessionPolicy ?? null,
              workspacePolicy: reviewFields.workspacePolicy ?? null,
            }
          : {}),
      },
      { status: 200 },
    );
  }

  // Phase 2: write the artifact from the STORED response value. Even on
  // an idempotent retry we re-write so that disk and DB stay consistent
  // when an earlier attempt crashed between the claim and the write.
  const inputPath = path.join(
    runtimeRoot(),
    ".maister",
    projectSlug,
    "runs",
    runId,
    `input-${hitlRow.stepId}.json`,
  );

  try {
    const stored = claim.storedResponse;
    const artifact =
      additionalNote &&
      structuredAskDeclaration(hitlRow.schema) !== undefined &&
      stored &&
      typeof stored === "object"
        ? { ...stored, additionalNote }
        : stored;

    await atomicWriteJson(inputPath, artifact);
  } catch (err) {
    await markDeliveryFailure(db, hitlRequestId, "delivery_unavailable");
    // respondedAt is still null — leave the row claimed and retryable.
    // The user's intent is durably stored in the DB; the runner's
    // resume-from-existing-input branch will read it on the next try.
    log.warn(
      {
        runId,
        hitlRequestId,
        details: { reason: "delivery_unavailable" },
        err: err instanceof Error ? err.message : String(err),
      },
      "input artifact write failed — retryable",
    );

    return NextResponse.json(
      {
        code: "EXECUTOR_UNAVAILABLE",
        message:
          "Your answer is saved; delivery is pending. Retry delivery to send it.",
        details: { reason: "delivery_unavailable" },
      },
      { status: 503 },
    );
  }

  // Phase 3: mark the response delivered. The runner is the single
  // owner of the NeedsInput → Running transition (see runFlow's
  // isResume detection); flipping status here would defeat the
  // resume gate and restart the flow at step 0.
  await db.transaction(async (tx: any) => {
    // The delivery webhook references the Run. Lock Run before HITL so a
    // concurrent response cannot hold the Run while waiting on this HITL row.
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("no key update");

    // Persist the idle wake before attempting to claim immediate capacity.
    if (structuredAskDeclaration(hitlRow.schema) !== undefined) {
      await tx
        .update(runs)
        .set({
          resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
        })
        .where(
          and(
            eq(runs.id, runId),
            eq(runs.status, "NeedsInputIdle"),
            eq(runs.currentStepId, hitlRow.stepId),
          ),
        );
    }
    const stamped = await tx
      .update(hitlRequests)
      .set({
        respondedAt: new Date(),
        ...(structuredAskDeclaration(hitlRow.schema) !== undefined && {
          continuationOutcome: "queued",
        }),
      })
      .where(
        and(
          eq(hitlRequests.id, hitlRequestId),
          isNull(hitlRequests.respondedAt),
        ),
      )
      .returning({ id: hitlRequests.id });

    await completeResponseAssignment(
      tx,
      claim.assignmentClaim,
      assignmentResponsePayload(hitlRow.schema, claim.storedResponse),
    );
    if (!claim.auditedAtAcceptance) await args.recordSuccessAudit?.(tx, 200);

    if (stamped.length > 0 && runRow.projectId) {
      await emitWebhookEvent({
        db: tx,
        type: "hitl.responded",
        projectId: runRow.projectId,
        runId,
        data: { hitlRequestId, kind: hitlRow.kind, via: "user" },
      });
    }
  });

  const resume =
    claim.runStatus === "NeedsInputIdle"
      ? await claimGraphResumeSlot(db, runId, args.executionHosts)
      : "ready";

  if (resume === "ready") scheduleResume(runId);

  log.info(
    {
      runId,
      hitlRequestId,
      kind: hitlRow.kind,
      phase: "delivered",
      supervisorAck: false,
      resume,
      latencyMs: Date.now() - startedAt,
    },
    "form/human response delivered",
  );

  return NextResponse.json(
    {
      ok: true,
      runStatus: "NeedsInput",
      ...(isReviewRework
        ? {
            sessionPolicy: reviewFields.sessionPolicy ?? null,
            workspacePolicy: reviewFields.workspacePolicy ?? null,
          }
        : {}),
    },
    { status: 200 },
  );
}

// infra_recovery (A2 auto_retry exhaustion escalation): a human chooses
// `retry` or `abandon` on a run paused after the in-run auto-retries were spent.
//  - retry   → close the assignment + wake the runner; the resume RE-RUNS the
//              failed node with the worktree intact (one attempt per click — the
//              human is the backoff; a repeat failure re-escalates).
//  - abandon → fail the run terminally (run.failed); the task returns to Backlog.
async function assertBudgetRestartRunAvailable(
  db: LaunchDb,
  runRow: typeof schemaModule.runs.$inferSelect,
  runId: string,
): Promise<void> {
  if (!["NeedsInput", "NeedsInputIdle"].includes(runRow.status))
    throw budgetRestartDecisionRequired();
  assertBudgetBreachOptionAvailable(
    "restart",
    await loadBudgetBreachAvailabilityContext({ db, runRow, runId }),
  );
}

async function handleBudgetRestartIntent(args: {
  db: LaunchDb;
  runId: string;
  hitlRequestId: string;
  runRow: typeof schemaModule.runs.$inferSelect;
  actor: HitlActor;
  executionHosts: ExecutionHosts;
  restartPrincipal?: InteractiveTaskLaunchPrincipal;
  restartLaunch: unknown;
  recordSuccessAudit?: (db: LaunchDb, statusCode: number) => Promise<void>;
}): Promise<NextResponse> {
  if (
    args.restartLaunch === undefined &&
    args.runRow.status === "Failed" &&
    args.runRow.projectId &&
    args.runRow.taskId
  ) {
    const [existing] = await args.db
      .select({ id: schemaModule.runs.id, status: schemaModule.runs.status })
      .from(schemaModule.runs)
      .where(
        and(
          eq(schemaModule.runs.projectId, args.runRow.projectId),
          eq(schemaModule.runs.taskId, args.runRow.taskId),
          ne(schemaModule.runs.id, args.runId),
          sql`${schemaModule.runs.triggerPayload}->>'kind'='budget_restart'`,
          sql`${schemaModule.runs.triggerPayload}->>'oldRunId'=${args.runId}`,
          sql`${schemaModule.runs.triggerPayload}->>'hitlRequestId'=${args.hitlRequestId}`,
        ),
      )
      .limit(1);

    if (existing) {
      await args.db.transaction(async (tx) => {
        const gate = await lockHitlRow(tx, args.hitlRequestId);
        const stored = gate?.response as Record<string, unknown> | null;

        if (!gate || stored?.optionId !== "restart")
          throw budgetRestartDecisionRequired();
        if (!gate.respondedAt)
          await tx
            .update(schemaModule.hitlRequests)
            .set({
              response: { ...stored, stage: "terminalized", ref: existing.id },
              respondedAt: new Date(),
            })
            .where(eq(schemaModule.hitlRequests.id, args.hitlRequestId));
        await args.recordSuccessAudit?.(tx, 202);
      });

      return NextResponse.json(
        {
          ok: true,
          runStatus: args.runRow.status,
          newRunId: existing.id,
          newRunStatus: existing.status,
        },
        { status: 202 },
      );
    }
  }
  const request = readBudgetRestartLaunch(args.restartLaunch);
  const principal = args.restartPrincipal;

  if (
    !principal ||
    args.actor.kind !== "user" ||
    args.actor.userId !== principal.userId
  )
    throw budgetRestartDecisionRequired();
  assertInteractiveTaskLaunchPrincipal(principal);
  if (
    request.taskId !== args.runRow.taskId ||
    request.relaunchOfRunId !== args.runId ||
    !args.runRow.projectId
  )
    throw budgetRestartDecisionRequired();
  const requestKey = `budget_restart:${args.runId}:${args.hitlRequestId}`;
  const [currentGate] = await args.db
    .select()
    .from(schemaModule.hitlRequests)
    .where(eq(schemaModule.hitlRequests.id, args.hitlRequestId));
  const currentClaim = currentGate?.response as {
    stage?: string;
    launchIntentId?: string;
  } | null;
  const originalSource =
    currentClaim?.launchIntentId || currentClaim?.stage === "claimed"
      ? await createBudgetRestartLaunchSource(
          args.db,
          request,
          args.hitlRequestId,
        )
      : undefined;

  if (!originalSource)
    await assertBudgetRestartRunAvailable(args.db, args.runRow, args.runId);
  log.debug(
    {
      runId: args.runId,
      hitlRequestId: args.hitlRequestId,
      stage: "preflight",
    },
    "[FIX:LA08] budget restart handoff",
  );
  const preflight = await prepareInteractiveTaskLaunchHandoff(
    args.db,
    principal,
    request,
    requestKey,
    originalSource,
    args.runRow,
  );
  const response = (receipt: TaskLaunchReceipt): NextResponse =>
    NextResponse.json(
      {
        ok: true,
        state: "restart_queued",
        runStatus: "Failed",
        intentId: receipt.intentId,
        ...(receipt.runId ? { newRunId: receipt.runId } : {}),
      },
      {
        status: 202,
        headers: { Location: `/api/task-launch-intents/${receipt.intentId}` },
      },
    );

  if (preflight.kind === "replayed") {
    wakeAcceptedTaskLaunch(args.db, preflight.receipt);

    return response(preflight.receipt);
  }
  log.debug(
    {
      runId: args.runId,
      hitlRequestId: args.hitlRequestId,
      stage: "preflight_ready",
    },
    "[FIX:LA08] budget restart handoff",
  );
  await assertBudgetRestartRunAvailable(args.db, args.runRow, args.runId);
  await preflightBudgetRestartLaunchability({
    db: args.db,
    runId: args.runId,
    runRow: args.runRow,
  });
  await args.db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await assertTaskLaunchUserAuthority(
      tx,
      preflight.projectId,
      principal.userId,
      ["answerHitl", "launchRun"],
    );
    await lockTaskLaunchReservation(tx, request.taskId);
    await tx
      .select({ id: schemaModule.runs.id })
      .from(schemaModule.runs)
      .where(eq(schemaModule.runs.id, args.runId))
      .for("update");
    const gate = await lockHitlRow(tx, args.hitlRequestId);

    if (!gate) throw budgetRestartDecisionRequired();
    const claim = evaluateBudgetBreachClaim({
      storedResponse: gate.response,
      respondedAt: gate.respondedAt,
      incoming: { optionId: "restart" },
    });
    const stored = gate.response as { restartLaunch?: unknown } | null;

    if (
      claim.kind === "conflict" ||
      ((claim.kind === "re-drive" || claim.kind === "idempotent") &&
        (!stored?.restartLaunch ||
          retryDigest(stored.restartLaunch) !== retryDigest(request)))
    )
      throw budgetRestartDecisionRequired();
    if (claim.kind === "fresh" || claim.kind === "re-claimable")
      await tx
        .update(schemaModule.hitlRequests)
        .set({
          response: {
            optionId: "restart",
            stage: "claimed",
            restartLaunch: request,
          },
          respondedAt: null,
        })
        .where(eq(schemaModule.hitlRequests.id, args.hitlRequestId));
  });
  const source = await createBudgetRestartLaunchSource(
    args.db,
    request,
    args.hitlRequestId,
  );

  log.debug(
    {
      runId: args.runId,
      hitlRequestId: args.hitlRequestId,
      stage: "claim_stored",
    },
    "[FIX:LA08] budget restart handoff",
  );
  const prepared = await prepareInteractiveTaskLaunchHandoff(
    args.db,
    principal,
    request,
    requestKey,
    source,
  );

  if (prepared.kind === "replayed") {
    wakeAcceptedTaskLaunch(args.db, prepared.receipt);

    return response(prepared.receipt);
  }
  await checkpointBudgetLiveSession({
    db: args.db,
    executionHosts: args.executionHosts,
    runId: args.runId,
    hitlRequestId: args.hitlRequestId,
    phase: "restart",
  });
  log.debug(
    {
      runId: args.runId,
      hitlRequestId: args.hitlRequestId,
      stage: "checkpointed",
    },
    "[FIX:LA08] budget restart handoff",
  );
  try {
    const receipt = await args.db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      await assertTaskLaunchUserAuthority(
        tx,
        prepared.projectId,
        principal.userId,
        ["answerHitl", "launchRun"],
      );
      await lockTaskLaunchReservation(tx, request.taskId);
      const [source] = await tx
        .select()
        .from(schemaModule.runs)
        .where(eq(schemaModule.runs.id, args.runId))
        .for("update");

      await tx
        .select()
        .from(executionAssignments)
        .where(eq(executionAssignments.runId, args.runId))
        .orderBy(asc(executionAssignments.id))
        .for("update");
      const gate = await lockHitlRow(tx, args.hitlRequestId);
      const stored = gate?.response as {
        restartLaunch?: unknown;
        launchIntentId?: string;
      } | null;

      if (
        !source ||
        !gate ||
        !stored?.restartLaunch ||
        retryDigest(stored.restartLaunch) !== retryDigest(request)
      )
        throw budgetRestartDecisionRequired();
      if (gate.respondedAt && stored?.launchIntentId) {
        const [accepted] = await tx
          .select()
          .from(taskLaunchIntents)
          .where(eq(taskLaunchIntents.id, stored.launchIntentId));

        if (
          !accepted ||
          accepted.sourceRunId !== source.id ||
          accepted.taskId !== source.taskId
        )
          throw budgetRestartDecisionRequired();

        return taskLaunchReceipt(accepted);
      }
      const terminal = await terminalizeBudgetRun({
        tx,
        runId: source.id,
        reason: "budget_restart",
        assignmentReason: "budget breach restart",
      });

      if (!terminal) throw budgetRestartDecisionRequired();
      if (source.taskLaunchIntentId) {
        const [origin] = await tx
          .select()
          .from(taskLaunchIntents)
          .where(eq(taskLaunchIntents.id, source.taskLaunchIntentId))
          .for("update");

        if (
          !origin ||
          origin.runId !== source.id ||
          origin.state !== "run_bound"
        )
          throw budgetRestartDecisionRequired();
        const [settled] = await tx
          .update(taskLaunchIntents)
          .set({
            state: "settled",
            stateVersion: origin.stateVersion + 1,
            terminalOutcome: "Failed",
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(taskLaunchIntents.id, origin.id))
          .returning();

        await emitTaskLaunchChanged(tx, settled, {
          type: "user",
          id: principal.userId,
        });
      }
      const accepted = await applyPreparedTaskLaunch(tx, prepared);

      await tx
        .update(schemaModule.hitlRequests)
        .set({
          response: {
            optionId: "restart",
            stage: "terminalized",
            restartLaunch: request,
            launchIntentId: accepted.intentId,
          },
          respondedAt: new Date(),
        })
        .where(eq(schemaModule.hitlRequests.id, args.hitlRequestId));
      await args.recordSuccessAudit?.(tx, 202);

      return accepted;
    });

    log.info(
      {
        runId: args.runId,
        hitlRequestId: args.hitlRequestId,
        intentId: receipt.intentId,
        taskRevision: request.expectedTaskRevision,
        basis: receipt.basis,
      },
      "[FIX:LA08] budget restart accepted with a fresh one-shot decision",
    );
    wakeAcceptedTaskLaunch(args.db, receipt);

    return response(receipt);
  } catch (error) {
    await args.db.transaction(async (tx) => {
      const [source] = await tx
        .select()
        .from(schemaModule.runs)
        .where(eq(schemaModule.runs.id, args.runId))
        .for("update");
      const gate = await lockHitlRow(tx, args.hitlRequestId);
      const stored = gate?.response as { restartLaunch?: unknown } | null;

      if (
        source &&
        ["NeedsInput", "NeedsInputIdle"].includes(source.status) &&
        gate &&
        !gate.respondedAt &&
        stored?.restartLaunch &&
        retryDigest(stored.restartLaunch) === retryDigest(request)
      )
        await tx
          .update(schemaModule.hitlRequests)
          .set({
            response: {
              optionId: "restart",
              stage: "failed",
              restartLaunch: request,
            },
          })
          .where(eq(schemaModule.hitlRequests.id, gate.id));
    });
    log.warn(
      {
        runId: args.runId,
        hitlRequestId: args.hitlRequestId,
        code: isMaisterError(error) ? error.code : "CRASH",
      },
      "[FIX:LA08] budget restart handoff refused; source terminalization rolled back",
    );
    throw error;
  }
}

// Idempotent on a responded row. Human-actor-only (enforced in respondToHitl).
async function handleInfraRecoveryResponse(args: {
  db: any;
  hitlRow: any;
  runRow: any;
  body: { optionId?: string };
  runId: string;
  hitlRequestId: string;
  startedAt: number;
  recordSuccessAudit?: (db: any, statusCode: number) => Promise<void>;
}): Promise<NextResponse> {
  const {
    db,
    hitlRow,
    runRow,
    body,
    runId,
    hitlRequestId,
    startedAt,
    recordSuccessAudit,
  } = args;
  const decision = body.optionId;

  if (decision !== "retry" && decision !== "abandon") {
    throw new MaisterError(
      "PRECONDITION",
      'infra_recovery response requires optionId "retry" or "abandon"',
    );
  }

  const outcome = await db.transaction(async (tx: any) => {
    const locked = await lockHitlRow(tx, hitlRequestId);

    if (!locked) {
      throw new MaisterError(
        "PRECONDITION",
        `hitl request not found: ${hitlRequestId}`,
      );
    }
    if (locked.respondedAt) {
      const [r] = await tx
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, runId));

      return {
        transition: "already-delivered",
        runStatus: (r?.status as string | undefined) ?? runRow.status,
      } as const;
    }

    await tx
      .update(hitlRequests)
      .set({ respondedAt: new Date() })
      .where(eq(hitlRequests.id, hitlRequestId));

    if (decision === "abandon") {
      const terminal = await tx
        .update(runs)
        .set({ status: "Failed", endedAt: new Date() })
        .where(
          and(
            eq(runs.id, runId),
            inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
          ),
        )
        .returning({
          projectId: runs.projectId,
          taskId: runs.taskId,
          flowId: runs.flowId,
          runKind: runs.runKind,
          parentRunId: runs.parentRunId,
        });

      if (terminal.length > 0) {
        if (terminal[0].runKind === "flow")
          await closeFlowNodeQuestions(tx, runId, "infra-recovery abandoned");
        await releaseAssignmentForRun(tx, runId, "failed");
        const errorCode =
          (hitlRow.schema as { code?: string } | null)?.code ??
          "EXECUTOR_UNAVAILABLE";

        await emitWebhookEvent({
          db: tx,
          type: "run.failed",
          projectId: terminal[0].projectId,
          runId,
          data: { errorCode, reason: "infra_recovery_abandoned" },
        });
        await emitDomainEvent({
          db: tx,
          kind: "run.failed",
          projectId: terminal[0].projectId,
          runId,
          taskId: terminal[0].taskId,
          actor: { type: "system", id: null },
          parentRunId: terminal[0].parentRunId,
          cause: {
            code: isMaisterErrorCode(errorCode) ? errorCode : null,
            reason: "infra_recovery_abandoned",
            source: "hitl",
          },
          payload: {
            runId,
            taskId: terminal[0].taskId,
            flowId: terminal[0].flowId,
            runKind: terminal[0].runKind,
            reason: "infra_recovery_abandoned",
          },
        });
      }
      await systemCloseActiveAssignmentsForRun({
        db: tx,
        runId,
        reason: "infra-recovery abandoned",
      });
      await recordSuccessAudit?.(tx, 200);

      return { transition: "abandoned" } as const;
    }

    // retry: close the assignment; the runner re-runs the node on resume.
    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "infra-recovery retry",
    });
    await emitWebhookEvent({
      db: tx,
      type: "hitl.responded",
      projectId: runRow.projectId,
      runId,
      data: { hitlRequestId, kind: "infra_recovery", via: "user" },
    });
    await recordSuccessAudit?.(tx, 200);

    return { transition: "retry" } as const;
  });

  if (outcome.transition === "already-delivered") {
    // Self-heal a lost post-commit scheduleResume (see respondToHookTripHitl):
    // a retry-resumed flow run left NeedsInput has no reconcile backstop, so the
    // same-payload retry re-queues the wake. Idempotent — runFlow's NeedsInput
    // resume gate no-ops if the run already advanced.
    if (outcome.runStatus === "NeedsInput") {
      scheduleResume(runId);
    }

    return NextResponse.json(
      { ok: true, runStatus: outcome.runStatus, idempotent: true },
      { status: 200 },
    );
  }

  if (outcome.transition === "abandoned") {
    log.info(
      { runId, hitlRequestId, decision, latencyMs: Date.now() - startedAt },
      "infra_recovery abandoned — run Failed",
    );

    return NextResponse.json(
      { ok: true, runStatus: "Failed" },
      { status: 200 },
    );
  }

  // retry → the runner re-runs the failed node (worktree preserved)
  scheduleResume(runId);
  log.info(
    { runId, hitlRequestId, decision, latencyMs: Date.now() - startedAt },
    "infra_recovery retry — resuming (re-run node)",
  );

  return NextResponse.json(
    { ok: true, runStatus: "NeedsInput", state: "resume-in-progress" },
    { status: 202 },
  );
}

type BudgetBreachSchema = {
  scope: BudgetBreachScope;
  meter: BudgetBreachMeter;
  limit: number;
};

async function loadBudgetBreachAvailabilityContext(args: {
  db: any;
  runRow: any;
  runId: string;
}): Promise<BudgetBreachAvailabilityContext> {
  const workspaceRows = await args.db
    .select({
      id: workspaces.id,
      removedAt: workspaces.removedAt,
    })
    .from(workspaces)
    .where(eq(workspaces.runId, args.runId));
  const workspace = workspaceRows[0] ?? null;

  return {
    runKind: args.runRow.runKind,
    status: args.runRow.status,
    taskId: args.runRow.taskId ?? null,
    flowId: args.runRow.flowId ?? null,
    agentId: args.runRow.agentId ?? null,
    agentKind: args.runRow.agentKind ?? null,
    parentRunId: args.runRow.parentRunId ?? null,
    agentWorkspace: args.runRow.agentWorkspace ?? null,
    hasOwnedWorkspace: workspace !== null && workspace.removedAt === null,
  };
}

function parseBudgetBreachSchema(schemaValue: unknown): BudgetBreachSchema {
  const value =
    schemaValue !== null && typeof schemaValue === "object"
      ? (schemaValue as Partial<BudgetBreachSchema>)
      : {};

  if (
    (value.scope !== "run" &&
      value.scope !== "task" &&
      value.scope !== "tree") ||
    (value.meter !== "tokens" &&
      value.meter !== "failures" &&
      value.meter !== "wallclock") ||
    typeof value.limit !== "number" ||
    !Number.isInteger(value.limit)
  ) {
    throw new MaisterError("CONFIG", "invalid budget_breach schema");
  }

  return {
    scope: value.scope,
    meter: value.meter,
    limit: value.limit,
  };
}

function stagedBudgetDecision(
  decision: BudgetBreachDecision,
  stage: BudgetBreachStagedDecision["stage"],
  extra: Partial<Pick<BudgetBreachStagedDecision, "ref" | "error">> = {},
): BudgetBreachStagedDecision {
  return { ...decision, stage, ...extra } as BudgetBreachStagedDecision;
}

async function setBudgetBreachStage(args: {
  db: any;
  hitlRequestId: string;
  decision: BudgetBreachDecision;
  stage: BudgetBreachStagedDecision["stage"];
  ref?: string;
  error?: string;
  respondedAt?: Date | null;
}): Promise<void> {
  await args.db
    .update(hitlRequests)
    .set({
      response: stagedBudgetDecision(args.decision, args.stage, {
        ...(args.ref ? { ref: args.ref } : {}),
        ...(args.error ? { error: args.error } : {}),
      }),
      respondedAt: args.respondedAt ?? null,
    })
    .where(eq(hitlRequests.id, args.hitlRequestId));
}

async function terminalizeBudgetRun(args: {
  tx: any;
  runId: string;
  reason: "budget_abandoned" | "budget_restart";
  assignmentReason: string;
}): Promise<{
  projectId: string | null;
  taskId: string | null;
  flowId: string | null;
  runKind: string;
  parentRunId: string | null;
} | null> {
  const terminal = await args.tx
    .update(runs)
    .set({ status: "Failed", endedAt: new Date() })
    .where(
      and(
        eq(runs.id, args.runId),
        inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
      ),
    )
    .returning({
      projectId: runs.projectId,
      taskId: runs.taskId,
      flowId: runs.flowId,
      runKind: runs.runKind,
      parentRunId: runs.parentRunId,
    });
  const row = terminal[0] ?? null;

  if (row) {
    if (row.runKind === "flow")
      await closeFlowNodeQuestions(args.tx, args.runId, args.assignmentReason);
    await releaseAssignmentForRun(args.tx, args.runId, "failed");
  }

  if (row?.projectId) {
    await emitWebhookEvent({
      db: args.tx,
      type: "run.failed",
      projectId: row.projectId,
      runId: args.runId,
      data: { errorCode: "BUDGET_EXCEEDED", reason: args.reason },
    });
    await emitDomainEvent({
      db: args.tx,
      kind: "run.failed",
      projectId: row.projectId,
      runId: args.runId,
      taskId: row.taskId,
      actor: { type: "system", id: null },
      parentRunId: row.parentRunId,
      cause: {
        code: "BUDGET_EXCEEDED",
        reason: causeReason(args.reason),
        source: "hitl",
      },
      payload: {
        runId: args.runId,
        taskId: row.taskId,
        flowId: row.flowId,
        runKind: row.runKind,
        errorCode: "BUDGET_EXCEEDED",
        reason: args.reason,
      },
    });
  }

  await systemCloseActiveAssignmentsForRun({
    db: args.tx,
    runId: args.runId,
    reason: args.assignmentReason,
  });

  return row;
}

async function markBudgetParkedRun(args: {
  db: any;
  runId: string;
  ref: string | null;
}): Promise<"Abandoned"> {
  await args.db.transaction(async (tx: any) => {
    const endedAt = new Date();
    const updated = await tx
      .update(runs)
      .set({
        status: "Abandoned",
        currentStepId: null,
        endedAt,
      })
      .where(
        and(
          eq(runs.id, args.runId),
          inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
        ),
      )
      .returning({
        projectId: runs.projectId,
        taskId: runs.taskId,
        flowId: runs.flowId,
        runKind: runs.runKind,
        parentRunId: runs.parentRunId,
      });
    const row = updated[0] ?? null;

    if (!row) {
      const existing = await tx
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, args.runId));

      if (existing[0]?.status === "Abandoned") return;

      throw new MaisterError(
        "CONFLICT",
        `run ${args.runId} was not park-terminalizable after preservation`,
      );
    }

    if (row.runKind === "flow")
      await closeFlowNodeQuestions(tx, args.runId, "budget breach parked");
    await releaseAssignmentForRun(tx, args.runId, "abandoned");

    if (row.projectId) {
      await emitWebhookEvent({
        db: tx,
        type: "run.abandoned",
        projectId: row.projectId,
        runId: args.runId,
        data: {
          source: "budget_breach",
          reason: "budget_parked",
          ref: args.ref,
        },
      });
      await emitDomainEvent({
        db: tx,
        kind: "run.abandoned",
        projectId: row.projectId,
        runId: args.runId,
        taskId: row.taskId,
        actor: { type: "system", id: null },
        parentRunId: row.parentRunId,
        cause: { code: null, reason: "budget_parked", source: "hitl" },
        payload: {
          runId: args.runId,
          taskId: row.taskId,
          flowId: row.flowId,
          runKind: row.runKind,
          reason: "budget_parked",
          ref: args.ref,
        },
      });
    }

    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId: args.runId,
      reason: "budget breach parked",
    });
  });

  return "Abandoned";
}

async function preflightParkExportBranch(args: {
  db: Db;
  runId: string;
  branchName: string;
  pauseId: string;
  actorId: string;
}): Promise<BudgetExport | undefined> {
  const [workspace] = await args.db
    .select()
    .from(schemaModule.workspaces)
    .where(eq(schemaModule.workspaces.runId, args.runId));

  if (!workspace || workspace.removedAt) {
    throw new MaisterError(
      "PRECONDITION",
      `workspace unavailable for budget park export: ${args.runId}`,
    );
  }
  if (workspace.ownershipKind === "host_owned")
    return reviewBudgetExport(
      args.db,
      workspace,
      args.pauseId,
      args.actorId,
      args.branchName,
    );

  if (!workspace.worktreePath || !workspace.parentRepoPath) {
    throw new MaisterError(
      "PRECONDITION",
      "Budget park export requires a retained manager-local worktree",
      {
        details: {
          reason: "workspace_protocol_unsupported",
          runId: args.runId,
        },
      },
    );
  }

  const [head, localHead, metadata] = await Promise.all([
    headCommit({ worktreePath: workspace.worktreePath }),
    localBranchHead({
      projectRepoPath: workspace.parentRepoPath,
      branch: args.branchName,
    }),
    getWorkbenchHandoffMetadata(args.runId, { allowPausedBudgetRun: true }),
  ]);

  if (localHead !== null && localHead !== head) {
    throw new MaisterError(
      "CONFLICT",
      `local branch already exists at a different commit: ${args.branchName}`,
    );
  }

  if (!metadata.defaultRemote) {
    throw new MaisterError(
      "PRECONDITION",
      `no git remote configured for budget park export: ${args.runId}`,
    );
  }

  const remoteHead = await remoteBranchHead({
    projectRepoPath: workspace.parentRepoPath,
    remote: metadata.defaultRemote,
    branch: args.branchName,
  });

  if (remoteHead !== null && remoteHead !== head) {
    throw new MaisterError(
      "CONFLICT",
      `remote branch already exists at a different commit: ${metadata.defaultRemote}/${args.branchName}`,
    );
  }
}

async function addBudgetSystemComment(args: {
  taskId: string | null;
  body: string;
}): Promise<void> {
  if (!args.taskId) return;

  await addTaskComment({
    taskId: args.taskId,
    body: args.body,
    actor: actorForUserId(null),
    activityPayloadExtra: { source: "budget_breach" },
  });
}

async function addBudgetSystemCommentBestEffort(args: {
  taskId: string | null;
  body: string;
  runId: string;
  hitlRequestId: string;
  phase: string;
}): Promise<void> {
  try {
    await addBudgetSystemComment(args);
  } catch (err) {
    log.warn(
      {
        runId: args.runId,
        hitlRequestId: args.hitlRequestId,
        phase: args.phase,
        err: err instanceof Error ? err.message : String(err),
      },
      "budget_breach system comment failed after decision side effect",
    );
  }
}

async function checkpointBudgetLiveSession(args: {
  db: any;
  executionHosts: ExecutionHosts;
  runId: string;
  hitlRequestId: string;
  phase: "restart" | "park";
}): Promise<boolean> {
  const active = await loadActiveRunSession(args.db, args.runId);

  // The host's own session id (ADR-166) — never the ACP-level handle, which
  // the host does not key sessions by.
  if (!active?.hostSessionId) {
    return false;
  }

  const sessionId = active.hostSessionId;
  // A parked run's incarnation may already be released; a checkpoint is a
  // teardown kind and stays admissible there without minting a new epoch.
  const client = await args.executionHosts.forRun(args.runId, {
    teardown: true,
  });

  await client.checkpoint(sessionId);
  log.info(
    {
      runId: args.runId,
      hitlRequestId: args.hitlRequestId,
      sessionName: active.sessionName,
      sessionId,
      phase: args.phase,
    },
    "budget_breach checkpointed live session before composite side effects",
  );

  return true;
}

async function preflightBudgetRestartLaunchability(args: {
  db: any;
  runId: string;
  runRow: any;
}): Promise<void> {
  const taskId = args.runRow.taskId as string | null;

  if (!taskId || !args.runRow.projectId) {
    throw new MaisterError(
      "PRECONDITION",
      `budget restart requires a task-bound project run: ${args.runId}`,
    );
  }

  const [task] = await args.db
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      status: tasks.status,
      triageStatus: tasks.triageStatus,
    })
    .from(tasks)
    .where(eq(tasks.id, taskId));

  if (!task) {
    throw new MaisterError("PRECONDITION", `task not found: ${taskId}`);
  }

  await requireProjectAction(task.projectId, "launchRun");
  // ADR-132/142/150: a launched-lineage run (a launched Evaluation participant;
  // ADR-150 dropped the legacy Experiment leg) relaunches INDEPENDENTLY of its
  // siblings — the study legitimately keeps other active participant runs — so it skips
  // the single-active-run precondition and uses force-relaunch classification.
  const launchedLineageRestart = await isLaunchedLineageRun(
    args.db,
    args.runId,
  );

  if (!launchedLineageRestart) {
    const activeTaskRuns = await args.db
      .select({ id: runs.id, status: runs.status })
      .from(runs)
      .where(
        and(
          eq(runs.taskId, taskId),
          ne(runs.id, args.runId),
          inArray(runs.status, [
            "Pending",
            "Running",
            "NeedsInput",
            "NeedsInputIdle",
            "HumanWorking",
            "WaitingOnChildren",
            "Review",
          ]),
        ),
      )
      .limit(1);
    const otherActive = activeTaskRuns.filter(
      (run: { id: string }) => run.id !== args.runId,
    );

    if (otherActive.length > 0) {
      throw new MaisterError(
        "PRECONDITION",
        `task is not launchable (classification: busy)`,
      );
    }
  }

  const latestFlowRun = await getLatestFlowRun(taskId, args.db);
  const latestForRestart =
    latestFlowRun === null || latestFlowRun.id === args.runId
      ? ({ status: "Failed" } as const)
      : latestFlowRun;
  const openBlockers =
    (await getOpenRelationBlockers([taskId], args.db)).get(taskId) ?? [];
  const openBlocking = await countOpenBlockingClarifications(taskId, args.db);
  const launchability = launchedLineageRestart
    ? classifyForceRelaunchLaunchability(
        task,
        latestForRestart,
        {
          openBlockers,
        },
        { openBlocking },
      )
    : classifyManualTaskLaunchability(
        task,
        latestForRestart,
        { openBlockers },
        { openBlocking },
      );

  if (launchability !== "launchable") {
    const blockerSuffix =
      launchability === "blocked"
        ? ` — blocked by ${openBlockers.map((b) => `${b.key}-${b.number}`).join(", ")}`
        : "";

    throw new MaisterError(
      "PRECONDITION",
      `task is not launchable (classification: ${launchability})${blockerSuffix}`,
    );
  }
}

async function performBudgetPark(args: {
  db: any;
  executionHosts: ExecutionHosts;
  decision: Extract<BudgetBreachDecision, { optionId: "park" }>;
  runId: string;
  hitlRequestId: string;
}): Promise<{ runStatus: string; ref: string | null }> {
  await checkpointBudgetLiveSession({
    db: args.db,
    executionHosts: args.executionHosts,
    runId: args.runId,
    hitlRequestId: args.hitlRequestId,
    phase: "park",
  });

  if (args.decision.mode === "snapshot") {
    let snapshotRef: string | null = null;

    try {
      const snapshot = await snapshotWorkbenchCommit(args.runId, {
        commitMessage: `Budget park snapshot for ${args.runId}`,
        allowPausedBudgetRun: true,
      });

      snapshotRef = snapshot.commit;
    } catch (err) {
      if (!isCleanWorkbenchPrecondition(err)) {
        throw err;
      }
    }

    const archive = await archiveWorkbench(args.runId, {
      allowPausedBudgetRun: true,
    });

    return {
      runStatus: "Abandoned",
      ref: snapshotRef ?? archive.archivedBranch,
    };
  }

  if (!args.decision.branchName) {
    throw new MaisterError(
      "PRECONDITION",
      "budget park export requires branchName",
    );
  }

  try {
    await snapshotWorkbenchCommit(args.runId, {
      commitMessage: `Budget park snapshot for ${args.runId}`,
      allowPausedBudgetRun: true,
    });
  } catch (err) {
    if (!isCleanWorkbenchPrecondition(err)) {
      throw err;
    }
  }

  const metadata = await getWorkbenchHandoffMetadata(args.runId, {
    allowPausedBudgetRun: true,
  });

  if (!metadata.defaultRemote) {
    throw new MaisterError(
      "PRECONDITION",
      `no git remote configured for budget park export: ${args.runId}`,
    );
  }

  const handoff = await createWorkbenchHandoffBranch(args.runId, {
    remote: metadata.defaultRemote,
    handoffBranch: args.decision.branchName,
    allowPausedBudgetRun: true,
  });

  await archiveWorkbench(args.runId, { allowPausedBudgetRun: true });

  return { runStatus: "Abandoned", ref: handoff.pushedRef };
}

// budget_breach (cost-budget governance ESCALATE rung): a human chooses
// `raise` or `abandon` on a run paused at a token/failure/wall-clock ceiling.
//  - abandon → fail the run terminally (run.failed, BUDGET_EXCEEDED); the task
//              returns to Backlog.
//  - raise   → write budget_state.ceilingOverride[scope] (additive — the
//              execution snapshot stays immutable), clear notified[scope] so the
//              raised band re-warns (E10), log budget_raised, then resume. The
//              raise amount is validated fail-CLOSED (positive int > the breached
//              limit) even though the budget axis itself fails open.
// Idempotent on a responded row. Human-actor-only (enforced in respondToHitl).
async function handleBudgetBreachResponse(args: {
  db: any;
  hitlRow: any;
  runRow: any;
  body: {
    optionId?: string;
    raiseTo?: unknown;
    response?: unknown;
    dropWorkspace?: unknown;
  };
  runId: string;
  hitlRequestId: string;
  startedAt: number;
  actor: HitlActor;
  recordSuccessAudit?: (db: any, statusCode: number) => Promise<void>;
  executionHosts: ExecutionHosts;
  restartPrincipal?: InteractiveTaskLaunchPrincipal;
}): Promise<NextResponse> {
  const {
    db,
    hitlRow,
    runRow,
    body,
    runId,
    hitlRequestId,
    startedAt,
    recordSuccessAudit,
    executionHosts,
  } = args;
  const breach = parseBudgetBreachSchema(hitlRow.schema);
  const scope = breach.scope as BudgetScope;
  const meter = breach.meter;
  const decision = parseBudgetBreachResponse(body, {
    breachedMeter: meter,
    breachedLimit: breach.limit,
  });

  if (decision.optionId === "restart")
    return handleBudgetRestartIntent({
      ...args,
      restartLaunch: (body as RespondInput["body"]).restartLaunch,
    });
  const availabilityContext = await loadBudgetBreachAvailabilityContext({
    db,
    runRow,
    runId,
  });
  const initialClaim = evaluateBudgetBreachClaim({
    storedResponse: hitlRow.response,
    respondedAt: hitlRow.respondedAt,
    incoming: decision,
  });
  const needsPreClaimChecks =
    initialClaim.kind === "fresh" || initialClaim.kind === "re-claimable";

  if (needsPreClaimChecks) {
    assertBudgetBreachOptionAvailable(decision.optionId, availabilityContext);
  }

  let reviewedExport: BudgetExport | undefined;

  if (decision.optionId === "park" && decision.mode === "export") {
    if (args.actor.kind !== "user" || args.actor.personalTokenId)
      throw new MaisterError(
        "UNAUTHORIZED",
        "Budget export requires an interactive user",
      );
    if (needsPreClaimChecks)
      reviewedExport = await preflightParkExportBranch({
        db,
        runId,
        pauseId: hitlRequestId,
        actorId: args.actor.userId,
        branchName: decision.branchName ?? "",
      });
  }

  const outcome = await db.transaction(async (tx: any) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const locked = await lockHitlRow(tx, hitlRequestId);

    if (!locked) {
      throw new MaisterError(
        "PRECONDITION",
        `hitl request not found: ${hitlRequestId}`,
      );
    }
    if (locked.respondedAt) {
      const claim = evaluateBudgetBreachClaim({
        storedResponse: locked.response,
        respondedAt: locked.respondedAt,
        incoming: decision,
      });

      if (claim.kind !== "idempotent") {
        throw new MaisterError(
          "CONFLICT",
          "budget_breach response already delivered with a different payload",
        );
      }
      const [r] = await tx
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, runId));

      return {
        transition: "already-delivered",
        runStatus: (r?.status as string | undefined) ?? runRow.status,
      } as const;
    }

    const claim = evaluateBudgetBreachClaim({
      storedResponse: locked.response,
      respondedAt: null,
      incoming: decision,
    });

    if (claim.kind === "conflict") {
      throw new MaisterError(
        "CONFLICT",
        "budget_breach response conflicts with the stored claim",
      );
    }

    if (claim.kind === "re-drive") {
      if (decision.optionId === "park") {
        return {
          transition: "park-claimed",
          parkExport:
            locked.response?.parkExport === undefined
              ? undefined
              : budgetExportSchema.parse(locked.response.parkExport),
          reDrive: true,
          stage: claim.stage,
          ref: budgetBreachClaimRef(locked.response),
        } as const;
      }
    }

    if (decision.optionId === "park") {
      await tx
        .update(hitlRequests)
        .set({
          response: {
            ...stagedBudgetDecision(decision, "preserving"),
            ...(reviewedExport ? { parkExport: reviewedExport } : {}),
          },
          respondedAt: null,
        })
        .where(eq(hitlRequests.id, hitlRequestId));

      return {
        transition: "park-claimed",
        parkExport: reviewedExport,
        reDrive: false,
        stage: "preserving",
        ref: null,
      } as const;
    }

    await tx
      .update(hitlRequests)
      .set({ response: decision, respondedAt: new Date() })
      .where(eq(hitlRequests.id, hitlRequestId));

    if (decision.optionId === "abandon") {
      await terminalizeBudgetRun({
        tx,
        runId,
        reason: "budget_abandoned",
        assignmentReason: "budget breach abandoned",
      });
      await recordSuccessAudit?.(tx, 200);

      return { transition: "abandoned" } as const;
    }

    // raise: merge the per-scope ceiling override + clear the per-scope notified
    // rung, CAS-guarded on the still-pausable status so a moved run is not raised.
    // Re-read budget_state under the lock so a concurrent warn-rung write is not
    // clobbered (the run is locked transitively via the hitl row + status CAS).
    const [current] = await tx
      .select({
        budgetState: runs.budgetState,
        executionPolicy: runs.executionPolicy,
      })
      .from(runs)
      .where(eq(runs.id, runId));
    const prior = (current?.budgetState ?? null) as BudgetState | null;
    const priorOverride: BudgetAxis = prior?.ceilingOverride ?? {};
    // Fail-open on an absent / malformed snapshot (same helper the watchdog
    // uses): no snapshot means no tree ceiling to couple against, not a 500.
    const snapshotBudget: BudgetAxis = budgetFromSnapshot(
      current?.executionPolicy,
    );
    const field = budgetMeterToPolicyField(meter);
    // Coupled raise: lifting `run` also lifts a `tree` ceiling seeded at the
    // same value (the unattended-default shape). Otherwise the unraised tree
    // ceiling becomes the stricter bound and TERMINATES the run one tick later
    // — tree scope has no escalate rung — undoing the raise the operator just
    // granted.
    const { override: nextOverride, coupledScopes } = coupledRaiseOverride({
      snapshotBudget,
      priorOverride,
      scope,
      field,
      newLimit: decision.newLimit,
    });
    const nextNotified = { ...(prior?.notified ?? {}) };

    delete nextNotified[scope];

    const nextState: BudgetState = {
      ceilingOverride: nextOverride,
      notified: nextNotified,
    };

    const raised = await tx
      .update(runs)
      .set({ budgetState: nextState })
      .where(
        and(
          eq(runs.id, runId),
          inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
        ),
      )
      .returning({ id: runs.id });

    if (raised.length === 0) {
      throw new MaisterError(
        "CONFLICT",
        `run ${runId} is no longer awaiting a budget-breach response`,
      );
    }

    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "budget breach raised",
    });
    logExecPolicyAction({
      runId,
      kind: "budget_raised",
      detail: { scope, meter, raiseTo: decision.newLimit, coupledScopes },
    });
    await recordSuccessAudit?.(tx, 200);

    return { transition: "raised" } as const;
  });

  if (outcome.transition === "already-delivered") {
    // Self-heal a lost post-commit resume (a crash between the respondedAt commit
    // and scheduleBudgetBreachResume): the run is still awaiting, so the
    // same-payload retry re-drives the SAME dispatcher the raise path uses — it
    // branches on run_kind (agent → respawn, flow → runFlow/resumeRun) AND covers
    // BOTH the NeedsInput (escalate) and NeedsInputIdle (terminate_restorable)
    // pauses. Idempotent: its status CAS / NeedsInput gate no-ops if the run
    // already advanced. The pre-fix flow+NeedsInput-only guard stranded a
    // restorable pause and mis-drove an agent retry through runFlow.
    if (
      outcome.runStatus === "NeedsInput" ||
      outcome.runStatus === "NeedsInputIdle"
    ) {
      await scheduleBudgetBreachResume({
        db,
        executionHosts,
        runId,
        runKind: runRow.runKind,
        stepId: hitlRow.stepId,
      });
    }

    return NextResponse.json({ ok: true, idempotent: true }, { status: 200 });
  }

  if (outcome.transition === "park-claimed") {
    let preservationRecorded = false;

    try {
      if (decision.optionId !== "park") {
        throw new MaisterError("CONFIG", "budget park decision lost narrowing");
      }

      if (
        outcome.parkExport &&
        (args.actor.kind !== "user" ||
          outcome.parkExport.actorId !== args.actor.userId ||
          outcome.parkExport.pauseId !== hitlRequestId)
      )
        budgetExportConflict();
      const parked =
        outcome.reDrive && outcome.stage === "terminalized"
          ? { runStatus: "Abandoned", ref: outcome.ref ?? null }
          : outcome.parkExport
            ? await exportBudgetPark(db, runId, outcome.parkExport)
            : await performBudgetPark({
                db,
                executionHosts,
                decision,
                runId,
                hitlRequestId,
              });

      if (!(outcome.reDrive && outcome.stage === "terminalized")) {
        await setBudgetBreachStage({
          db,
          hitlRequestId,
          decision,
          stage: "terminalized",
          ...(parked.ref ? { ref: parked.ref } : {}),
        });
      }

      preservationRecorded = true;

      const runStatus = await markBudgetParkedRun({
        db,
        runId,
        ref: parked.ref,
      });

      await setBudgetBreachStage({
        db,
        hitlRequestId,
        decision,
        stage: "terminalized",
        ...(parked.ref ? { ref: parked.ref } : {}),
        respondedAt: new Date(),
      });
      await addBudgetSystemCommentBestEffort({
        taskId: runRow.taskId ?? null,
        body: `Budget breach parked run ${runId}${
          parked.ref ? ` at ${parked.ref}` : ""
        }.`,
        runId,
        hitlRequestId,
        phase: "parked",
      });

      log.info(
        {
          runId,
          hitlRequestId,
          mode: decision.mode,
          ref: parked.ref,
          runStatus,
          latencyMs: Date.now() - startedAt,
        },
        "budget_breach parked — work preserved",
      );

      return NextResponse.json(
        { ok: true, runStatus, ref: parked.ref },
        { status: 200 },
      );
    } catch (err) {
      if (
        preservationRecorded ||
        (outcome.parkExport &&
          !(
            err instanceof MaisterError &&
            (err.details?.reason === "budget_export_rejected" ||
              err.details?.reason === "budget_export_unconfirmed")
          ))
      ) {
        log.warn(
          {
            runId,
            hitlRequestId,
            err: err instanceof Error ? err.message : String(err),
          },
          "[FIX:budget-breach-park] preservation recorded; leaving staged marker retryable",
        );

        throw err;
      }

      await setBudgetBreachStage({
        db,
        hitlRequestId,
        decision,
        stage: "failed",
        error: err instanceof Error ? err.message : String(err),
      });

      throw err;
    }
  }

  if (outcome.transition === "abandoned") {
    if (
      decision.optionId === "abandon" &&
      decision.dropWorkspace &&
      availabilityContext.hasOwnedWorkspace
    ) {
      try {
        await dropWorkbench(runId);
      } catch (err) {
        log.warn(
          {
            runId,
            hitlRequestId,
            err: err instanceof Error ? err.message : String(err),
          },
          "budget_breach dropWorkspace failed after abandon; TTL cleanup remains available",
        );
      }
    }

    log.info(
      {
        runId,
        hitlRequestId,
        optionId: decision.optionId,
        dropRequested:
          decision.optionId === "abandon" ? decision.dropWorkspace : false,
        latencyMs: Date.now() - startedAt,
      },
      "budget_breach abandoned — run Failed",
    );

    return NextResponse.json(
      { ok: true, runStatus: "Failed" },
      { status: 200 },
    );
  }

  // raise → resume the run (worktree preserved, effective ceiling lifted). The
  // wake mechanism branches on run_kind + the paused status (escalate=NeedsInput,
  // terminate_restorable=NeedsInputIdle) — ADR-106 extends the former flow-only
  // runFlow resume to agents (session/resume) and the idle restorable pause.
  await scheduleBudgetBreachResume({
    db,
    executionHosts,
    runId,
    runKind: runRow.runKind,
    stepId: hitlRow.stepId,
  });
  log.info(
    {
      runId,
      hitlRequestId,
      optionId: decision.optionId,
      scope,
      meter,
      previousLimit: breach.limit,
      newLimit: decision.optionId === "raise" ? decision.newLimit : null,
      runKind: runRow.runKind,
      latencyMs: Date.now() - startedAt,
    },
    "budget_breach raised — resuming",
  );

  // runStatus is the pre-resume paused status hint; the resume runs async and the
  // client observes the live status via the stream (the contract stays NeedsInput
  // for back-compat — a restorable run is NeedsInputIdle but resume-in-progress is
  // the meaningful signal).
  return NextResponse.json(
    { ok: true, runStatus: "NeedsInput", state: "resume-in-progress" },
    { status: 202 },
  );
}

// ADR-108 (M40): respond to a guardrail trip (NeedsInput hook_trip HITL). A
// resume-or-abort decision (like infra_recovery / budget_breach), routed through
// each run_kind's EXISTING resume path: flow → scheduleResume (runFlow does the
// NeedsInput→Running CAS); agent → CAS the run Running in-tx then respawn via
// startAgentSession. abort → terminal Failed. Human-actor-only is enforced at
// the respondToHitl chokepoint. scratch never produces a hook_trip HITL (D2).
async function handleHookTripResponse(args: {
  db: any;
  hitlRow: any;
  runRow: any;
  body: { optionId?: string };
  runId: string;
  hitlRequestId: string;
  startedAt: number;
  recordSuccessAudit?: (db: any, statusCode: number) => Promise<void>;
}): Promise<NextResponse> {
  const {
    db,
    runRow,
    body,
    runId,
    hitlRequestId,
    startedAt,
    recordSuccessAudit,
  } = args;
  const decision = body.optionId;

  if (decision !== "resume" && decision !== "abort") {
    throw new MaisterError(
      "PRECONDITION",
      'hook_trip response requires optionId "resume" or "abort"',
    );
  }

  const isAgent = runRow.runKind === "agent";

  const outcome = await db.transaction(async (tx: any) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const locked = await lockHitlRow(tx, hitlRequestId);

    if (!locked) {
      throw new MaisterError(
        "PRECONDITION",
        `hitl request not found: ${hitlRequestId}`,
      );
    }
    if (locked.respondedAt) {
      if (locked.response?.optionId && locked.response.optionId !== decision)
        throw new MaisterError(
          "CONFLICT",
          "hook_trip already has a different decision",
        );
      const [r] = await tx
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, runId));

      return {
        transition: "already-delivered",
        runStatus: (r?.status as string | undefined) ?? runRow.status,
      } as const;
    }

    await tx
      .update(hitlRequests)
      .set({ respondedAt: new Date(), response: { optionId: decision } })
      .where(eq(hitlRequests.id, hitlRequestId));

    if (decision === "abort") {
      const terminal = await tx
        .update(runs)
        .set({ status: "Failed", endedAt: new Date() })
        .where(
          and(
            eq(runs.id, runId),
            inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
          ),
        )
        .returning({
          projectId: runs.projectId,
          taskId: runs.taskId,
          flowId: runs.flowId,
          runKind: runs.runKind,
          parentRunId: runs.parentRunId,
        });

      if (terminal.length > 0) {
        if (terminal[0].runKind === "flow")
          await closeFlowNodeQuestions(tx, runId, "hook trip aborted");
        await releaseAssignmentForRun(tx, runId, "failed");
      }

      if (terminal.length > 0 && terminal[0].projectId) {
        await emitWebhookEvent({
          db: tx,
          type: "run.failed",
          projectId: terminal[0].projectId,
          runId,
          data: { errorCode: "PRECONDITION", reason: "hook_trip_abandoned" },
        });
        await emitDomainEvent({
          db: tx,
          kind: "run.failed",
          projectId: terminal[0].projectId,
          runId,
          taskId: terminal[0].taskId,
          actor: { type: "system", id: null },
          parentRunId: terminal[0].parentRunId,
          cause: {
            code: "PRECONDITION",
            reason: "hook_trip_abandoned",
            source: "hitl",
          },
          payload: {
            runId,
            taskId: terminal[0].taskId,
            flowId: terminal[0].flowId,
            runKind: terminal[0].runKind,
            reason: "hook_trip_abandoned",
          },
        });
      }
      await systemCloseActiveAssignmentsForRun({
        db: tx,
        runId,
        reason: "hook_trip aborted",
      });
      await recordSuccessAudit?.(tx, 200);

      return { transition: "aborted" } as const;
    }

    // resume: the run is left NeedsInput|NeedsInputIdle here for BOTH run kinds.
    // The runner owns NeedsInput→Running on resume — flow via runFlow's own CAS,
    // agent via claimAndResumeAgentRun (off the response path). Keeping the run
    // awaiting until the claim lands is the durable re-drive signal: a
    // same-payload retry whose prior handoff was lost re-drives from the
    // already-delivered branch (mirrors the flow self-heal). No in-tx Running
    // flip — that flip destroyed the agent re-drive signal and stranded a lost
    // handoff as a fake Running run until reconcile crashed it.
    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "hook_trip resumed",
    });
    await recordSuccessAudit?.(tx, 202);

    return { transition: "resume" } as const;
  });

  if (outcome.transition === "already-delivered") {
    // Self-heal a crash between the respondedAt commit and the post-commit
    // resume handoff: the run was left awaiting, so a same-payload retry is the
    // durable recovery path. Re-drive the run_kind's resume — idempotent: the
    // agent claim CAS / runFlow's NeedsInput gate no-ops if the run already
    // advanced. (A stranded post-claim Running agent run is recovered by
    // reconcile.)
    if (
      isAgent &&
      (outcome.runStatus === "NeedsInput" ||
        outcome.runStatus === "NeedsInputIdle")
    ) {
      claimAndResumeAgentRun(runId, db);
    } else if (!isAgent && outcome.runStatus === "NeedsInput") {
      scheduleResume(runId);
    }

    return NextResponse.json(
      { ok: true, runStatus: outcome.runStatus, idempotent: true },
      { status: 200 },
    );
  }

  if (outcome.transition === "aborted") {
    log.info(
      { runId, hitlRequestId, decision, latencyMs: Date.now() - startedAt },
      "hook_trip aborted — run Failed",
    );

    return NextResponse.json(
      { ok: true, runStatus: "Failed" },
      { status: 200 },
    );
  }

  // resume → re-enter the run through its run_kind's resume path. The run is
  // left awaiting; the runner owns NeedsInput→Running (agent claim / runFlow).
  if (isAgent) {
    claimAndResumeAgentRun(runId, db);
  } else {
    scheduleResume(runId);
  }

  log.info(
    {
      runId,
      hitlRequestId,
      decision,
      runKind: runRow.runKind,
      latencyMs: Date.now() - startedAt,
    },
    "hook_trip resumed — re-entering run",
  );

  return NextResponse.json(
    { ok: true, runStatus: "NeedsInput", state: "resume-in-progress" },
    { status: 202 },
  );
}

// ADR-161: respond to an operator node interrupt (a NeedsInput node_interrupt
// HITL). Four server-owned options; human-actor-only is enforced at the
// respondToHitl chokepoint above.
//
//   resume       → leave the run awaiting and scheduleResume; the runner owns
//                  NeedsInput→Running and the agent continues the SAME attempt
//                  via session/resume, so context is preserved.
//   restart_node → close the parked attempt `Reworked` with
//                  decision='operator_interrupt' and let runGraph append a
//                  FRESH attempt (because the closing status is Reworked, not
//                  NeedsInput, `reusesCurrentAttempt` is false — that is the
//                  mechanism this design rests on).
//   restart_from → same, targeting an earlier node, plus downstream staling.
//   stop         → the existing terminal stop; no new stop semantics.
//
// The workspace policy is applied against the target's checkpoint_ref BEFORE
// the ledger transaction (the M30 rework X-ATOMIC ordering), so a crash between
// the two is idempotent on retry. A missing checkpoint_ref degrades to `keep`
// with a WARN — never a guess.
/** How an answered interrupt's resume was claimed. `deferred`: the flow pool
 * is full or the host is pressured — the answer is recorded and the sweep
 * re-drives the claim (W4). An interrupt resume is never queued as
 * `resume_requested_at`: the C3 promotion re-enters through crash recovery,
 * which would abandon the parked attempt. */
export type NodeInterruptResumeClaim = "ready" | "deferred" | "noop";

/** ADR-183 N11: resume a parked interrupt on its own attempt. `NeedsInput`
 * still holds its generation and slot; an idle run mints the next generation
 * through `markResumed`, whose hook rebinds the attempt and its ACP handle. */
export async function claimNodeInterruptResume(
  db: any,
  runId: string,
  executionHosts?: ExecutionHosts,
): Promise<NodeInterruptResumeClaim> {
  const [current] = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));

  if (current?.status === "NeedsInput") {
    scheduleResume(runId);

    return "ready";
  }
  if (current?.status !== "NeedsInputIdle") return "noop";
  const hosts = executionHosts ?? createExecutionHosts({ db });
  const placementHost = await resolveRunPlacementHost(db, runId, {
    transport: hosts.transport,
  });
  const claim = await db.transaction(
    async (tx: any): Promise<NodeInterruptResumeClaim> => {
      await takeSchedulerLock(tx);
      const { cap, fence } = await effectivePoolCap(tx, "flow");

      if ((await countLiveRuns(tx, "flow")) >= cap) {
        log.info(
          { runId, cap, fence },
          "node_interrupt resume deferred — flow pool full or host pressured",
        );

        return "deferred";
      }
      const resumed = await markResumed(runId, {
        db: tx,
        placement: { host: placementHost, transport: hosts.transport },
      });

      return resumed.ok ? "ready" : "noop";
    },
  );

  if (claim === "ready") scheduleResume(runId);

  return claim;
}

/** Conflict with ACK's FOR UPDATE while allowing assignment-event FK KEY SHARE.
 * Restart closes and holds human assignments before placement upgrades this lock. */
async function lockNodeInterruptRun(
  tx: LaunchDb,
  runId: string,
): Promise<void> {
  await tx
    .select({ id: runs.id })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("no key update");
}

/** ADR-183 D-M2: the `resume` answer to a `node_interrupt`, extracted so the
 * operator's route (through `respondToHitl`, a human actor) and the sweep's
 * auto-resume of a host-paused node (`system`, server-internal — never a
 * `HitlActor`, never a route) apply the SAME transition. */
export async function applyNodeInterruptResume(
  db: any,
  args: {
    runId: string;
    hitlRequestId: string;
    actor: NodeInterruptActor;
    recordSuccessAudit?: (db: any, statusCode: number) => Promise<void>;
    executionHosts?: ExecutionHosts;
  },
): Promise<{
  transition: "resume" | "already-delivered";
  runStatus: string;
  claim: NodeInterruptResumeClaim;
}> {
  const { runId, hitlRequestId, actor } = args;
  const answered = await db.transaction(async (tx: any) => {
    await lockNodeInterruptRun(tx, runId);
    const locked = await lockHitlRow(tx, hitlRequestId);

    if (!locked || locked.runId !== runId || locked.kind !== "node_interrupt") {
      throw new MaisterError(
        "PRECONDITION",
        `node_interrupt request not found: ${hitlRequestId}`,
      );
    }
    if (locked.respondedAt) return "already-delivered" as const;
    const cause =
      (locked.schema as { cause?: unknown } | null)?.cause === "host_pressure"
        ? "host_pressure"
        : "operator";

    await tx
      .update(hitlRequests)
      .set({
        respondedAt: new Date(),
        response: { optionId: "resume", actor, cause },
      })
      .where(eq(hitlRequests.id, hitlRequestId));
    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "node_interrupt resumed",
    });
    await args.recordSuccessAudit?.(tx, 202);

    return "resume" as const;
  });
  const claim = await claimNodeInterruptResume(db, runId, args.executionHosts);
  const [run] = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));

  return {
    transition: answered,
    runStatus: (run?.status as string | undefined) ?? "NeedsInput",
    claim,
  };
}

// ADR-183 D-M2: at most this many host-paused interrupts are resumed per
// sweep tick, oldest first; a row whose resume throws this many times is left
// to the operator (poison policy — the count is per process).
export const HOST_PRESSURE_RESUME_BATCH = 25;
const interruptResumeBackoff = createResumeBackoff();

export type HostPausedInterruptSummary = {
  resumed: number;
  redriven: number;
  resumeFailures: string[];
};

function noteInterruptResumeFailure(
  summary: HostPausedInterruptSummary,
  row: { runId: string; hitlRequestId: string },
  err: unknown,
): void {
  const { failures, stuck } = interruptResumeBackoff.failed(row.hitlRequestId);
  const fields = {
    runId: row.runId,
    hitlRequestId: row.hitlRequestId,
    failures,
    err: err instanceof Error ? err.message : String(err),
  };

  log.warn(fields, "run-host-pressure-resume-failed");
  if (stuck) log.error(fields, "run-host-pressure-resume-stuck");
  if (failures >= RESUME_STUCK_FAILURES)
    summary.resumeFailures.push(row.hitlRequestId);
}

/** ADR-183 D-M2 / W4, run by the `system_sweep` after its health sample.
 *
 * `autoResume` (the host reports no pressure): answer every open host-paused
 * interrupt `resume` as `system`, through the same application an operator's
 * answer takes — never through `respondToHitl`, whose ADR-161 machine-actor
 * exclusion stays untouched. The re-drive (every tick): claim again for an
 * interrupt answered `resume` whose run is still parked — a crash after the
 * answer, or a claim the full pool or the pressure fence deferred.
 */
export async function resumeHostPausedInterrupts(
  db: any,
  opts: { autoResume: boolean; executionHosts?: ExecutionHosts },
): Promise<HostPausedInterruptSummary> {
  const summary: HostPausedInterruptSummary = {
    resumed: 0,
    redriven: 0,
    resumeFailures: [],
  };

  interruptResumeBackoff.startTick();
  if (opts.autoResume) {
    const open: Array<{
      runId: string;
      hitlRequestId: string;
      createdAt: Date;
    }> = await db
      .select({
        runId: hitlRequests.runId,
        hitlRequestId: hitlRequests.id,
        createdAt: hitlRequests.createdAt,
      })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.kind, "node_interrupt"),
          isNull(hitlRequests.respondedAt),
          sql`${hitlRequests.schema}->>'cause' = 'host_pressure'`,
        ),
      )
      .orderBy(asc(hitlRequests.createdAt))
      .limit(HOST_PRESSURE_RESUME_BATCH);

    for (const row of open) {
      if (!interruptResumeBackoff.due(row.hitlRequestId)) continue;
      try {
        await applyNodeInterruptResume(db, {
          runId: row.runId,
          hitlRequestId: row.hitlRequestId,
          actor: { type: "system" },
          executionHosts: opts.executionHosts,
        });
        interruptResumeBackoff.succeeded(row.hitlRequestId);
        summary.resumed += 1;
        log.info(
          {
            runId: row.runId,
            hitlRequestId: row.hitlRequestId,
            pressuredForMs: Math.max(0, Date.now() - row.createdAt.getTime()),
          },
          "run-host-pressure-resumed",
        );
      } catch (err) {
        noteInterruptResumeFailure(summary, row, err);
      }
    }
  }

  const answered = await db.execute(sql`
    SELECT r.id AS "runId", h.id AS "hitlRequestId"
      FROM runs r
      JOIN LATERAL (
        SELECT id, kind, step_id, responded_at, response
          FROM hitl_requests
         WHERE run_id = r.id
         ORDER BY created_at DESC
         LIMIT 1
      ) h ON true
     WHERE r.run_kind = 'flow'
       AND r.status IN ('NeedsInput', 'NeedsInputIdle')
       AND h.kind = 'node_interrupt'
       AND h.step_id = r.current_step_id
       AND h.responded_at IS NOT NULL
       AND h.response->>'optionId' = 'resume'
     LIMIT ${HOST_PRESSURE_RESUME_BATCH}
  `);

  for (const row of (answered.rows ?? []) as Array<{
    runId: string;
    hitlRequestId: string;
  }>) {
    if (!interruptResumeBackoff.due(row.hitlRequestId)) continue;
    try {
      if (
        (await claimNodeInterruptResume(db, row.runId, opts.executionHosts)) ===
        "ready"
      )
        summary.redriven += 1;
      interruptResumeBackoff.succeeded(row.hitlRequestId);
    } catch (err) {
      noteInterruptResumeFailure(summary, row, err);
    }
  }

  return summary;
}

async function handleNodeInterruptResponse(args: {
  db: any;
  hitlRow: any;
  runRow: any;
  body: {
    optionId?: string;
    workspacePolicy?: string;
    targetNodeId?: string;
    correction?: string;
  };
  runId: string;
  hitlRequestId: string;
  startedAt: number;
  recordSuccessAudit?: (db: any, statusCode: number) => Promise<void>;
  executionHosts: ExecutionHosts;
  actor: HitlActor;
}): Promise<NextResponse> {
  const {
    db,
    hitlRow,
    runRow,
    body,
    runId,
    hitlRequestId,
    startedAt,
    recordSuccessAudit,
    executionHosts,
    actor,
  } = args;
  const optionId = body.optionId;

  if (
    optionId !== "resume" &&
    optionId !== "restart_node" &&
    optionId !== "restart_from" &&
    optionId !== "stop"
  ) {
    throw new MaisterError(
      "PRECONDITION",
      'node_interrupt response requires optionId "resume", "restart_node", "restart_from", or "stop"',
    );
  }

  const interruptedNodeId = hitlRow.stepId as string;

  if (optionId === "stop") {
    // Delegates to the existing terminal stop — no new stop semantics.
    const { stopWorkbenchRun } =
      await import("@/lib/workbench-lifecycle/service");

    const outcome = await db.transaction(async (tx: any) => {
      await lockNodeInterruptRun(tx, runId);
      const locked = await lockHitlRow(tx, hitlRequestId);

      if (!locked) {
        throw new MaisterError(
          "PRECONDITION",
          `hitl request not found: ${hitlRequestId}`,
        );
      }
      if (locked.respondedAt) {
        const [r] = await tx
          .select({ status: runs.status })
          .from(runs)
          .where(eq(runs.id, runId));

        return {
          transition: "already-delivered",
          runStatus: (r?.status as string | undefined) ?? runRow.status,
        } as const;
      }

      await tx
        .update(hitlRequests)
        .set({ respondedAt: new Date() })
        .where(eq(hitlRequests.id, hitlRequestId));
      await systemCloseActiveAssignmentsForRun({
        db: tx,
        runId,
        reason: "node_interrupt stopped",
      });
      await recordSuccessAudit?.(tx, 200);

      return { transition: "stop" } as const;
    });

    // Self-heal a crash (or a failed teardown) between the respondedAt commit
    // and the stop handoff: the marker is consumed but the run is still live,
    // so a same-payload retry is the durable recovery path. Gated on the run
    // still being stoppable — re-driving a run already parked at Review would
    // be refused by the lifecycle policy, stranding the retry forever.
    if (outcome.transition === "already-delivered") {
      if (isStoppableRunStatus(outcome.runStatus)) {
        await stopWorkbenchRun(runId);
      }

      return NextResponse.json(
        { ok: true, runStatus: "Review", idempotent: true },
        { status: 200 },
      );
    }

    // Outside the marker commit: a teardown failure surfaces as a typed error
    // the operator can retry (the panel keeps its hitlRequestId and re-enters
    // through the already-delivered branch above), instead of silently leaving
    // a consumed request on a still-running run.
    await stopWorkbenchRun(runId);

    log.info(
      { runId, hitlRequestId, optionId, latencyMs: Date.now() - startedAt },
      "node_interrupt stopped — delegated to the existing terminal stop",
    );

    return NextResponse.json(
      { ok: true, runStatus: "Review" },
      { status: 200 },
    );
  }

  // Ledger-derived eligibility for restart_from. The static graph has cycles,
  // so "earlier" is not derivable from topology — only from what actually ran.
  const ledger = await getNodeAttemptsForRun(runId, db);
  const targetNodeId =
    optionId === "restart_from" ? body.targetNodeId : interruptedNodeId;

  if (optionId === "restart_from") {
    if (typeof targetNodeId !== "string" || targetNodeId.length === 0) {
      throw new MaisterError(
        "PRECONDITION",
        "restart_from requires a targetNodeId",
      );
    }

    const ranBefore = ledger.some(
      (r: { nodeId: string }) => r.nodeId === targetNodeId,
    );

    if (!ranBefore || targetNodeId === interruptedNodeId) {
      throw new MaisterError(
        "PRECONDITION",
        `node ${targetNodeId} has no prior attempt in this run — forward skips are not supported`,
      );
    }
  }

  const workspacePolicy = body.workspacePolicy ?? "keep";

  if (!WORKSPACE_POLICY_IDS.includes(workspacePolicy as never)) {
    throw new MaisterError(
      "PRECONDITION",
      `unknown workspacePolicy "${workspacePolicy}"`,
    );
  }

  if (optionId === "resume") {
    // The human-only guard above refused every other actor; the system's own
    // answer never comes through here (ADR-183 D11), so none maps to it.
    if (actor.kind !== "user")
      throw new MaisterError(
        "UNAUTHORIZED",
        "a node_interrupt-kind HITL request requires a human actor",
      );
    const outcome = await applyNodeInterruptResume(db, {
      runId,
      hitlRequestId,
      actor: { type: "user", id: actor.userId },
      recordSuccessAudit,
      executionHosts,
    });

    // Self-heal a crash between the respondedAt commit and the resume handoff
    // (CB3): a same-payload retry re-drives the claim. Idempotent — the claim
    // no-ops once the run advanced.
    if (outcome.transition === "already-delivered") {
      return NextResponse.json(
        { ok: true, runStatus: outcome.runStatus, idempotent: true },
        { status: 200 },
      );
    }

    log.info(
      {
        runId,
        hitlRequestId,
        optionId,
        claim: outcome.claim,
        latencyMs: Date.now() - startedAt,
      },
      "node_interrupt resumed — same attempt continues via session/resume",
    );

    return NextResponse.json(
      {
        ok: true,
        runStatus: outcome.runStatus,
        // `resume-queued`: answered, waiting for a slot or for the host to
        // admit new work; the sweep's re-drive claims it (ADR-183 D12).
        state:
          outcome.claim === "deferred" ? "resume-queued" : "resume-in-progress",
      },
      { status: 202 },
    );
  }

  // --- restart_node / restart_from ------------------------------------------
  // ADR-175: the OPERATOR budget — one decision, deliberately. Widening this to
  // `NON_CORRECTION_DECISIONS` would charge crashes to the operator's restart
  // allowance. See the sibling guard in `node-interrupt.ts`.
  const restartCount = ledger.filter(
    (r: { decision: string | null }) =>
      r.decision === OPERATOR_INTERRUPT_DECISION,
  ).length;
  const cap = maxOperatorRestarts();

  if (restartCount >= cap) {
    log.warn(
      { runId, restartCount, cap },
      "[node-interrupt] operator-restart safety cap reached",
    );

    throw new MaisterError(
      "CONFLICT",
      `this run has already used ${restartCount} operator restarts (MAISTER_MAX_OPERATOR_RESTARTS=${cap})`,
    );
  }

  // RESOLVE the workspace policy here (read-only) but APPLY it only after the
  // response marker is committed. `fresh-attempt` is `reset --hard` + `git clean
  // -fd`; running it before the HITL row is locked let a replayed or losing
  // concurrent request destroy the operator's work and only then discover the
  // request was already answered — possibly by a `resume` that wanted the work
  // kept. The claim is the gate; the git op is the consequence.
  //
  // A missing checkpoint_ref degrades to `keep` with a WARN; it is never
  // guessed, because rewinding to the wrong commit would destroy the operator's
  // work rather than merely failing. The degrade is decided here so the value
  // actually applied is the value persisted on the response.
  let effectiveWorkspacePolicy = workspacePolicy;
  let resolvedCheckpointRef: string | null = null;
  let resolvedWorktreePath: string | null = null;
  let addressedCheckpoint: string | null = null;

  if (workspacePolicy !== "keep") {
    const targetCheckpointRef = (
      ledger.filter(
        (r: { nodeId: string }) => r.nodeId === targetNodeId,
      ) as Array<{ checkpointRef: string | null }>
    )
      .map((r) => r.checkpointRef)
      .filter((ref): ref is string => typeof ref === "string" && ref.length > 0)
      .at(-1);
    // `runs` has no worktree_path — it lives on `workspaces`.
    const workspaceRows = await db
      .select({
        worktreePath: workspaces.worktreePath,
        ownershipKind: workspaces.ownershipKind,
      })
      .from(workspaces)
      .where(eq(workspaces.runId, runId));

    const worktreePath = workspaceRows[0]?.worktreePath as
      string | null | undefined;

    if (workspaceRows[0]?.ownershipKind === "host_owned") {
      if (!targetCheckpointRef || !targetNodeId)
        throw new MaisterError(
          "CHECKPOINT",
          "The interrupted target has no retained checkpoint",
          {
            details: { reason: "workspace_checkpoint_unknown" },
          },
        );
      addressedCheckpoint = targetCheckpointRef;
    } else if (!targetCheckpointRef || !worktreePath) {
      log.warn(
        { runId, targetNodeId, workspacePolicy },
        "[node-interrupt] no checkpoint_ref for the target — degrading workspace policy to keep",
      );
      effectiveWorkspacePolicy = "keep";
    } else {
      resolvedCheckpointRef = targetCheckpointRef;
      resolvedWorktreePath = worktreePath;
    }
  }

  // The pinned graph, needed to derive the stale set for a jump-back. Loaded
  // before the transaction — a manifest read has no business inside it. Only
  // `restart_from` needs it; `restart_node` stales nothing.
  // Dynamically imported: `runner-graph` drags the supervisor client in behind
  // it, and a top-level import would pull that whole tree into every consumer
  // of this module. Same reason `applyWorkspacePolicy` is imported lazily.
  const staleSet =
    targetNodeId !== interruptedNodeId
      ? await (async () => {
          const target = targetNodeId as string;

          try {
            const { loadRunManifest } =
              await import("@/lib/queries/run-manifest");
            const loaded = await loadRunManifest(runId, db);

            if (!loaded?.manifest) return [target];
            const { compileManifest } =
              await import("@/lib/flows/graph/compile");
            const { downstreamOf } =
              await import("@/lib/flows/graph/runner-graph");

            return [
              target,
              ...downstreamOf(compileManifest(loaded.manifest), target),
            ];
          } catch (err) {
            // Degrade to the target alone rather than refusing the restart: an
            // unreadable manifest must not strand the operator. Logged loudly —
            // downstream evidence is then left standing and needs a manual look.
            log.error(
              {
                runId,
                targetNodeId,
                err: err instanceof Error ? err.message : String(err),
              },
              "[node-interrupt] could not derive the downstream stale set — staling the target only",
            );

            return [target];
          }
        })()
      : null;

  // Applied only after the marker commit, and only by the request that WON the
  // row. Idempotent by construction: `reset --hard <ref>^` + `clean -fd` against
  // the same ref converges, so a retry that lost its prior handoff re-drives it.
  async function applyResolvedWorkspacePolicy(): Promise<void> {
    if (
      effectiveWorkspacePolicy === "keep" ||
      !resolvedCheckpointRef ||
      !resolvedWorktreePath
    ) {
      return;
    }

    const { applyWorkspacePolicy } =
      await import("@/lib/flows/graph/workspace-checkpoint");

    await applyWorkspacePolicy({
      policy: effectiveWorkspacePolicy as never,
      worktreePath: resolvedWorktreePath,
      checkpointRef: resolvedCheckpointRef,
    });
    log.info(
      { runId, targetNodeId, workspacePolicy: effectiveWorkspacePolicy },
      "[node-interrupt] workspace policy applied against the target checkpoint",
    );
  }

  // ADR-166 D3: a restart appends a fresh attempt under a NEW driver generation;
  // the host is resolved before the claim so an unavailable host refuses the
  // restart whole instead of recording a decision no driver can pick up.
  const placementHost = await resolveRunPlacementHost(db, runId, {
    transport: executionHosts.transport,
  });

  const outcome = await db.transaction(async (tx: any) => {
    await lockNodeInterruptRun(tx, runId);
    const locked = await lockHitlRow(tx, hitlRequestId);

    if (!locked) {
      throw new MaisterError(
        "PRECONDITION",
        `hitl request not found: ${hitlRequestId}`,
      );
    }
    if (locked.respondedAt) {
      const [r] = await tx
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, runId));
      const stored = (locked.response ?? {}) as {
        optionId?: string;
        workspacePolicy?: string;
        targetNodeId?: string;
      };

      return {
        transition: "already-delivered",
        runStatus: (r?.status as string | undefined) ?? runRow.status,
        // Only a byte-identical retry may re-drive the destructive half. A
        // request that lost the race carries a DIFFERENT decision, and applying
        // its workspace policy would rewind work the winning decision kept.
        sameDecision:
          stored.optionId === optionId &&
          stored.workspacePolicy === effectiveWorkspacePolicy &&
          stored.targetNodeId === targetNodeId,
      } as const;
    }

    // The parked attempt is resolved INSIDE the lock, after the
    // already-delivered check. Resolving it earlier made a legitimate
    // same-payload retry fail `PRECONDITION` — the first response had already
    // flipped the attempt to `Reworked`, so the precondition fired before the
    // idempotent branch was ever reached.
    const parkedRows: Array<{ id: string }> = await tx
      .select({ id: nodeAttempts.id })
      .from(nodeAttempts)
      .where(
        and(
          eq(nodeAttempts.runId, runId),
          eq(nodeAttempts.nodeId, interruptedNodeId),
          eq(nodeAttempts.status, "NeedsInput"),
        ),
      )
      .orderBy(asc(nodeAttempts.attempt));
    const parked = parkedRows.at(-1);

    if (!parked) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} has no parked attempt at ${interruptedNodeId} to restart`,
      );
    }

    let addressedRestore:
      { checkpointId: string; actorId: string; attemptId: string } | undefined;

    if (addressedCheckpoint) {
      if (actor.kind !== "user" || !targetNodeId)
        throw new MaisterError(
          "UNAUTHORIZED",
          "A human restart decision is required",
        );
      const { verifiedAttemptCheckpoint } =
        await import("@/lib/execution-host/workspace-checkpoint");
      const checkpoint = await verifiedAttemptCheckpoint(
        tx,
        runId,
        targetNodeId,
      );

      if (checkpoint.ref !== addressedCheckpoint)
        throw new MaisterError(
          "CHECKPOINT",
          "The interrupted target checkpoint changed",
          {
            details: { reason: "workspace_checkpoint_unknown" },
          },
        );
      addressedRestore = {
        checkpointId: checkpoint.id,
        actorId: actor.userId,
        attemptId: parked.id,
      };
    }
    // The operator's correction is persisted as the HITL RESPONSE — its natural
    // home — and read back at prompt-build time by the runner. It is never a
    // template variable and never touches `commentsVar`.
    await tx
      .update(hitlRequests)
      .set({
        respondedAt: new Date(),
        response: {
          optionId,
          workspacePolicy: effectiveWorkspacePolicy,
          targetNodeId,
          ...(addressedRestore ? { addressedRestore } : {}),
          ...(typeof body.correction === "string" && body.correction.length > 0
            ? { correction: body.correction.slice(0, OPERATOR_CORRECTION_MAX) }
            : {}),
        },
      })
      .where(eq(hitlRequests.id, hitlRequestId));

    // `Reworked` (not `NeedsInput`) is load-bearing: it makes
    // `reusesCurrentAttempt` false, so runGraph appends a FRESH attempt.
    await markNodeReworked(
      parked.id,
      {
        decision: OPERATOR_INTERRUPT_DECISION,
        workspacePolicy: effectiveWorkspacePolicy as never,
      },
      tx,
    );

    // Stale downstream only when the operator jumped BACK — restarting the same
    // node re-runs it and its own gates without invalidating anything upstream.
    //
    // `markDownstreamStale` stales exactly the ids it is GIVEN; it derives
    // nothing. Passing only the target left every node between the target and
    // the interrupted node `Succeeded` with `passed` gates — evidence produced
    // by a run state the jump-back just invalidated. `downstreamOf` excludes its
    // start node, so the gate-bearing target is re-added explicitly, matching
    // both the ADR-030 takeover and the ADR-160 rework-claim returns.
    if (staleSet) {
      await markDownstreamStale(runId, staleSet, tx);
    }

    await tx
      .update(runs)
      .set({ currentStepId: targetNodeId })
      .where(eq(runs.id, runId));

    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "node_interrupt restarted",
    });
    await mintPlacement(tx, {
      runId,
      reason: "node_interrupt",
      host: placementHost,
    });
    await recordSuccessAudit?.(tx, 202);

    return { transition: "restart" } as const;
  });

  if (outcome.transition === "already-delivered") {
    // Only a byte-identical retry re-drives the destructive half; a losing
    // concurrent request returns without touching the worktree, because the
    // stored decision — not this request's payload — is what the run acts on.
    if (outcome.sameDecision) {
      await applyResolvedWorkspacePolicy();

      const resume = await claimGraphResumeSlot(db, runId, args.executionHosts);

      if (resume === "ready") scheduleResume(runId);
    } else {
      log.warn(
        { runId, hitlRequestId, optionId },
        "[node-interrupt] request lost the response race and carries a different decision — no workspace mutation",
      );
    }

    return NextResponse.json(
      { ok: true, runStatus: outcome.runStatus, idempotent: true },
      { status: 200 },
    );
  }

  await applyResolvedWorkspacePolicy();

  // NOT bare scheduleResume: the keep-alive sweeper may have idled the run to
  // NeedsInputIdle while the operator was deciding, and runFlow only claims
  // NeedsInput. claimGraphResumeSlot is the cap-safe claim that un-idles first
  // (or defers at cap), so an answer given after the sweep still wakes the run.
  const resume = await claimGraphResumeSlot(db, runId, args.executionHosts);

  if (resume === "ready") scheduleResume(runId);
  log.info(
    {
      runId,
      hitlRequestId,
      optionId,
      interruptedNodeId,
      targetNodeId,
      workspacePolicy,
      correctionChars: body.correction?.length ?? 0,
      latencyMs: Date.now() - startedAt,
    },
    "node_interrupt restart recorded — fresh attempt will be appended",
  );

  return NextResponse.json(
    { ok: true, runStatus: "NeedsInput", state: "restart-scheduled" },
    { status: 202 },
  );
}

type AgentQuestionResponseOutcome = (
  | { kind: "replayed"; reTriggerMode: "agent" | "triage" }
  | {
      kind: "answered";
      reTriggerMode: "agent" | "triage";
      supersededCount: number;
    }
) & { continuesSourceRun?: boolean; sourceRunStatus?: string };

async function handleAgentQuestionResponse(
  args: HandlerArgs,
): Promise<NextResponse> {
  const { db, hitlRow, runRow, body, runId, hitlRequestId, startedAt } = args;

  const humanActor = args.actor;

  if (humanActor.kind !== "user") {
    throw new MaisterError(
      "UNAUTHORIZED",
      "an agent_question HITL request requires a human actor",
    );
  }
  if (body.response === undefined) {
    throw new MaisterError(
      "CONFIG",
      "response is required for kind=agent_question",
    );
  }
  if (typeof hitlRow.taskId !== "string" || hitlRow.taskId.length === 0) {
    throw new MaisterError(
      "PRECONDITION",
      "agent_question is missing its task binding",
    );
  }

  // Clarification options are suggestions. Validate the human's own answer
  // before locking/mutating without widening Flow forms or result contracts.
  assertAgentQuestionResponse(body.response, hitlRow.schema);
  const response = canonicalStructuredAskResponse(
    hitlRow.schema,
    body.response,
  );
  const additionalNote = parseHumanAnswerNote(body.additionalNote);
  const taskId = hitlRow.taskId;

  const outcome: AgentQuestionResponseOutcome = await db.transaction(
    async (tx: any) => {
      // Source run → task → request matches qualifier publication and finalization.
      const sourceRows = await tx
        .select({
          status: runs.status,
          runKind: runs.runKind,
          agentKind: runs.agentKind,
        })
        .from(runs)
        .where(eq(runs.id, runId))
        .for("update");
      const source = sourceRows[0];

      const taskRows = await tx
        .select({
          id: tasks.id,
          projectId: tasks.projectId,
          number: tasks.number,
          title: tasks.title,
        })
        .from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.projectId, runRow.projectId)))
        .for("update");
      const task = taskRows[0];

      if (!task) {
        throw new MaisterError("PRECONDITION", "agent_question task not found");
      }

      const lockedHitl = await lockHitlRow(tx, hitlRequestId);

      if (
        !lockedHitl ||
        lockedHitl.kind !== "agent_question" ||
        lockedHitl.runId !== runId ||
        lockedHitl.taskId !== task.id
      ) {
        throw new MaisterError(
          "PRECONDITION",
          "agent_question no longer matches the requested source run and task",
        );
      }

      const answerAttribution = await resolveAnswerAttribution(
        tx,
        humanActor,
        task.projectId,
      );

      await authorizePersonalHumanAnswerSource(tx, answerAttribution, runId);

      const reTriggerMode = lockedHitl.reTriggerMode;

      if (reTriggerMode !== "agent" && reTriggerMode !== "triage") {
        throw new MaisterError(
          "PRECONDITION",
          "agent_question has an invalid re-trigger mode",
        );
      }

      const clarificationRows = await tx
        .select()
        .from(taskClarifications)
        .where(
          and(
            eq(taskClarifications.sourceHitlRequestId, hitlRequestId),
            eq(taskClarifications.taskId, task.id),
          ),
        )
        .for("update");
      const clarification = clarificationRows[0];

      if (
        !clarification ||
        clarification.originKind !== "agent_run" ||
        !clarification.originAgentId
      ) {
        throw new MaisterError(
          "PRECONDITION",
          "agent_question clarification provenance is missing",
        );
      }

      if (
        !source ||
        source.runKind !== "agent" ||
        !(source.agentKind === "operational"
          ? lockedHitl.respondedAt !== null ||
            source.status === "NeedsInputIdle"
          : AGENT_QUESTION_SOURCE_STATUS_SET.has(source.status))
      ) {
        throw new MaisterError(
          "PRECONDITION",
          "agent_question source run cannot be finalized as Done",
        );
      }
      if (source.agentKind !== "operational" && source.status !== "Done") {
        await tx
          .update(runs)
          .set({ status: "Done", endedAt: new Date(), currentStepId: null })
          .where(
            and(
              eq(runs.id, runId),
              inArray(runs.status, AGENT_QUESTION_SOURCE_STATUSES),
            ),
          );
        await releaseAssignmentForRun(tx, runId, "run_terminal");
        await revokeAgentRunTokensForRun(runId, tx);
      }

      if (lockedHitl.respondedAt !== null) {
        if (
          !payloadsEqual(
            source.agentKind === "operational"
              ? Object.fromEntries(
                  Object.entries(lockedHitl.response ?? {}).filter(
                    ([key]) => key !== "_agentResume",
                  ),
                )
              : lockedHitl.response,
            response,
          ) ||
          (lockedHitl.additionalNote ?? null) !== additionalNote
        ) {
          throw new MaisterError(
            "CONFLICT",
            "agent_question already has a different answer",
          );
        }

        await args.recordSuccessAudit?.(tx, 200);

        return {
          kind: "replayed",
          reTriggerMode,
          continuesSourceRun: source.agentKind === "operational",
          sourceRunStatus: source.status,
        } as const;
      }
      if (
        lockedHitl.activationState !== "active" ||
        lockedHitl.supersededAt !== null ||
        lockedHitl.response !== null
      ) {
        throw new MaisterError(
          "CONFLICT",
          "agent_question is not an active unanswered request",
        );
      }

      assertPersonalHumanAnswerAllowed(answerAttribution);
      if (answerAttribution)
        await authorizeRunStructuredAskSelections(
          tx,
          answerAttribution,
          { id: runId, projectId: task.projectId },
          lockedHitl.schema,
          response,
        );

      const assignmentRows = await tx
        .select()
        .from(assignments)
        .where(eq(assignments.hitlRequestId, hitlRequestId))
        .for("update");
      const assignment = assignmentRows[0];
      const assignmentActor = assignment
        ? await ensureUserActor({
            db: tx,
            projectId: task.projectId,
            userId: humanActor.userId,
            label: humanActor.label,
          })
        : null;

      if (
        assignment &&
        assignment.status === "claimed" &&
        assignment.assigneeActorId !== assignmentActor?.id
      ) {
        throw new MaisterError(
          "CONFLICT",
          "agent_question assignment is claimed by another actor",
        );
      }
      if (assignment?.status === "cancelled") {
        throw new MaisterError(
          "CONFLICT",
          "agent_question assignment is already cancelled",
        );
      }

      if (answerAttribution)
        await claimStructuredAskMedia(
          tx,
          lockedHitl,
          answerAttribution,
          response,
        );
      const now = new Date();

      await tx
        .update(hitlRequests)
        .set({
          ...acceptedAnswer(now),
          response,
          additionalNote,
          answerAttribution,
          respondedAt: now,
        })
        .where(
          and(
            eq(hitlRequests.id, hitlRequestId),
            isNull(hitlRequests.respondedAt),
            eq(hitlRequests.activationState, "active"),
            isNull(hitlRequests.supersededAt),
          ),
        );
      await tx
        .update(taskClarifications)
        .set({
          answer: response,
          answeredByUserId: humanActor.userId,
          answeredAt: now,
          status: "answered",
        })
        .where(
          and(
            eq(taskClarifications.id, clarification.id),
            isNull(taskClarifications.answeredAt),
            isNull(taskClarifications.supersededAt),
          ),
        );

      const siblings = await tx
        .select({ id: hitlRequests.id })
        .from(hitlRequests)
        .where(
          and(
            eq(hitlRequests.taskId, task.id),
            eq(hitlRequests.kind, "agent_question"),
            ne(hitlRequests.id, hitlRequestId),
            isNull(hitlRequests.respondedAt),
            isNull(hitlRequests.supersededAt),
            inArray(hitlRequests.activationState, [
              "pending_termination",
              "active",
            ]),
          ),
        )
        .for("update");
      const siblingIds = siblings.map((sibling: { id: string }) => sibling.id);

      if (siblingIds.length > 0) {
        await tx
          .update(hitlRequests)
          .set({
            supersededAt: now,
            supersededByHitlRequestId: hitlRequestId,
          })
          .where(inArray(hitlRequests.id, siblingIds));
        await tx
          .update(taskClarifications)
          .set({
            supersededAt: now,
            supersededByHitlRequestId: hitlRequestId,
            status: "superseded",
          })
          .where(inArray(taskClarifications.sourceHitlRequestId, siblingIds));

        for (const siblingId of siblingIds) {
          await systemCloseActiveAssignmentsForHitlRequest({
            db: tx,
            hitlRequestId: siblingId,
            projectId: task.projectId,
            reason: "superseded by an answered agent clarification",
          });
        }
      }

      if (assignment && assignmentActor) {
        await completeAssignment({
          db: tx,
          assignmentId: assignment.id,
          actorId: assignmentActor.id,
          eventKind: "responded",
        });
      }

      const eventActor = actorForUserId(humanActor.userId);

      await recordTaskActivity(tx, {
        taskId: task.id,
        projectId: task.projectId,
        actor: eventActor,
        eventKind: "clarification_answered",
        payload: { clarificationId: clarification.id, originKind: "agent_run" },
      });

      if (reTriggerMode === "triage") {
        const projectRows = await tx
          .select({ taskKey: projects.taskKey })
          .from(projects)
          .where(eq(projects.id, task.projectId));
        const project = projectRows[0];

        if (!project) {
          throw new MaisterError(
            "PRECONDITION",
            "agent_question project is missing",
          );
        }

        await sendTaskToTriageInTransaction(tx, {
          taskId: task.id,
          projectId: task.projectId,
          taskRef: `${project.taskKey}-${task.number}`,
          title: task.title,
          actor: eventActor,
          ...(source.agentKind !== "operational" && {
            clarificationSource: { runId, hitlRequestId },
          }),
        });
      }

      if (source.agentKind === "operational")
        await tx
          .update(runs)
          .set({
            resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
          })
          .where(and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")));
      await emitDomainEvent({
        db: tx,
        kind: "task.clarification_answered",
        projectId: task.projectId,
        taskId: task.id,
        runId,
        actor: eventActor,
        payload: {
          clarificationId: clarification.id,
          hitlRequestId,
          originKind: "agent_run",
          reTriggerMode,
          ...(source.agentKind === "operational"
            ? { continuesSourceRun: true }
            : {}),
          ...(reTriggerMode === "agent"
            ? { requestingAgentId: clarification.originAgentId }
            : {}),
        },
      });

      await bindAnswerContinuation(
        tx,
        runId,
        hitlRequestId,
        task.id,
        source.agentKind === "operational" ? "operational" : reTriggerMode,
      );
      await args.recordSuccessAudit?.(
        tx,
        source.agentKind === "operational" ? 202 : 200,
      );

      return {
        kind: "answered",
        continuesSourceRun: source.agentKind === "operational",
        sourceRunStatus: source.status,
        reTriggerMode,
        supersededCount: siblingIds.length,
      } as const;
    },
  );

  if (outcome.kind === "replayed") {
    log.debug(
      { runId, hitlRequestId, reTriggerMode: outcome.reTriggerMode },
      "agent_question answer replayed idempotently",
    );

    return NextResponse.json(
      {
        ok: true,
        runStatus: outcome.continuesSourceRun
          ? outcome.sourceRunStatus
          : "Done",
        idempotent: true,
      },
      { status: 200 },
    );
  }

  log.info(
    {
      runId,
      hitlRequestId,
      reTriggerMode: outcome.reTriggerMode,
      supersededCount: outcome.supersededCount,
      latencyMs: Date.now() - startedAt,
    },
    "agent_question answered and re-trigger fact committed",
  );

  if (outcome.continuesSourceRun) runEventWakeBus.wake(runId);

  return NextResponse.json(
    {
      ok: true,
      runStatus: outcome.continuesSourceRun ? outcome.sourceRunStatus : "Done",
      ...(outcome.continuesSourceRun ? { state: "resume-queued" } : {}),
    },
    { status: outcome.continuesSourceRun ? 202 : 200 },
  );
}

/** Company human consent never inherits project or administrator authority. */
async function authorizeCompanyHitlResponder(
  db: Db,
  userId: string,
  runId: string,
  companyId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await authorizeCompanyUserAction(
      tx,
      userId,
      companyId,
      "assignments:answer",
    );
    await assertCompanyRunReadAccess(tx, userId, runId);
  });
}

export async function respondToHitl(
  input: RespondInput,
  actor: HitlActor,
  deps: {
    db: any;
    recordSuccessAudit?: (db: any, statusCode: number) => Promise<void>;
    onAcceptanceAuditCommitted?: () => void;
    executionHosts?: ExecutionHosts;
    wakeFlowQueue?: () => void;
    restartPrincipal?: InteractiveTaskLaunchPrincipal;
    recovery?: RecoveryIdentity;
  },
): Promise<NextResponse> {
  const { db, recordSuccessAudit } = deps;
  const executionHosts = deps.executionHosts ?? createExecutionHosts({ db });
  const { runId, hitlRequestId, body } = input;
  const bodyKeys = input.bodyKeys ?? Object.keys(body);
  const startedAt = Date.now();

  log.info(
    { runId, hitlRequestId, actorKind: actor.kind, actorLabel: actor.label },
    "respondToHitl",
  );

  const runRows = await db.select().from(runs).where(eq(runs.id, runId));
  const runRow = runRows[0];

  if (!runRow) {
    throw unavailableScratchRun();
  }

  if (runRow.runKind === "scratch") {
    if (actor.kind === "user") {
      if (runRow.projectId) {
        if (actor.preauthorizedProjectId === runRow.projectId) {
          await assertScratchRunVisibleForActor(db, runId, actor.userId);
        } else {
          await authorizeProjectScratchRun(
            db,
            runId,
            actor.userId,
            "answerHitl",
            { authMode: "session" },
          );
        }
      } else if (
        !runRow.localPackageId &&
        !runRow.companyId &&
        runRow.createdByUserId !== actor.userId
      ) {
        throw unavailableScratchRun();
      }
    } else if (!runRow.localPackageId) {
      await assertScratchRunVisibleForActor(
        db,
        runId,
        actor.ownerUserId ?? null,
      );
    }
  }

  // AUTHZ before loading or validating HITL request details so unauthorized
  // callers never learn whether a request belongs to the run or its schema kind.
  if (actor.kind === "user") {
    // ADR-097: a project-less local-package assistant run (projectId NULL)
    // carries member-level RBAC (any active user, per ADR-096); a project run
    // keeps its project-scoped answerHitl gate. requireActiveSession is already
    // enforced by the calling route, so this branch only needs the project gate.
    if (typeof runRow.companyId === "string") {
      await authorizeCompanyHitlResponder(
        db,
        actor.userId,
        runId,
        runRow.companyId,
      );
    } else if (
      runRow.projectId &&
      actor.preauthorizedProjectId !== runRow.projectId &&
      runRow.runKind !== "scratch"
    ) {
      await requireProjectAction(runRow.projectId, "answerHitl");
    }
  } else if (actor.projectId !== runRow.projectId) {
    // Defense-in-depth project scope (the ext route already existence-hides a
    // cross-project run as 404; this re-check guarantees the service alone never
    // answers across projects).
    throw new MaisterError("UNAUTHORIZED", "actor project mismatch");
  }

  const hitlRows = await db
    .select()
    .from(hitlRequests)
    .where(eq(hitlRequests.id, hitlRequestId));
  const hitlRow = hitlRows[0];

  if (!hitlRow) {
    throw new MaisterError(
      "PRECONDITION",
      `hitl request not found: ${hitlRequestId}`,
    );
  }
  if (hitlRow.runId !== runId) {
    throw new MaisterError(
      "PRECONDITION",
      `hitl request ${hitlRequestId} does not belong to run ${runId}`,
    );
  }

  // Request-kind authority gates before body shape validation.
  if (
    actor.kind === "user" &&
    actor.personalTokenId &&
    isSpecialPlanReview(hitlRow.schema)
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Plan review requires a browser session",
    );

  if (actor.kind !== "user") {
    // D7 (ADR-055): a `human`-kind HITL (incl. graph human_review) is a Flow gate
    // that ONLY a human actor may satisfy. A machine token can never answer it,
    // even holding hitl:respond scope. Enforced here (the shared chokepoint),
    // BEFORE any mutation — so neither the session route nor the ext route can
    // bypass it.
    if (
      requiresPersonalHumanGrant(hitlRow.kind, hitlRow.schema) ||
      hitlRow.kind === "decision_request" ||
      hitlRow.kind === "infra_recovery" ||
      hitlRow.kind === "budget_breach" ||
      // ADR-108 (M40): a guardrail trip is a safety escalation only a human may
      // resolve — a machine/agent token must never dismiss its own trip
      // (dispatched to handleHookTripResponse below).
      hitlRow.kind === "hook_trip" ||
      // ADR-161: an operator node interrupt is a human judgement call about a
      // live agent. Same posture as hook_trip — a machine/agent token must
      // never answer its own interruption. No ext-API / MCP surface exists.
      hitlRow.kind === "node_interrupt"
    ) {
      throw new MaisterError(
        "UNAUTHORIZED",
        `a ${hitlRow.kind}-kind HITL request requires a human actor`,
      );
    }
  }

  const structured = structuredAskDeclaration(hitlRow.schema) !== undefined;
  const retryStoredStructuredAnswer = body.retryDelivery === true;

  if (
    retryStoredStructuredAnswer &&
    (!structured ||
      bodyKeys.length !== 1 ||
      bodyKeys[0] !== "retryDelivery" ||
      !ownsStructuredAskFileDelivery({
        kind: hitlRow.kind,
        flowNodeAttemptId: hitlRow.flowNodeAttemptId,
        scratchQuestionSource: hitlRow.scratchQuestionSource,
      }) ||
      actor.kind !== "user" ||
      (actor.personalTokenId && !deps.recovery))
  )
    throw new MaisterError(
      "CONFIG",
      "This request does not accept a stored delivery retry",
    );

  if (
    structured &&
    !retryStoredStructuredAnswer &&
    (!bodyKeys.includes("response") ||
      bodyKeys.some((key) => key !== "response" && key !== "additionalNote"))
  )
    throw new MaisterError(
      "CONFIG",
      "A Structured Ask accepts response and an optional additional note",
    );

  if (hitlRow.kind === "permission") {
    log.debug({ runId, hitlRequestId, branch: "permission" }, "dispatch");

    return await handlePermissionResponse({
      db,
      recovery: deps.recovery,
      hitlRow,
      runRow,
      bodyKeys,
      body,
      runId,
      hitlRequestId,
      startedAt,
      actor,
      recordSuccessAudit,
      executionHosts,
    });
  }

  if (hitlRow.scratchQuestionSource) {
    if (actor.kind !== "user")
      throw new MaisterError(
        "UNAUTHORIZED",
        "Scratch questions require a current Human responder",
      );
    if (
      !bodyKeys.includes("response") ||
      bodyKeys.some((key) => key !== "response" && key !== "additionalNote")
    )
      throw new MaisterError(
        "CONFIG",
        "Submit response with an optional additional note",
      );
    const { answerScratchQuestion } =
      await import("@/lib/scratch-runs/structured-question");
    const result = await answerScratchQuestion(db, {
      runId,
      questionId: hitlRequestId,
      userId: actor.userId,
      personalTokenId: actor.personalTokenId,
      response: body.response,
      additionalNote: body.additionalNote,
      audit: recordSuccessAudit,
    });

    runEventWakeBus.wake(runId);
    if (result.status === 202) {
      const { wakeQueuedScratchDispatch } =
        await import("@/lib/scratch-runs/service");

      wakeQueuedScratchDispatch(db, runId, executionHosts);
    }

    return NextResponse.json(
      { ok: true, state: result.state, runStatus: result.runStatus },
      { status: result.status },
    );
  }

  if (hitlRow.kind === "agent_question") {
    if (hitlRow.flowNodeAttemptId) {
      if (actor.kind !== "user")
        throw new MaisterError(
          "UNAUTHORIZED",
          "A Flow node question requires a human responder",
        );
      if (
        !bodyKeys.includes("response") ||
        bodyKeys.some((key) => key !== "response" && key !== "additionalNote")
      )
        throw new MaisterError(
          "CONFIG",
          "Submit response with an optional additional note",
        );
      const { answerFlowNodeQuestion } = await import("./flow-node-answer");

      try {
        const result = await answerFlowNodeQuestion(
          db,
          runId,
          hitlRequestId,
          actor.userId,
          body.response,
          {
            additionalNote: body.additionalNote,
            personalTokenId: actor.personalTokenId,
            audit: recordSuccessAudit,
          },
        );

        if (result.status === 202 && runRow.status === "NeedsInputIdle")
          deps.wakeFlowQueue?.();

        return NextResponse.json(
          { ...result.receipt, ok: true, runStatus: runRow.status },
          { status: result.status },
        );
      } catch (error) {
        if (
          isMaisterError(error) &&
          error.details?.reason === "node_question_closed"
        )
          return NextResponse.json(
            { code: error.code, message: error.message },
            { status: 410 },
          );
        throw error;
      }
    }
    if (typeof hitlRow.specialistAssignmentId === "string") {
      if (actor.kind !== "user")
        throw new MaisterError(
          "UNAUTHORIZED",
          "Assignment clarification requires its actual human responder",
        );
      if (
        !bodyKeys.includes("response") ||
        bodyKeys.some((key) => !["response", "additionalNote"].includes(key))
      )
        throw new MaisterError(
          "CONFIG",
          "Assignment Inbox clarification accepts only its exact response field",
        );
      const subject = decodeAssignmentQuestionSubject(hitlRow.schema);
      const input = {
        expectedRevision: subject.expectedRevision + 1,
        inputRevision: subject.inputRevision,
        response: body.response,
        additionalNote: body.additionalNote,
        idempotencyKey: `hitl:${hitlRequestId}`,
      };
      const result = actor.personalTokenId
        ? await answerAssignmentQuestionToken(
            db,
            actor.personalTokenId,
            hitlRow.specialistAssignmentId,
            hitlRequestId,
            input,
            recordSuccessAudit,
          )
        : await answerAssignmentQuestion(
            db,
            actor.userId,
            hitlRow.specialistAssignmentId,
            hitlRequestId,
            input,
            recordSuccessAudit,
          );

      return NextResponse.json(
        {
          ok: true,
          runStatus: runRow.status,
          state: "resume-queued",
          idempotent: result.idempotent,
          inputRevision: result.inputRevision,
        },
        { status: result.idempotent ? 200 : 202 },
      );
    }
    log.debug({ runId, hitlRequestId, branch: "agent_question" }, "dispatch");

    return await handleAgentQuestionResponse({
      db,
      hitlRow,
      runRow,
      bodyKeys,
      body,
      runId,
      hitlRequestId,
      startedAt,
      actor,
      recordSuccessAudit,
      executionHosts,
    });
  }

  if (hitlRow.kind === "infra_recovery") {
    log.debug({ runId, hitlRequestId, branch: "infra_recovery" }, "dispatch");

    return await handleInfraRecoveryResponse({
      db,
      hitlRow,
      runRow,
      body,
      runId,
      hitlRequestId,
      startedAt,
      recordSuccessAudit,
    });
  }

  if (hitlRow.kind === "budget_breach") {
    log.debug({ runId, hitlRequestId, branch: "budget_breach" }, "dispatch");

    return await handleBudgetBreachResponse({
      db,
      hitlRow,
      runRow,
      body,
      runId,
      hitlRequestId,
      startedAt,
      actor,
      recordSuccessAudit,
      executionHosts,
      restartPrincipal: deps.restartPrincipal,
    });
  }

  if (hitlRow.kind === "hook_trip") {
    log.debug({ runId, hitlRequestId, branch: "hook_trip" }, "dispatch");

    return await handleHookTripResponse({
      db,
      hitlRow,
      runRow,
      body,
      runId,
      hitlRequestId,
      startedAt,
      recordSuccessAudit,
    });
  }

  if (hitlRow.kind === "node_interrupt") {
    log.debug({ runId, hitlRequestId, branch: "node_interrupt" }, "dispatch");

    return await handleNodeInterruptResponse({
      db,
      hitlRow,
      runRow,
      body,
      runId,
      hitlRequestId,
      startedAt,
      recordSuccessAudit,
      executionHosts,
      actor,
    });
  }

  if (hitlRow.kind === "decision_request") {
    log.debug({ runId, hitlRequestId, branch: "decision_request" }, "dispatch");

    return await handlePlanReviewDecisionResponse({
      db,
      hitlRow,
      runRow,
      bodyKeys,
      body,
      runId,
      hitlRequestId,
      startedAt,
      actor,
      recordSuccessAudit,
      executionHosts,
    });
  }

  if (hitlRow.kind === "human" && planReviewParentState(hitlRow.schema)) {
    log.debug(
      { runId, hitlRequestId, branch: "plan_review_parent" },
      "dispatch",
    );

    return await handlePlanReviewParentResponse({
      db,
      hitlRow,
      runRow,
      bodyKeys,
      body,
      runId,
      hitlRequestId,
      startedAt,
      actor,
      recordSuccessAudit,
      executionHosts,
    });
  }

  log.debug({ runId, hitlRequestId, branch: "form/human" }, "dispatch");

  if (retryStoredStructuredAnswer && hitlRow.response == null)
    throw new MaisterError(
      "CONFLICT",
      "No accepted Structured Ask answer is available",
    );

  return await handleFormHumanResponse({
    db,
    recovery: deps.recovery,
    hitlRow,
    runRow,
    bodyKeys,
    body: retryStoredStructuredAnswer
      ? {
          response: hitlRow.response,
          additionalNote: hitlRow.additionalNote ?? undefined,
        }
      : body,
    runId,
    hitlRequestId,
    startedAt,
    actor,
    recordSuccessAudit,
    onAcceptanceAuditCommitted: deps.onAcceptanceAuditCommitted,
    ...(retryStoredStructuredAnswer
      ? { retryStoredStructuredAnswer: true }
      : {}),
    executionHosts,
  });
}
