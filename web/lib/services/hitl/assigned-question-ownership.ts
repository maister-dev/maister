import "server-only";

import type { HitlRequest, Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import {
  executionAssignments,
  hitlRequests,
  runs,
  taskLaunchIntents,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { agentCheckpointEnvelopeSchema } from "@/lib/execution-host/agent-permission-handoff";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { lockTaskLaunchReservation } from "@/lib/tasks/launch-locks";

const log = pino({
  name: "assigned-question-actions",
  level: process.env.LOG_LEVEL ?? "info",
});

export type PausedQuestionAction = Readonly<{
  projectId: string;
  runId: string;
  hitlRequestId: string;
  actorUserId: string;
  recordSuccessAudit?: (tx: Db, statusCode: number) => Promise<void>;
}>;

export function hasConsumedAgentResumeGrant(response: unknown): boolean {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return false;
  }
  const grant = (response as Record<string, unknown>)._agentResume;

  return grant !== null && typeof grant === "object" && !Array.isArray(grant);
}

export function assertAssignedQuestionMatchesParkedRun(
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
  if (
    !hitl.respondedAt ||
    hitl.supersededAt ||
    hitl.activationState !== "active"
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Assigned question is not an answered active checkpoint",
    );
  }
  if (
    hasConsumedAgentResumeGrant(hitl.response) ||
    hitl.continuationOutcome === "continued" ||
    hitl.continuationOutcome === "terminal"
  ) {
    throw new MaisterError(
      "CONFLICT",
      "This checkpoint question has already been consumed by a continuation or terminal transition",
      { details: { reason: "checkpoint_already_consumed" } },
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

export function extractCheckpointAssignmentId(schema: unknown): string | null {
  const envelope = agentCheckpointEnvelopeSchema.safeParse(schema);

  if (envelope.success) {
    return envelope.data.agentPrompt.assignmentId;
  }
  if (schema && typeof schema === "object" && !Array.isArray(schema)) {
    const agentPrompt = (schema as Record<string, unknown>).agentPrompt;

    if (
      agentPrompt &&
      typeof agentPrompt === "object" &&
      !Array.isArray(agentPrompt) &&
      typeof (agentPrompt as Record<string, unknown>).assignmentId === "string"
    ) {
      const id = (
        (agentPrompt as Record<string, unknown>).assignmentId as string
      ).trim();

      if (id.length > 0) return id;
    }
  }

  return null;
}

/**
 * Bind an explicit Resume / End / New Attempt action strictly to the Run's
 * CURRENT parked checkpoint generation so a delayed action for Question A can
 * never terminate or resume a later parked turn on Question B (F12).
 */
export async function assertAssignedQuestionOwnsCurrentParkedTurn(
  tx: Db,
  run: Run | undefined,
  hitl: HitlRequest | undefined,
  projectId: string,
  runId: string,
): Promise<void> {
  assertAssignedQuestionMatchesParkedRun(run, hitl, projectId, runId);

  // Only assigned questions participate in this turn sequence. An unrelated
  // response with the same timestamp cannot displace the checkpoint owner.
  // A newer permission or hook assignment is fenced independently below.
  const [latestHitl] = await tx
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, run.id),
        eq(hitlRequests.kind, "agent_question"),
        isNull(hitlRequests.supersededAt),
      ),
    )
    .orderBy(
      sql`${hitlRequests.assignedQuestionTurnOrdinal} DESC NULLS LAST`,
      desc(hitlRequests.createdAt),
      desc(hitlRequests.id),
    )
    .limit(1);

  if (!latestHitl || latestHitl.id !== hitl!.id) {
    log.warn(
      {
        runId: run.id,
        hitlRequestId: hitl!.id,
        latestHitlRequestId: latestHitl?.id ?? null,
      },
      "assigned question action refused: question is not the run's latest checkpoint",
    );
    throw new MaisterError(
      "CONFLICT",
      "A newer question is active on this Run; reload before acting",
      { details: { reason: "stale_checkpoint_question" } },
    );
  }

  // Verify the question's checkpoint envelope matches the Run's latest
  // execution assignment (and that assignment is currently released/checkpointed).
  const questionAssignmentId = extractCheckpointAssignmentId(hitl!.schema);

  if (!questionAssignmentId) {
    throw new MaisterError(
      "CONFLICT",
      "Assigned question has no checkpoint owner",
      {
        details: { reason: "stale_checkpoint_question" },
      },
    );
  }
  const [latestAssignment] = await tx
    .select({
      id: executionAssignments.id,
      state: executionAssignments.state,
      releasedReason: executionAssignments.releasedReason,
    })
    .from(executionAssignments)
    .where(
      and(
        eq(executionAssignments.runId, run.id),
        // A refused pre-create claim issued no host command. Its epoch
        // never replaced the checkpoint which still owns this question.
        sql`NOT (${executionAssignments.state} = 'released'
        AND ${executionAssignments.placementReason} = 'resume'
        AND ${executionAssignments.releasedReason} IS NOT DISTINCT FROM 'resume_blocked')`,
      ),
    )
    .orderBy(desc(executionAssignments.epoch), desc(executionAssignments.id))
    .limit(1);

  if (
    !latestAssignment ||
    latestAssignment.id !== questionAssignmentId ||
    latestAssignment.state !== "released" ||
    latestAssignment.releasedReason !== "checkpointed"
  ) {
    log.warn(
      {
        runId: run.id,
        hitlRequestId: hitl!.id,
        questionAssignmentId,
        latestAssignmentId: latestAssignment?.id ?? null,
        latestAssignmentState: latestAssignment?.state ?? null,
      },
      "assigned question action refused: question does not own latest parked assignment",
    );
    throw new MaisterError(
      "CONFLICT",
      "This question belongs to an earlier turn and no longer owns the parked checkpoint",
      { details: { reason: "stale_checkpoint_question" } },
    );
  }
}

export async function lockPausedQuestion(
  tx: Db,
  input: PausedQuestionAction,
  actions: readonly ("answerHitl" | "recoverRun")[],
): Promise<{ run: Run; hitl: HitlRequest }> {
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
    actions,
  );

  if (!authorized) {
    throw new MaisterError(
      "UNAUTHORIZED",
      "A current grant is required to act on a paused checkpoint",
      {
        details: {
          reason: actions.includes("answerHitl")
            ? "continuation_authority_required"
            : "stop_authority_required",
        },
      },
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

  if (!run || run.projectId !== input.projectId || !run.taskId) {
    throw new MaisterError("PRECONDITION", "Assigned question Run not found");
  }

  await authorizeRunKnowledgeDisclosure(
    tx,
    { kind: "user", userId: input.actorUserId },
    run.id,
  );

  await assertAssignedQuestionOwnsCurrentParkedTurn(
    tx,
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

  return { run, hitl };
}
