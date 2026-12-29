import "server-only";

import type { HitlRequest, Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { InteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import type { TaskLaunchRequest } from "@/lib/tasks/launch-schema";
import type { TransferPredecessorTaskLaunchResult } from "@/lib/tasks/launch-handoff";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  hitlRequests,
  runs,
  taskLaunchIntents,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { abandonRunInTransaction } from "@/lib/runs/state-transitions";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { actorForUserId, recordTaskActivity } from "@/lib/social/activity";
import { assertInteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { emitTaskLaunchChanged } from "@/lib/tasks/launch-events";
import { transferPredecessorTaskLaunchReservation } from "@/lib/tasks/launch-handoff";
import { prepareInteractiveTaskLaunchHandoff } from "@/lib/tasks/launch-intent";
import { lockTaskLaunchReservation } from "@/lib/tasks/launch-locks";
import {
  assertBaseCommitReachable,
  resolveBaseCommit,
  statusPorcelain,
} from "@/lib/worktree";

export {
  assignedQuestionResumeAllowedSql,
  clearSuppressedAssignedQuestionWakes,
  confirmAssignedQuestionPromptAccepted,
  isAssignedQuestionResumable,
} from "./assigned-question-state";

const log = pino({
  name: "assigned-question-actions",
  level: process.env.LOG_LEVEL ?? "info",
});

function assertAssignedQuestionMatchesParkedRun(
  run: Run | undefined,
  hitl: HitlRequest | undefined,
  projectId: string,
  runId: string,
): asserts run is Run {
  if (!run || run.projectId !== projectId || !run.taskId) {
    throw new MaisterError("PRECONDITION", "Assigned question Run not found");
  }
  if (
    !hitl ||
    hitl.runId !== runId ||
    hitl.taskId !== run.taskId ||
    hitl.kind !== "agent_question" ||
    hitl.assignedQuestionVersion === null
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Assigned question does not match the specified Run",
    );
  }
  if (!hitl.respondedAt || hitl.supersededAt) {
    throw new MaisterError(
      "CONFLICT",
      "Assigned question is not an answered active checkpoint",
    );
  }
  if (
    run.status !== "NeedsInputIdle" ||
    (hitl.successorRunId !== null && hitl.successorRunId !== runId)
  ) {
    throw new MaisterError(
      "CONFLICT",
      "A successor transfer or terminal transition has already committed for this checkpoint",
      {
        details: {
          reason:
            hitl.successorRunId && hitl.successorRunId !== runId
              ? "transfer_already_committed"
              : "checkpoint_no_longer_paused",
        },
      },
    );
  }
}

/**
 * Explicit audited Resume action on a paused `record_only` or unconfirmed/failed
 * `new_attempt` checkpoint (ADR-256 / DAC-04 / EDGE-DAC-02).
 *
 * Acquires the canonical scheduler + task reservation lock, verifies current
 * continuation authority (`answerHitl` + `recoverRun`), ensures no successor
 * transfer has committed, queues the parked source Run without mutating
 * immutable `chosen_disposition`, and records durable task activity.
 */
export async function resumePausedAssignedQuestion(
  db: Db,
  input: Readonly<{
    projectId: string;
    runId: string;
    hitlRequestId: string;
    actorUserId: string;
    recordSuccessAudit?: (tx: Db, statusCode: number) => Promise<void>;
  }>,
): Promise<Readonly<{ runId: string; state: "resume-queued" }>> {
  const result = await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);

    const [preRun] = await tx
      .select({ taskId: runs.taskId, projectId: runs.projectId })
      .from(runs)
      .where(eq(runs.id, input.runId));

    if (!preRun?.taskId || preRun.projectId !== input.projectId) {
      throw new MaisterError("PRECONDITION", "Assigned question Run not found");
    }

    const authorized = await lockProjectWriteGrant(
      tx,
      input.projectId,
      input.actorUserId,
      ["answerHitl", "recoverRun"],
    );

    if (!authorized) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Current continuation authority is required to resume a paused checkpoint",
        { details: { reason: "continuation_authority_required" } },
      );
    }

    await lockTaskLaunchReservation(tx, preRun.taskId);

    const [run] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, input.runId))
      .for("update");
    const [hitl] = await tx
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.id, input.hitlRequestId))
      .for("update");

    assertAssignedQuestionMatchesParkedRun(
      run,
      hitl,
      input.projectId,
      input.runId,
    );

    // Check that no successor intent has already claimed this task.
    const [otherActiveIntent] = await tx
      .select({ id: taskLaunchIntents.id })
      .from(taskLaunchIntents)
      .where(
        and(
          eq(taskLaunchIntents.taskId, run.taskId!),
          eq(taskLaunchIntents.reservationLane, "ordinary"),
          sql`${taskLaunchIntents.state} IN ('queued','preparing','run_bound')`,
          run.taskLaunchIntentId
            ? sql`${taskLaunchIntents.id} <> ${run.taskLaunchIntentId}`
            : sql`true`,
        ),
      )
      .limit(1);

    if (otherActiveIntent) {
      throw new MaisterError(
        "CONFLICT",
        "A successor launch has already claimed this task reservation",
        { details: { reason: "transfer_already_committed" } },
      );
    }

    await tx
      .update(hitlRequests)
      .set({
        successorRunId: run.id,
        continuationOutcome: "queued",
        continuationReason: "explicit_resume",
      })
      .where(eq(hitlRequests.id, hitl.id));

    await tx
      .update(runs)
      .set({
        resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
      })
      .where(and(eq(runs.id, run.id), eq(runs.status, "NeedsInputIdle")));

    await recordTaskActivity(tx, {
      taskId: run.taskId!,
      projectId: input.projectId,
      actor: actorForUserId(input.actorUserId),
      eventKind: "clarification_answered",
      payload: {
        action: "explicit_resume",
        hitlRequestId: hitl.id,
        runId: run.id,
        chosenDisposition: hitl.chosenDisposition,
      },
    });

    await input.recordSuccessAudit?.(tx, 202);

    return { runId: run.id, state: "resume-queued" as const };
  });

  log.info(
    {
      runId: input.runId,
      hitlRequestId: input.hitlRequestId,
      actorUserId: input.actorUserId,
    },
    "assigned-question-explicit-resume-queued",
  );
  runEventWakeBus.wake(input.runId);

  return result;
}

