import "server-only";

import type { HitlRequest } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { AnyColumn, SQL } from "drizzle-orm";

import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { agentTurns, executionCommands, hitlRequests, runs, taskClarifications } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { hasAssignedSnapshotLimit } from "@/lib/hitl-assigned-question-view";

export function assertAssignedSnapshotResumable(schema: unknown): void {
  if (hasAssignedSnapshotLimit(schema)) {
    throw new MaisterError("PRECONDITION",
      "The checkout exceeded snapshot limits. Preserve the work and use a non-resuming disposition.",
      { details: { reason: "writable_resume_snapshot_limit" } },
    );
  }
}

const log = pino({
  name: "assigned-question-state",
  level: process.env.LOG_LEVEL ?? "info",
});

export type AssignedQuestionResumableRow = Pick<
  HitlRequest,
  | "assignedQuestionVersion"
  | "respondedAt"
  | "supersededAt"
  | "chosenDisposition"
  | "continuationOutcome"
  | "successorRunId"
  | "runId"
> & {
  response?: unknown;
  schema?: unknown;
  continuationReason?: HitlRequest["continuationReason"];
};

function hasIssuedAgentResumeGrant(response: unknown): boolean {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return false;
  }
  const grant = (response as Record<string, unknown>)._agentResume;

  return grant !== null && typeof grant === "object" && !Array.isArray(grant);
}

/**
 * Whether an assigned primary question is currently eligible to INITIATE a
 * same-Run resume grant (pre-grant / queued check, ADR-256 / EDGE-DAC-02 / F11).
 */
export function isAssignedQuestionResumeGrantEligible(
  hitl: AssignedQuestionResumableRow,
): boolean {
  if (hitl.assignedQuestionVersion === null) return true;
  if (hasAssignedSnapshotLimit(hitl.schema)) return false;
  if (!hitl.respondedAt || hitl.supersededAt) return false;
  if (
    hitl.continuationOutcome === "refused" ||
    hitl.continuationOutcome === "terminal"
  ) {
    return false;
  }
  if (hitl.chosenDisposition === "resume") return true;

  return (
    hitl.continuationOutcome === "queued" &&
    (hitl.successorRunId === hitl.runId ||
      (hitl.successorRunId === null &&
        hitl.chosenDisposition === "new_attempt" &&
        hitl.continuationReason === "explicit_resume"))
  );
}

/**
 * Single source of truth for whether an assigned primary question is authorized
 * to resume or continue verifying an already-issued same-Run continuation grant
 * (ADR-256 / EDGE-DAC-02 / F11).
 *
 * - Non-assigned questions return true (caller applies its own legacy/operational rule).
 * - Unanswered or superseded assigned questions cannot resume.
 * - `chosenDisposition === "resume"` is resumable.
 * - An explicit Resume queues the same-Run grant. A new-attempt answer
 *   defers the immutable successor binding until prompt acceptance.
 *   The grant remains valid after acceptance sets `continuationOutcome = "continued"`
 *   so terminal application, media verification, and recovery never self-invalidate
 *   an already-issued `_agentResume` grant.
 */
export function isAssignedQuestionResumable(
  hitl: AssignedQuestionResumableRow,
): boolean {
  if (isAssignedQuestionResumeGrantEligible(hitl)) return true;
  if (hitl.assignedQuestionVersion === null) return true;
  if (!hitl.respondedAt || hitl.supersededAt) return false;

  return (
    hitl.continuationOutcome === "continued" &&
    hitl.successorRunId === hitl.runId &&
    hasIssuedAgentResumeGrant(hitl.response)
  );
}

/**
 * SQL predicate matching runs that are NOT blocked by an open, `record_only`,
 * refused, or unconfirmed `new_attempt` assigned primary question. Used by both
 * C3 scheduler promotion and the agent continuation worker so generic wakes
 * never claim a suppressed or refused checkpoint.
 */
export function assignedQuestionResumeAllowedSql(
  runIdRef: AnyColumn | SQL,
): SQL<boolean> {
  return sql<boolean>`NOT EXISTS (
    SELECT 1 FROM hitl_requests aq
    WHERE aq.run_id = ${runIdRef}
      AND aq.kind = 'agent_question'
      AND aq.assigned_question_version IS NOT NULL
      AND aq.superseded_at IS NULL
      AND aq.activation_state IN ('pending_termination', 'active')
      AND aq.response->'_agentResume' IS NULL
      AND (
        aq.responded_at IS NOT NULL
        AND aq.schema->'parkedWorkspaceSnapshot'->'limitAxis' IS NULL
        AND aq.continuation_outcome IS DISTINCT FROM 'refused'
        AND aq.continuation_outcome IS DISTINCT FROM 'terminal'
        AND (
          aq.chosen_disposition = 'resume'
          OR (aq.continuation_outcome = 'queued' AND (
            aq.successor_run_id = aq.run_id
            OR (aq.successor_run_id IS NULL AND aq.chosen_disposition = 'new_attempt'
              AND aq.continuation_reason = 'explicit_resume')
          ))
        )
      ) IS NOT TRUE
  )`;
}

