import "server-only";

import type { Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type {
  PreparedTaskLaunch,
  TaskLaunchPreparationOutcome,
} from "./launch-intent";
import type { TaskLaunchReceipt } from "./launch-types";

import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import {
  executionAssignments,
  hitlRequests,
  runs,
  taskLaunchIntents,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { pgErrorOf } from "@/lib/db/pg-error";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { causeReason } from "@/lib/domain-events/taxonomy";
import { releaseAssignmentForRun } from "@/lib/execution-host";
import { eligibleDirectHostIds } from "@/lib/execution-host/project-preference";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import { closeFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import { takeSchedulerLock, tryTakeSchedulerLock } from "@/lib/scheduler/lock";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { lockTaskLaunchIsolationSettings } from "./launch-isolation";
import { emitTaskLaunchChanged } from "./launch-events";
import {
  acquireTaskLaunchKeyLock,
  applyPreparedTaskLaunch,
  replayTaskLaunch,
  tryAcquireTaskLaunchKeyLock,
} from "./launch-intent";
import { lockTaskLaunchProject, lockTaskLaunchReservation, tryLockTaskLaunchReservation } from "./launch-locks";
import { launchRefusal } from "./launch-refusal";
import { findCompetingOrdinaryReservation } from "./primary-execution";

const log = pino({
  name: "task-launch-handoff",
  level: process.env.LOG_LEVEL ?? "info",
});

export type PredecessorHandoffContext = Readonly<{
  predecessor: Run;
  workspaceVersion: string | null;
  predecessorQuestion: typeof hitlRequests.$inferSelect | null;
  predecessorIntent: typeof taskLaunchIntents.$inferSelect | null;
}>;

export type PredecessorHandoffHooks = Readonly<{
  /** Pure permission check. May also run alone while waiting for a grant lock. */
  authorize?: (tx: Db) => Promise<void>;
  /**
   * Read-only validation/locking hook. When `verifySeed` is supplied, this hook
   * may also execute inside a standalone lock-wait transaction after a `55P03`
   * (`lock_not_available`) retry before the checkout seed is re-verified, so it
   * MUST NOT perform any mutations or side effects.
   */
  beforeSettlement?: (
    tx: Db,
    context: PredecessorHandoffContext,
  ) => Promise<void>;
  beforeSuccessorInsert?: (
    tx: Db,
    context: PredecessorHandoffContext,
  ) => Promise<void>;
  afterSuccessorInsert?: (
    tx: Db,
    context: Readonly<{
      receipt: TaskLaunchReceipt;
      predecessor: Run;
    }>,
  ) => Promise<void>;
}>;

export type TransferPredecessorTaskLaunchInput = Readonly<{
  prepared: TaskLaunchPreparationOutcome;
  predecessorRunId: string;
  allowedPredecessorStatuses: readonly Run["status"][];
  handoffCause: "question_new_attempt" | "return_for_corrections";
  abandonReason: string;
  reopenCompletedTask?: boolean;
  /** Re-observe the exact checkout outside any transaction after preparation and after each lock wait. */
  verifySeed?: () => Promise<void>;
  hooks?: PredecessorHandoffHooks;
}>;

export type TransferPredecessorTaskLaunchResult = Readonly<{
  kind: "transferred" | "replayed";
  receipt: TaskLaunchReceipt;
  predecessorRunId: string;
  predecessorStatus: Run["status"];
  predecessorSettledIntentId: string | null;
}>;

async function supersedeActivePredecessorInTx(
  tx: Db,
  prepared: PreparedTaskLaunch,
  predecessor: Run,
  predecessorIntent: typeof taskLaunchIntents.$inferSelect | null,
  handoffCause: TransferPredecessorTaskLaunchInput["handoffCause"],
  abandonReason: string,
): Promise<string | null> {
  const endedAt = new Date();
  const [abandoned] = await tx
    .update(runs)
    .set({
      status: "Abandoned",
      currentStepId: null,
      endedAt,
    })
    .where(
      and(eq(runs.id, predecessor.id), eq(runs.status, predecessor.status)),
    )
    .returning({
      id: runs.id,
      projectId: runs.projectId,
      taskId: runs.taskId,
      flowId: runs.flowId,
      runKind: runs.runKind,
      parentRunId: runs.parentRunId,
    });

  if (!abandoned) {
    throw launchRefusal("launch_source_status_invalid", "CONFLICT");
  }

  // Close ONLY unanswered open assigned questions on the superseded predecessor;
  // answered questions and accepted answer receipts stay immutable.
  await tx
    .update(hitlRequests)
    .set({ supersededAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(hitlRequests.runId, predecessor.id),
        eq(hitlRequests.kind, "agent_question"),
        isNotNull(hitlRequests.assignedQuestionVersion),
        isNull(hitlRequests.respondedAt),
        isNull(hitlRequests.supersededAt),
      ),
    );

  if (abandoned.runKind === "flow") {
    await closeFlowNodeQuestions(tx, predecessor.id, abandonReason);
  }

  await releaseAssignmentForRun(tx, predecessor.id, "abandoned");
  await systemCloseActiveAssignmentsForRun({
    db: tx,
    runId: predecessor.id,
    reason: abandonReason,
  });

  const normalizedCause = causeReason(handoffCause);

  if (abandoned.projectId) {
    await emitWebhookEvent({
      db: tx,
      type: "run.abandoned",
      projectId: abandoned.projectId,
      runId: predecessor.id,
      data: {
        source: "predecessor_handoff",
        reason: normalizedCause,
      },
    });
    await emitDomainEvent({
      db: tx,
      kind: "run.abandoned",
      projectId: abandoned.projectId,
      runId: predecessor.id,
      taskId: abandoned.taskId,
      actor: prepared.authority.actor,
      parentRunId: abandoned.parentRunId,
      cause: {
        code: null,
        reason: normalizedCause,
        source: handoffCause === "question_new_attempt" ? "hitl" : "operator",
      },
      payload: {
        runId: predecessor.id,
        taskId: abandoned.taskId,
        flowId: abandoned.flowId,
        runKind: abandoned.runKind,
        reason: normalizedCause,
      },
    });
  }

  // Explicitly settle an active bound predecessor intent BEFORE inserting the
  // ordinary successor intent (the deferred `runs_settle_task_launch` trigger
  // fires at commit, after immediate reservation guards and partial unique
  // indexes run). Already-settled receipts remain immutable.
  if (
    predecessorIntent &&
    ["run_bound", "held", "queued", "preparing"].includes(
      predecessorIntent.state,
    )
  ) {
    const [settled] = await tx
      .update(taskLaunchIntents)
      .set({
        state: "settled",
        stateVersion: predecessorIntent.stateVersion + 1,
        terminalOutcome: "Abandoned",
        leaseToken: null,
        leaseExpiresAt: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(taskLaunchIntents.id, predecessorIntent.id),
          eq(taskLaunchIntents.stateVersion, predecessorIntent.stateVersion),
        ),
      )
      .returning();

    if (!settled) {
      throw launchRefusal("launch_state_changed", "CONFLICT");
    }

    await emitTaskLaunchChanged(tx, settled, prepared.authority.actor);

    return settled.id;
  }

  return null;
}

/**
 * Atomically transfer an exclusive ordinary task reservation from a parked,
 * Review, or immutable Done predecessor into one linked successor launch
 * intent (ADR-256, T18a / T19 / T41).
 *
 * Canonical lock order inside one transaction:
 *   scheduler lock -> request-key advisory lock -> `projects` -> task reservation lock
 *   -> retained workspace -> predecessor `runs` -> sorted `execution_assignments`
 *   -> predecessor `task_launch_intents` -> question -> project grants -> `tasks`
 *   -> isolation settings.
 *
 * Any error before or after settlement rolls back the entire transaction,
 * preserving predecessor ownership and saved answers with zero orphan
 * successors.
 */
export async function transferPredecessorTaskLaunchReservation(
  db: Db,
  input: TransferPredecessorTaskLaunchInput,
): Promise<TransferPredecessorTaskLaunchResult> {
  assertUpgradeMaintenanceAllows("run_admission");

  if (input.prepared.kind === "replayed") {
    const [pred] = await db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, input.predecessorRunId));

    return {
      kind: "replayed",
      receipt: input.prepared.receipt,
      predecessorRunId: input.predecessorRunId,
      predecessorStatus: pred?.status ?? "Abandoned",
      predecessorSettledIntentId: null,
    };
  }

  const prepared = input.prepared;
  if (prepared.request.relaunchOfRunId !== input.predecessorRunId) {
    throw launchRefusal("launch_source_unavailable", "PRECONDITION");
  }

  // A Git/host observation cannot span a lock wait. Yield *all* transaction
  // locks before waiting, then obtain fresh evidence before another attempt.
  const maxObservations = 4;

  for (let pass = 1; pass <= maxObservations; pass++) {
    await input.verifySeed?.();
    const attempt = await claimHandoff(db, input, prepared);

    if (typeof attempt !== "function") return attempt;
    if (pass === maxObservations) break;
    log.debug({ runId: input.predecessorRunId, pass }, "handoff waiting before rechecking seed");
    await db.transaction(attempt);
  }
  throw launchRefusal("launch_state_changed");
}

type WaitForHandoffLock = (tx: Db) => Promise<void>;

async function claimHandoff(
  db: Db,
  input: TransferPredecessorTaskLaunchInput,
  prepared: PreparedTaskLaunch,
): Promise<TransferPredecessorTaskLaunchResult | WaitForHandoffLock> {
  const { authority, projectId, requestKey, request, payloadDigest } = prepared;
  const guarded = input.verifySeed !== undefined;
  const rowLock = guarded ? { noWait: true as const } : undefined;
  const lockTask = async (tx: Db, mode?: { noWait: true }): Promise<void> => {
    await tx.select({ id: tasks.id }).from(tasks)
      .where(eq(tasks.id, request.taskId)).for("update", mode);
  };
  let waitForRows: WaitForHandoffLock = (owner) => lockTaskLaunchProject(owner, projectId);

  return db.transaction<TransferPredecessorTaskLaunchResult | WaitForHandoffLock>(async (tx) => {
    if (guarded) {
      if (!(await tryTakeSchedulerLock(tx))) return takeSchedulerLock;
      if (!(await tryAcquireTaskLaunchKeyLock(tx, authority, projectId, requestKey)))
        return (owner: Db) => acquireTaskLaunchKeyLock(owner, authority, projectId, requestKey);
      await lockTaskLaunchProject(tx, projectId, rowLock);
      if (!(await tryLockTaskLaunchReservation(tx, request.taskId)))
        return (owner: Db) => lockTaskLaunchReservation(owner, request.taskId);
    } else {
      await takeSchedulerLock(tx);
      await acquireTaskLaunchKeyLock(tx, authority, projectId, requestKey);
      await lockTaskLaunchProject(tx, projectId);
      await lockTaskLaunchReservation(tx, request.taskId);
    }

    // Check idempotent replay inside the lock before inspecting predecessor state
    // so retries after commit return the exact accepted receipt.
    const existing = await replayTaskLaunch(
      tx,
      authority,
      projectId,
      requestKey,
      payloadDigest,
    );

    if (existing) {
      await authority.recordSuccessAudit?.(tx, existing);
      const [pred] = await tx
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, input.predecessorRunId));

      return {
        kind: "replayed",
        receipt: existing,
        predecessorRunId: input.predecessorRunId,
        predecessorStatus: pred?.status ?? "Abandoned",
        predecessorSettledIntentId: null,
      };
    }

    waitForRows = async (owner) => {
      await lockHandoffRows(owner, input, prepared);
    };
    const handoffContext = await lockHandoffRows(tx, input, prepared, rowLock);
    const { predecessor, predecessorIntent } = handoffContext;

    if (!input.allowedPredecessorStatuses.includes(predecessor.status)) {
      log.warn(
        {
          taskId: request.taskId,
          projectId,
          predecessorRunId: predecessor.id,
          predecessorStatus: predecessor.status,
          allowedPredecessorStatuses: input.allowedPredecessorStatuses,
          handoffCause: input.handoffCause,
          reason: "predecessor_status_mismatch",
        },
        "task-launch-handoff-conflict",
      );
      throw launchRefusal("launch_source_status_invalid", "CONFLICT");
    }

    const competing = await findCompetingOrdinaryReservation(
      tx,
      request.taskId,
      predecessor.status === "Done" ? null : predecessor.taskLaunchIntentId,
    );

    if (competing) {
      log.warn(
        {
          taskId: request.taskId,
          projectId,
          predecessorRunId: predecessor.id,
          competingKind: competing.kind,
          competingId: competing.id,
          handoffCause: input.handoffCause,
          reason: "competing_reservation",
        },
        "task-launch-handoff-conflict",
      );
      throw launchRefusal("launch_already_reserved", "CONFLICT");
    }

    // Shared grant, disclosure and writer checks can acquire additional locks
    // internally. Bound those waits too, rolling back before re-observing Git.
    if (guarded) await tx.execute(sql`SET LOCAL lock_timeout = '1ms'`);
    if (input.hooks?.authorize) {
      waitForRows = input.hooks.authorize;
      await input.hooks.authorize(tx);
    }
    // The reservation is advisory. A Task editor may hold the actual row,
    // blocking a predecessor event FK or the successor's admission later on.
    if (guarded) {
      waitForRows = lockTask;
      await lockTask(tx, rowLock);
    }
    if (input.hooks?.beforeSettlement) {
      const beforeSettlement = input.hooks.beforeSettlement;

      if (guarded) {
        waitForRows = async (waitTx) => {
          const waitCtx = await lockHandoffRows(waitTx, input, prepared);
          await lockTask(waitTx);
          await beforeSettlement(waitTx, waitCtx);
        };
      }
      await beforeSettlement(tx, handoffContext);
    }
    // Admission reads the runner catalog FOR SHARE. Contention must release
    // the scheduler and invalidate the checkout observation before settlement.
    if (guarded) {
      waitForRows = async (owner) => {
        await lockTaskLaunchIsolationSettings(owner, projectId);
      };
      await waitForRows(tx);
      // All guarded pre-settlement locks are held; reset lock_timeout so
      // post-lock settlement mutations never inherit the 1ms guard timeout.
      await tx.execute(sql`SET LOCAL lock_timeout = '0'`);
    }
    await declareStageDPlacementWriter(tx);

    const settledIntentId =
      predecessor.status === "Done"
        ? null
        : await supersedeActivePredecessorInTx(
            tx,
            prepared,
            predecessor,
            predecessorIntent,
            input.handoffCause,
            input.abandonReason,
          );

    await input.hooks?.beforeSuccessorInsert?.(tx, handoffContext);

    const receipt = await applyPreparedTaskLaunch(tx, prepared);

    if (input.reopenCompletedTask) {
      const [taskRow] = await tx
        .select({
          id: tasks.id,
          status: tasks.status,
          revision: tasks.revision,
        })
        .from(tasks)
        .where(eq(tasks.id, request.taskId))
        .for("update");

      if (taskRow && taskRow.status === "Done") {
        await tx
          .update(tasks)
          .set({
            status: "InFlight",
            revision: taskRow.revision + 1,
          })
          .where(eq(tasks.id, taskRow.id));
      }
    }

    await input.hooks?.afterSuccessorInsert?.(tx, { receipt, predecessor });

    const finalPredecessorStatus: Run["status"] =
      predecessor.status === "Done" ? "Done" : "Abandoned";

    log.info(
      {
        taskId: request.taskId,
        projectId,
        predecessorRunId: predecessor.id,
        predecessorPreviousStatus: predecessor.status,
        predecessorFinalStatus: finalPredecessorStatus,
        predecessorSettledIntentId: settledIntentId,
        successorIntentId: receipt.intentId,
        handoffCause: input.handoffCause,
        principalKind: authority.principalKind,
      },
      "task-launch-handoff-transferred",
    );

    return {
      kind: "transferred",
      receipt,
      predecessorRunId: predecessor.id,
      predecessorStatus: finalPredecessorStatus,
      predecessorSettledIntentId: settledIntentId,
    };
  }).catch((error: unknown) => {
    if (!guarded || pgErrorOf(error)?.code !== "55P03") throw error;

    log.debug(
      { projectId, taskId: request.taskId, handoffCause: input.handoffCause, reason: "lock_not_available" },
      "[FIX:handoff] released scheduler before waiting and verifying the seed again",
    );
    // Wait without the scheduler. The winning writer may finish a snapshot,
    // promote, resume or transfer the predecessor while the caller is blocked.
    return waitForRows;
  });
}

