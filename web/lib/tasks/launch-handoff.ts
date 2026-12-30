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
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { causeReason } from "@/lib/domain-events/taxonomy";
import { releaseAssignmentForRun } from "@/lib/execution-host";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import { closeFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { emitTaskLaunchChanged } from "./launch-events";
import {
  acquireTaskLaunchKeyLock,
  applyPreparedTaskLaunch,
  replayTaskLaunch,
} from "./launch-intent";
import { lockTaskLaunchReservation } from "./launch-locks";
import { launchRefusal } from "./launch-refusal";
import { findCompetingOrdinaryReservation } from "./primary-execution";

const log = pino({
  name: "task-launch-handoff",
  level: process.env.LOG_LEVEL ?? "info",
});

export type PredecessorHandoffContext = Readonly<{
  predecessor: Run;
  predecessorIntent: typeof taskLaunchIntents.$inferSelect | null;
}>;

export type PredecessorHandoffHooks = Readonly<{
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
 *   scheduler lock -> request-key advisory lock -> task reservation lock
 *   -> retained workspace (correction) -> predecessor `runs` -> sorted `execution_assignments`
 *   -> predecessor `task_launch_intents` -> `tasks` (inside `applyPreparedTaskLaunch`).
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
  const { authority, projectId, requestKey, request, payloadDigest } = prepared;

  if (request.relaunchOfRunId !== input.predecessorRunId) {
    throw launchRefusal("launch_source_unavailable", "PRECONDITION");
  }

  return db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await acquireTaskLaunchKeyLock(tx, authority, projectId, requestKey);
    await lockTaskLaunchReservation(tx, request.taskId);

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

    // A correction competes with promotion, which owns the workspace before
    // the Run. Rechecking the promotion claim later must not invert that order.
    if (input.handoffCause === "return_for_corrections") {
      await tx.select({ id: workspaces.id }).from(workspaces)
        .where(eq(workspaces.runId, input.predecessorRunId))
        .for("update");
    }

    const [predecessor] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, input.predecessorRunId))
      .for("update");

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

    await tx
      .select({ id: executionAssignments.id })
      .from(executionAssignments)
      .where(eq(executionAssignments.runId, predecessor.id))
      .orderBy(asc(executionAssignments.id))
      .for("update");

    const predecessorIntent = predecessor.taskLaunchIntentId
      ? ((
          await tx
            .select()
            .from(taskLaunchIntents)
            .where(eq(taskLaunchIntents.id, predecessor.taskLaunchIntentId))
            .for("update")
        )[0] ?? null)
      : null;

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

    const handoffContext: PredecessorHandoffContext = {
      predecessor,
      predecessorIntent,
    };

    await input.hooks?.beforeSettlement?.(tx, handoffContext);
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
  });
}