/**
 * Clear stale `runs.resume_requested_at` wakes on parked `NeedsInputIdle`
 * agent runs whose current assigned primary question is suppressed or
 * unanswered (EDGE-DAC-02).
 */
export async function clearSuppressedAssignedQuestionWakes(
  tx: Db,
  runId?: string,
): Promise<number> {
  const cleared = await tx
    .update(runs)
    .set({ resumeRequestedAt: null })
    .where(
      and(
        runId ? eq(runs.id, runId) : undefined,
        eq(runs.runKind, "agent"),
        eq(runs.status, "NeedsInputIdle"),
        isNotNull(runs.resumeRequestedAt),
        sql`NOT (${assignedQuestionResumeAllowedSql(runs.id)})`,
      ),
    )
    .returning({ id: runs.id });

  return cleared.length;
}

export async function supersedeOpenAssignedQuestions(tx: Db, runId: string, endedAt: Date): Promise<void> {
  // Preserve answered questions and immutable receipts on all abandonment paths.
  const closed = await tx
    .update(hitlRequests)
    .set({ supersededAt: endedAt })
    .where(
      and(
        eq(hitlRequests.runId, runId),
        eq(hitlRequests.kind, "agent_question"),
        isNotNull(hitlRequests.assignedQuestionVersion),
        isNull(hitlRequests.respondedAt),
        isNull(hitlRequests.supersededAt),
      ),
    )
    .returning({ id: hitlRequests.id });

  if (closed.length)
    await tx.update(taskClarifications)
      .set({ status: "cancelled", cancelReason: "session_ended" })
      .where(and(
        inArray(taskClarifications.sourceHitlRequestId, closed.map((row) => row.id)),
        eq(taskClarifications.status, "open"),
      ));
}

/** Run finalization holds the source lock. A transferred question belongs
 * to the successor even before it has a bound Run. */
export async function settleSourceQuestionContinuations(tx: Db, runId: string): Promise<void> {
  const outstanding = and(
    eq(hitlRequests.runId, runId),
    eq(hitlRequests.kind, "agent_question"),
    isNotNull(hitlRequests.assignedQuestionVersion),
    isNotNull(hitlRequests.acceptedId),
    isNull(hitlRequests.supersededAt),
    inArray(hitlRequests.continuationOutcome, ["pending", "queued"]),
    sql`(${hitlRequests.successorRunId} IS NULL OR ${hitlRequests.successorRunId} = ${runId})`,
    sql`${hitlRequests.continuationReason} IS DISTINCT FROM 'new_attempt_accepted'`,
  );
  // A resume command can be admitted before the driver records the receipt.
  const turns = await tx
    .select({ turnId: agentTurns.id, commandId: agentTurns.commandId })
    .from(hitlRequests)
    .innerJoin(agentTurns, and(
      eq(agentTurns.runId, hitlRequests.runId),
      eq(agentTurns.variant, "resume"),
      eq(agentTurns.id, sql`${hitlRequests.response}->'_agentResume'->>'turnId'`),
      eq(agentTurns.executionAssignmentId, sql`${hitlRequests.response}->'_agentResume'->>'assignmentId'`),
    ))
    .where(outstanding);

  for (const { turnId, commandId } of turns) {
    if (commandId)
      await confirmAssignedQuestionPromptAccepted(tx, { runId, turnId, commandId, variant: "resume" });
  }
  const refused = await tx.update(hitlRequests)
    .set({ continuationOutcome: "refused", continuationReason: "session_ended" })
    .where(outstanding)
    .returning({ id: hitlRequests.id });

  if (refused.length)
    log.info({ runId, count: refused.length }, "[FIX:W04] settled undelivered source continuations");
}

/**
 * Record `continuation_outcome = 'continued'` ONLY after driver-confirmed
 * prompt acceptance (never at slot claim). Handles both same-Run resume turns
 * (`variant === "resume"`) and approved `question_new_attempt` successor
 * initial turns (`variant === "initial"`).
 */
