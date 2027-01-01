import "server-only";

import type { PausedQuestionAction } from "./assigned-question-ownership";
import type { Db } from "@/lib/execution-host/db";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { hitlRequests, runs, taskLaunchIntents } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { abandonRunInTransaction } from "@/lib/runs/state-transitions";
import { actorForUserId, recordTaskActivity } from "@/lib/social/activity";
import { emitTaskLaunchChanged } from "@/lib/tasks/launch-events";

import { assertAssignedSnapshotResumable } from "./assigned-question-state";
import { lockPausedQuestion } from "./assigned-question-ownership";

export { assertAssignedQuestionOwnsCurrentParkedTurn } from "./assigned-question-ownership";
export {
  assignedQuestionResumeAllowedSql,
  clearSuppressedAssignedQuestionWakes,
  confirmAssignedQuestionPromptAccepted,
  isAssignedQuestionResumable,
  isAssignedQuestionResumeGrantEligible,
} from "./assigned-question-state";
export { confirmAssignedQuestionSuccessorTransfer } from "./assigned-question-transfer";

const log = pino({
  name: "assigned-question-actions",
  level: process.env.LOG_LEVEL ?? "info",
});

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
  input: PausedQuestionAction,
): Promise<Readonly<{ runId: string; state: "resume-queued" }>> {
  const result = await db.transaction(async (tx) => {
    const { run, hitl } = await lockPausedQuestion(tx, input, [
      "answerHitl",
      "recoverRun",
    ]);

    assertAssignedSnapshotResumable(hitl.schema);

    await tx
      .update(hitlRequests)
      .set({
        // A new-attempt answer may still transfer if this explicit resume
        // is refused before dispatch. Bind its immutable successor on ACK.
        ...(hitl.chosenDisposition === "new_attempt"
          ? {}
          : { successorRunId: run.id }),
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
 * stop authority (`recoverRun`), ensures no successor transfer has committed,
 * transitions the parked Run to `Abandoned`, settles its `run_bound` intent,
 * preserves the saved answer and prior evidence immutably, and records durable
 * task activity.
 */
export async function endPausedAssignedQuestion(
  db: Db,
  input: PausedQuestionAction,
): Promise<Readonly<{ runId: string; runStatus: "Abandoned" }>> {
  const result = await db.transaction(async (tx) => {
    const { run, hitl } = await lockPausedQuestion(tx, input, ["recoverRun"]);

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