async function lockHandoffRows(
  tx: Db,
  input: TransferPredecessorTaskLaunchInput,
  prepared: PreparedTaskLaunch,
  rowLock?: { noWait: true },
): Promise<PredecessorHandoffContext> {
  const { projectId, request } = prepared;
  // Promotion and preservation own the workspace before the Run. The row
  // version fences a completed claim even when it cleared its marker again.
  const [workspace] = await tx.select({ version: sql<string>`xmin::text` }).from(workspaces)
    .where(eq(workspaces.runId, input.predecessorRunId))
    .for("update", rowLock);
  const [predecessor] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, input.predecessorRunId))
    .for("update", rowLock);

  if (
    !predecessor ||
    predecessor.projectId !== projectId ||
    predecessor.taskId !== request.taskId
  ) {
    log.warn(
      {
        taskId: request.taskId,
        projectId,
        predecessorRunId: input.predecessorRunId,
        handoffCause: input.handoffCause,
        reason: "predecessor_not_found",
      },
      "task-launch-handoff-conflict",
    );
    throw launchRefusal("launch_source_unavailable", "CONFLICT");
  }

  // Source revalidation takes shared locks on all configured local endpoints.
  // Acquire them before settlement, while contention can still invalidate the seed.
  if (input.verifySeed && prepared.verifiedSource) {
    await eligibleDirectHostIds(tx, projectId, rowLock);
  }

  await tx
    .select({ id: executionAssignments.id })
    .from(executionAssignments)
    .where(eq(executionAssignments.runId, predecessor.id))
    .orderBy(asc(executionAssignments.id))
    .for("update", rowLock);

  const predecessorIntent = predecessor.taskLaunchIntentId
    ? ((
        await tx
          .select()
          .from(taskLaunchIntents)
          .where(eq(taskLaunchIntents.id, predecessor.taskLaunchIntentId))
          .for("update", rowLock)
      )[0] ?? null)
    : null;

  const questionId = prepared.authority.predecessorHandoff?.hitlRequestId;
  const [question] = questionId
    ? await tx.select().from(hitlRequests).where(and(
        eq(hitlRequests.id, questionId), eq(hitlRequests.runId, predecessor.id),
      )).for("update", rowLock)
    : [];

  return {
    predecessor,
    predecessorIntent,
    predecessorQuestion: question ?? null,
    workspaceVersion: workspace?.version ?? null,
  };
}