export async function confirmAssignedQuestionPromptAccepted(
  db: Db,
  input: Readonly<{
    runId: string;
    turnId: string;
    variant: string;
    commandId: string;
  }>,
): Promise<number> {
  if (input.variant !== "initial" && input.variant !== "resume") return 0;
  // A refused admission can be acknowledged by the transport. Only a durable
  // prompt admission or successful execution proves the host took this turn.
  const [command] = await db
    .select({
      state: executionCommands.state,
      acceptedAt: executionCommands.acceptedAt,
      assignmentId: executionCommands.executionAssignmentId,
      transportState: executionCommands.transportState,
    })
    .from(executionCommands)
    .where(and(
      eq(executionCommands.id, input.commandId),
      eq(executionCommands.kind, "session.prompt"),
      eq(executionCommands.runId, input.runId),
      eq(executionCommands.ownerKind, "agent_turn"),
      sql`${executionCommands.ownerRef}->>'turnId' = ${input.turnId}`,
      sql`${executionCommands.ownerRef}->>'variant' = ${input.variant}`,
      sql`${executionCommands.ownerRef}->>'assignmentId' = ${executionCommands.executionAssignmentId}`,
    ))
    .limit(1);

  if (
    !command ||
    (command.state !== "accepted" &&
      command.state !== "succeeded" &&
      command.acceptedAt === null)
  ) {
    log.debug(
      {
        runId: input.runId,
        turnId: input.turnId,
        commandId: input.commandId,
        commandState: command?.state ?? null,
        transportState: command?.transportState ?? null,
      },
      "[FIX:P13] waiting for the owned prompt's durable admission",
    );

    return 0;
  }

  if (input.variant === "resume") {
    const updated = await db
      .update(hitlRequests)
      .set({
        continuationOutcome: "continued",
        successorRunId: input.runId,
        continuationReason: null,
        deliveryCommandId: sql`coalesce(${hitlRequests.deliveryCommandId}, ${input.commandId})`,
      })
      .where(
        and(
          eq(hitlRequests.runId, input.runId),
          eq(hitlRequests.kind, "agent_question"),
          isNotNull(hitlRequests.assignedQuestionVersion),
          isNull(hitlRequests.supersededAt),
          isNotNull(hitlRequests.respondedAt),
          sql`${hitlRequests.response}->'_agentResume'->>'turnId' = ${input.turnId}`,
          sql`${hitlRequests.response}->'_agentResume'->>'assignmentId' = ${command.assignmentId}`,
          inArray(hitlRequests.continuationOutcome, ["queued", "pending"]),
        ),
      )
      .returning({ id: hitlRequests.id });

    if (updated.length > 0) {
      log.info(
        {
          runId: input.runId,
          turnId: input.turnId,
          variant: input.variant,
          commandId: input.commandId,
          hitlRequestId: updated[0].id,
        },
        "assigned-question-prompt-accepted",
      );
    }

    return updated.length;
  }

  if (input.variant === "initial") {
    const [run] = await db
      .select({ executionWitness: runs.executionWitness })
      .from(runs)
      .where(eq(runs.id, input.runId))
      .limit(1);
    const handoff = run?.executionWitness?.predecessorHandoff;

    if (handoff?.kind !== "question_new_attempt" || !handoff.hitlRequestId) {
      return 0;
    }

    const updated = await db
      .update(hitlRequests)
      .set({
        continuationOutcome: "continued",
        continuationReason: null,
        deliveryCommandId: sql`coalesce(${hitlRequests.deliveryCommandId}, ${input.commandId})`,
      })
      .where(
        and(
          eq(hitlRequests.id, handoff.hitlRequestId),
          eq(hitlRequests.runId, handoff.predecessorRunId),
          eq(hitlRequests.successorRunId, input.runId),
          eq(hitlRequests.kind, "agent_question"),
          isNotNull(hitlRequests.assignedQuestionVersion),
          isNull(hitlRequests.supersededAt),
          isNotNull(hitlRequests.respondedAt),
          inArray(hitlRequests.continuationOutcome, ["queued", "pending"]),
        ),
      )
      .returning({ id: hitlRequests.id });

    if (updated.length > 0) {
      log.info(
        {
          runId: input.runId,
          predecessorRunId: handoff.predecessorRunId,
          turnId: input.turnId,
          variant: input.variant,
          commandId: input.commandId,
          hitlRequestId: updated[0].id,
        },
        "assigned-question-prompt-accepted",
      );
    }

    return updated.length;
  }

  return 0;
}