/**
 * Explicit audited End action on a paused `record_only` or unconfirmed/failed
 * `new_attempt` checkpoint (ADR-256 / DAC-04 / EDGE-DAC-02).
 *
 * Acquires the canonical scheduler + task reservation lock, verifies current
 * stop authority (`cancelRun`), ensures no successor transfer has committed,
 * transitions the parked Run to `Abandoned`, settles its `run_bound` intent,
 * preserves the saved answer and prior evidence immutably, and records durable
 * task activity.
 */
export async function endPausedAssignedQuestion(
  db: Db,
  input: Readonly<{
    projectId: string;
    runId: string;
    hitlRequestId: string;
    actorUserId: string;
    recordSuccessAudit?: (tx: Db, statusCode: number) => Promise<void>;
  }>,
): Promise<Readonly<{ runId: string; runStatus: "Abandoned" }>> {
  const result = await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);

    const [preRun] = await tx
      .select({ taskId: runs.taskId, projectId: runs.projectId })
      .from(runs)
      .where(eq(runs.id, input.runId));

    if (!preRun?.taskId || preRun.projectId !== input.projectId) {
      throw new MaisterError("PRECONDITION", "Assigned question Run not found");
    }

    const authorized = await lockProjectWriteGrant(
      tx,
      input.projectId,
      input.actorUserId,
      ["recoverRun"],
    );

    if (!authorized) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Current stop authority is required to end a paused checkpoint",
        { details: { reason: "stop_authority_required" } },
      );
    }

    await lockTaskLaunchReservation(tx, preRun.taskId);

    const [run] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, input.runId))
      .for("update");
    const [hitl] = await tx
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.id, input.hitlRequestId))
      .for("update");

    assertAssignedQuestionMatchesParkedRun(
      run,
      hitl,
      input.projectId,
      input.runId,
    );

    const [otherActiveIntent] = await tx
      .select({ id: taskLaunchIntents.id })
      .from(taskLaunchIntents)
      .where(
        and(
          eq(taskLaunchIntents.taskId, run.taskId!),
          eq(taskLaunchIntents.reservationLane, "ordinary"),
          sql`${taskLaunchIntents.state} IN ('queued','preparing','run_bound')`,
          run.taskLaunchIntentId
            ? sql`${taskLaunchIntents.id} <> ${run.taskLaunchIntentId}`
            : sql`true`,
        ),
      )
      .limit(1);

    if (otherActiveIntent) {
      throw new MaisterError(
        "CONFLICT",
        "A successor launch has already claimed this task reservation",
        { details: { reason: "transfer_already_committed" } },
      );
    }

    const abandoned = await abandonRunInTransaction(
      tx,
      run.id,
      { code: null, reason: "assigned_question_ended", source: "operator" },
      { assignmentReleaseReason: "abandoned" },
    );

    if (!abandoned) {
      throw new MaisterError(
        "CONFLICT",
        "Parked checkpoint could not be ended because its Run state changed",
      );
    }

    if (run.taskLaunchIntentId) {
      const [origin] = await tx
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, run.taskLaunchIntentId))
        .for("update");

      if (
        origin &&
        ["run_bound", "held", "queued", "preparing"].includes(origin.state)
      ) {
        const [settled] = await tx
          .update(taskLaunchIntents)
          .set({
            state: "settled",
            stateVersion: origin.stateVersion + 1,
            terminalOutcome: "Abandoned",
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(
            and(
              eq(taskLaunchIntents.id, origin.id),
              eq(taskLaunchIntents.stateVersion, origin.stateVersion),
            ),
          )
          .returning();

        if (settled) {
          await emitTaskLaunchChanged(tx, settled, {
            type: "user",
            id: input.actorUserId,
          });
        }
      }
    }

    await tx
      .update(hitlRequests)
      .set({
        continuationOutcome: "skipped",
        continuationReason: "explicit_end",
      })
      .where(
        and(
          eq(hitlRequests.id, hitl.id),
          sql`${hitlRequests.continuationOutcome} IS DISTINCT FROM 'continued'`,
        ),
      );

    await recordTaskActivity(tx, {
      taskId: run.taskId!,
      projectId: input.projectId,
      actor: actorForUserId(input.actorUserId),
      eventKind: "clarification_answered",
      payload: {
        action: "explicit_end",
        hitlRequestId: hitl.id,
        runId: run.id,
        chosenDisposition: hitl.chosenDisposition,
      },
    });

    await input.recordSuccessAudit?.(tx, 200);

    return { runId: run.id, runStatus: "Abandoned" as const };
  });

  log.info(
    {
      runId: input.runId,
      hitlRequestId: input.hitlRequestId,
      actorUserId: input.actorUserId,
    },
    "assigned-question-explicit-end-committed",
  );

  return result;
}

