import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { AgentTurn, ExecutionAssignment } from "@/lib/db/schema";

import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import pino from "pino";

import { admitAgentGenerationTurn } from "./generation-turn";
import { OWNED_TURN_VARIANTS } from "./turn-variants";

import { agentTurns, executionAssignments } from "@/lib/db/schema";

const log = pino({
  name: "agent-resume",
  level: process.env.LOG_LEVEL ?? "info",
});

/** An ordinary idle wake repeats the retained completed input. Queued messages
 * own their next turn; an interrupted source needs a separate checkpoint proof.
 * Called inside the scheduler/run-locked assignment claim.
 */
export async function admitCompletedAgentResume(
  tx: Db,
  assignment: ExecutionAssignment,
): Promise<void> {
  const [queued] = await tx
    .select({ id: agentTurns.id })
    .from(agentTurns)
    .where(
      and(
        eq(agentTurns.runId, assignment.runId),
        eq(agentTurns.state, "queued"),
      ),
    )
    .limit(1);

  if (queued) return;
  const source = await readParkedAgentTurn(tx, assignment);

  if (!source) return;
  const turn = await admitAgentGenerationTurn(tx, {
    runId: assignment.runId,
    assignmentId: assignment.id,
    variant: "resume",
    prompt: source.prompt,
  });

  log.info(
    {
      runId: assignment.runId,
      assignmentId: assignment.id,
      sourceTurnId: source.id,
      turnId: turn.id,
    },
    "agent-completed-turn-resume-admitted",
  );
}

/** Admission, workspace verification and prompt dispatch must all select
 * the same immediate predecessor. A pressure wake rolled back before any
 * command was sent is not a new execution and carries no checkout proof. */
export async function readParkedAgentTurn(
  db: Db,
  assignment: ExecutionAssignment,
  resume?: Pick<AgentTurn, "ordinal" | "prompt">,
): Promise<AgentTurn | null> {
  // ADR-182: a steer is never a turn to repeat — it rode its parent's.
  const [source] = await db
    .select()
    .from(agentTurns)
    .where(
      and(
        eq(agentTurns.runId, assignment.runId),
        resume && lt(agentTurns.ordinal, resume.ordinal),
        inArray(agentTurns.variant, [...OWNED_TURN_VARIANTS]),
        sql`NOT (
          ${agentTurns.variant} = 'resume' AND ${agentTurns.state} = 'superseded'
          AND ${agentTurns.commandId} IS NULL AND EXISTS (
            SELECT 1 FROM execution_assignments rolled_back
            WHERE rolled_back.id = ${agentTurns.executionAssignmentId}
              AND rolled_back.run_id = ${agentTurns.runId}
              AND rolled_back.epoch = ${agentTurns.assignmentEpoch}
              AND rolled_back.execution_host_id = ${assignment.executionHostId}
              AND rolled_back.state = 'released'
              AND rolled_back.released_reason = 'pressure_resume_blocked'
          )
        )`,
      ),
    )
    .orderBy(desc(agentTurns.ordinal))
    .limit(1);

  if (
    source?.state !== "applied" ||
    !source.executionAssignmentId ||
    (resume && source.prompt !== resume.prompt)
  ) return null;
  const [prior] = await db
    .select()
    .from(executionAssignments)
    .where(eq(executionAssignments.id, source.executionAssignmentId));

  if (
    prior?.state !== "released" ||
    prior.releasedReason !== "parked" ||
    prior.runId !== assignment.runId ||
    prior.epoch !== source.assignmentEpoch ||
    prior.epoch >= assignment.epoch ||
    prior.executionHostId !== assignment.executionHostId
  )
    return null;

  return source;
}
