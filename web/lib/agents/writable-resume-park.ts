import "server-only";

import type { RecoverableWritableResumeReason } from "./writable-resume-verify";
import type { Db } from "@/lib/execution-host/db";

import { and, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import pino from "pino";

import {
  agentContinuationEpisodes,
  agentTurns,
  executionAssignments,
  executionCommands,
  executionHostSlotReservations,
  hitlRequests,
  runs,
} from "@/lib/db/schema";
import { lockCurrentSessionAssignment } from "@/lib/execution-host/session-binding";
import { releaseSlotOnIdle } from "@/lib/scheduler/admission";

import { readParkedAgentTurn } from "./resume";
import { hasWritableCheckpointEvidence } from "./writable-resume-policy";
import { parseParkedWritableWorktreeSnapshot } from "./writable-resume-snapshot";

const log = pino({
  name: "writable-resume-park",
  level: process.env.LOG_LEVEL ?? "info",
});

/**
 * Roll back an un-dispatched writable primary resume attempt cleanly back into
 * a recoverable `NeedsInputIdle` checkpoint when pre-create verification fails
 * (missing worktree, commit drift, dirty byte drift, unsupported adapter, or
 * revoked authority). Preserves the immutable human answer and leaves the
 * checkpoint available for operator inspection, repair + explicit Retry Resume,
 * New Attempt, or End.
 */
export async function parkRecoverableWritableResumeFailure(
  db: Db,
  input: Readonly<{
    runId: string;
    assignmentId: string;
    turnId?: string | null;
    reason: RecoverableWritableResumeReason;
  }>,
): Promise<boolean> {
  const parked = await db.transaction(async (tx) => {
    const assignment = await lockCurrentSessionAssignment(tx, {
      runId: input.runId,
      assignmentId: input.assignmentId,
    });

    if (!assignment) return false;

    const [run] = await tx
      .select({
        id: runs.id,
        status: runs.status,
        executionRole: runs.executionRole,
        agentWorkspace: runs.agentWorkspace,
        executionAssignmentId: runs.executionAssignmentId,
      })
      .from(runs)
      .where(eq(runs.id, input.runId))
      .for("update");

    if (
      !run ||
      run.executionRole !== "primary" ||
      run.status !== "Running" ||
      run.executionAssignmentId !== input.assignmentId
    ) {
      return false;
    }

    // Never roll back past an irreversible host command on this resume epoch.
    const priorEffects = await tx
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, input.runId),
          eq(executionCommands.executionAssignmentId, input.assignmentId),
          inArray(executionCommands.kind, ["session.create", "session.prompt"]),
        ),
      )
      .limit(1);

    if (priorEffects.length > 0) return false;

    // Only a versioned assigned question has a recoverable human checkpoint.
    // Other pause kinds retain their own failure and settlement protocol.
    const [hitl] = await tx
      .select({
        id: hitlRequests.id,
        response: hitlRequests.response,
      })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, input.runId),
          eq(hitlRequests.kind, "agent_question"),
          isNotNull(hitlRequests.assignedQuestionVersion),
          isNotNull(hitlRequests.respondedAt),
          isNull(hitlRequests.supersededAt),
          sql`${hitlRequests.response}->'_agentResume'->>'assignmentId' = ${input.assignmentId}`,
        ),
      )
      .for("update")
      .limit(1);

    if (!hitl) {
      // No human grant exists for host pressure. Only an undispatched wake
      // of the original proved checkout can retry after the mount returns.
      if (
        run.agentWorkspace !== "worktree" ||
        assignment.placementReason !== "resume" ||
        input.reason !== "resumed_worktree_missing"
      ) return false;

      const [wake] = await tx.select({ ordinal: agentTurns.ordinal, prompt: agentTurns.prompt })
        .from(agentTurns)
        .where(and(
          eq(agentTurns.runId, input.runId),
          eq(agentTurns.executionAssignmentId, assignment.id),
          eq(agentTurns.assignmentEpoch, assignment.epoch),
          eq(agentTurns.variant, "resume"),
          eq(agentTurns.state, "claimed"),
          isNull(agentTurns.commandId),
          input.turnId ? eq(agentTurns.id, input.turnId) : undefined,
        ))
        .for("update");
      const original = wake && await readParkedAgentTurn(tx, assignment, wake);

      if (!hasWritableCheckpointEvidence(parseParkedWritableWorktreeSnapshot(original))) return false;
    }

    const now = new Date();

    // Release host slot reservation and mark this failed resume assignment released.
    await tx
      .delete(executionHostSlotReservations)
      .where(eq(executionHostSlotReservations.assignmentId, input.assignmentId));

    await tx
      .update(executionAssignments)
      .set({
        state: "released",
        releasedReason: hitl ? "resume_blocked" : "pressure_resume_blocked",
        endedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(executionAssignments.id, input.assignmentId),
          eq(executionAssignments.state, "active"),
        ),
      );

    await tx
      .update(runs)
      .set({
        status: "NeedsInputIdle",
        resumeRequestedAt: hitl ? null : sql`clock_timestamp() + interval '60 seconds'`,
        resumeStartedAt: null,
        keepaliveUntil: null,
        checkpointAt: now,
      })
      .where(and(eq(runs.id, input.runId), eq(runs.status, "Running")));

    // Supersede the un-dispatched resume turn on this assignment.
    await tx
      .update(agentTurns)
      .set({
        state: "superseded",
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentTurns.runId, input.runId),
          eq(agentTurns.executionAssignmentId, input.assignmentId),
          eq(agentTurns.variant, "resume"),
          eq(agentTurns.state, "claimed"),
          isNull(agentTurns.commandId),
        ),
      );

    if (hitl) {
      // Remove only the failed grant. The accepted answer and any bound
      // successor remain immutable across refusal and retry.
      const responseObj =
        hitl.response && typeof hitl.response === "object"
          ? { ...(hitl.response as Record<string, unknown>) }
          : {};

      delete responseObj._agentResume;

      await tx
        .update(hitlRequests)
        .set({
          response: responseObj,
          continuationOutcome: "refused",
          continuationReason: input.reason,
        })
        .where(eq(hitlRequests.id, hitl.id));
    }

    // Close any open continuation episode for this run so future explicit
    // Resume attempts start with a clean fenced episode.
    await tx
      .update(agentContinuationEpisodes)
      .set({
        state: "closed",
        claimToken: null,
        claimExpiresAt: null,
        dueAt: null,
        failure: {
          code: "PRECONDITION",
          reason: input.reason,
          reasons: [],
        },
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(agentContinuationEpisodes.runId, input.runId),
          ne(agentContinuationEpisodes.state, "closed"),
        ),
      );

    return true;
  });

  if (parked) {
    log.warn(
      {
        runId: input.runId,
        assignmentId: input.assignmentId,
        turnId: input.turnId ?? null,
        reason: input.reason,
      },
      "[FIX] writable-primary-resume-refused-recoverable",
    );
    // Only the worker that committed the rollback can release the slot.
    // A promotion failure cannot undo the durable human answer.
    try {
      await releaseSlotOnIdle({ db, runId: input.runId });
    } catch (error) {
      log.error(
        { runId: input.runId, errorType: error instanceof Error ? error.name : "unknown" },
        "promotion deferred after releasing the resume slot",
      );
    }
  }

  return parked;
}