/**
 * Verify that a parked primary Run's writable worktree has a reachable exact
 * committed seed with ZERO unpreserved uncommitted/untracked changes before
 * executing a `new_attempt` handoff (ADR-256 Turn and transfer rule #2).
 */
async function verifyCleanCommittedSeedForNewAttempt(
  db: Db,
  run: Run,
): Promise<string | null> {
  if ((run.agentWorkspace ?? "none") !== "worktree") {
    return null;
  }

  const [ws] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, run.id))
    .limit(1);

  if (!ws || ws.removedAt || !ws.parentRepoPath || !ws.worktreePath) {
    throw new MaisterError(
      "PRECONDITION",
      "The parked worktree is unavailable; preserve or end the attempt before starting a new one",
      { details: { reason: "seed_unavailable" } },
    );
  }

  const dirty = (await statusPorcelain({ worktreePath: ws.worktreePath })).trim();

  if (dirty.length > 0) {
    throw new MaisterError(
      "PRECONDITION",
      "Unpreserved local changes exist in the parked worktree; preserve changes, resume the session, or end the attempt explicitly",
      { details: { reason: "unpreserved_workspace_changes" } },
    );
  }

  const headSha = await resolveBaseCommit({
    projectRepoPath: ws.worktreePath,
    baseRef: "HEAD",
  });

  if (!ws.branch) {
    throw new MaisterError(
      "PRECONDITION",
      "The parked worktree branch is missing; cannot verify committed seed custody",
      { details: { reason: "worktree_seed_unavailable" } },
    );
  }

  await assertBaseCommitReachable({
    projectRepoPath: ws.parentRepoPath,
    baseRef: ws.branch,
    baseCommit: headSha,
  });

  return headSha;
}

/**
 * Explicitly confirm and execute an atomic `new_attempt` successor handoff for
 * a parked assigned primary question (ADR-256 / DAC-04 / Turn and transfer
 * rules #2 & #3).
 *
 * Requires an interactive browser session principal with current `answerHitl`
 * and `launchRun` grants, verifies clean committed seed custody (never losing
 * unpreserved worktree edits), and transfers the exclusive task reservation
 * atomically via `transferPredecessorTaskLaunchReservation`.
 */
export async function confirmAssignedQuestionSuccessorTransfer(
  db: Db,
  input: Readonly<{
    projectId: string;
    runId: string;
    hitlRequestId: string;
    principal: InteractiveTaskLaunchPrincipal;
    request: TaskLaunchRequest;
    requestKey: string;
    recordSuccessAudit?: (tx: Db, statusCode: number) => Promise<void>;
  }>,
): Promise<TransferPredecessorTaskLaunchResult> {
  assertInteractiveTaskLaunchPrincipal(input.principal);

  const [run] = await db
    .select()
    .from(runs)
    .where(eq(runs.id, input.runId))
    .limit(1);
  const [hitl] = await db
    .select()
    .from(hitlRequests)
    .where(eq(hitlRequests.id, input.hitlRequestId))
    .limit(1);

  assertAssignedQuestionMatchesParkedRun(
    run,
    hitl,
    input.projectId,
    input.runId,
  );

  if (hitl.chosenDisposition !== "new_attempt" || !hitl.acceptedId) {
    throw new MaisterError(
      "PRECONDITION",
      "Successor handoff requires an answered question with chosenDisposition=new_attempt",
      { details: { reason: "new_attempt_disposition_required" } },
    );
  }

  await db.transaction(async (tx) => {
    await assertTaskLaunchUserAuthority(
      tx,
      input.projectId,
      input.principal.userId,
      ["answerHitl", "launchRun"],
    );
  });

  const verifiedSeedSha = await verifyCleanCommittedSeedForNewAttempt(db, run);

  const prepared = await prepareInteractiveTaskLaunchHandoff(
    db,
    input.principal,
    {
      ...input.request,
      relaunchOfRunId: run.id,
      ...(verifiedSeedSha ? { baseCommit: verifiedSeedSha } : {}),
    },
    input.requestKey,
    undefined,
    undefined,
    {
      version: 1,
      kind: "question_new_attempt",
      predecessorRunId: run.id,
      hitlRequestId: hitl.id,
      acceptedAnswerId: hitl.acceptedId,
      verifiedSeedSha,
      preservedSnapshotRef: null,
    },
  );

  const transfer = await transferPredecessorTaskLaunchReservation(db, {
    prepared,
    predecessorRunId: run.id,
    allowedPredecessorStatuses: ["NeedsInputIdle"],
    handoffCause: "question_new_attempt",
    abandonReason: "superseded by confirmed new-attempt human clarification",
    hooks: {
      beforeSettlement: async (tx) => {
        const [lockedHitl] = await tx
          .select()
          .from(hitlRequests)
          .where(eq(hitlRequests.id, hitl.id))
          .for("update");

        if (
          !lockedHitl ||
          lockedHitl.chosenDisposition !== "new_attempt" ||
          !lockedHitl.respondedAt ||
          lockedHitl.supersededAt !== null ||
          lockedHitl.successorRunId !== null
        ) {
          throw new MaisterError(
            "CONFLICT",
            "Assigned question state changed before successor handoff",
            { details: { reason: "transfer_precondition_changed" } },
          );
        }
      },
      afterSuccessorInsert: async (tx, { receipt }) => {
        await tx
          .update(hitlRequests)
          .set({
            continuationOutcome: "queued",
            continuationReason: "new_attempt_accepted",
          })
          .where(
            and(
              eq(hitlRequests.id, hitl.id),
              isNull(hitlRequests.successorRunId),
            ),
          );
        await recordTaskActivity(tx, {
          taskId: run.taskId!,
          projectId: input.projectId,
          actor: actorForUserId(input.principal.userId),
          eventKind: "clarification_answered",
          payload: {
            action: "new_attempt_transferred",
            hitlRequestId: hitl.id,
            predecessorRunId: run.id,
            successorIntentId: receipt.intentId,
          },
        });
        await input.recordSuccessAudit?.(tx, 202);
      },
    },
  });

  log.info(
    {
      predecessorRunId: run.id,
      hitlRequestId: hitl.id,
      successorIntentId: transfer.receipt.intentId,
      kind: transfer.kind,
    },
    "assigned-question-successor-transfer-completed",
  );

  return transfer;
}
