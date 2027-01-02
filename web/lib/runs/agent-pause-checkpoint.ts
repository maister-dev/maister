import "server-only";

import type { Readiness } from "@/lib/execution-host/agent-permission-handoff";
import type { Db } from "@/lib/execution-host/db";

import { and, eq, sql } from "drizzle-orm";

import { executionCommands, runs } from "@/lib/db/schema";
import { markFenced } from "@/lib/execution-host/commands";
import { wasProvenUnsent } from "@/lib/execution-host/outbound-command-continuity";

/** Old workers could issue two checkpoints for the same halted prompt.
 * Reconcile only a matching, already parked hook. An uncertain command
 * still belongs to its original assignment and must settle there. */
export async function reconcileHookOverlap(
  tx: Db,
  runId: string,
): Promise<"absent" | "retained" | "retired"> {
  const [run] = await tx.select({ budgetState: runs.budgetState }).from(runs)
    .where(eq(runs.id, runId)).for("no key update");
  const owner = run?.budgetState?.pauseCheckpoint;

  if (!owner) return "absent";
  if (owner.haltRule) return "retained";
  const [command] = await tx.select().from(executionCommands)
    .where(and(
      eq(executionCommands.id, owner.checkpointCommandId),
      eq(executionCommands.runId, runId),
      eq(executionCommands.kind, "session.checkpoint"),
      sql`EXISTS (
        SELECT 1 FROM hitl_requests h
        JOIN run_session_incarnations i ON i.id::text = h.schema->'agentPrompt'->>'incarnationId'
        JOIN execution_commands parked ON parked.run_id = h.run_id
          AND parked.execution_assignment_id = i.execution_assignment_id
          AND parked.assignment_epoch = i.assignment_epoch AND parked.execution_host_id = i.execution_host_id
          AND parked.target_session_id = i.host_session_id
          AND parked.kind = 'session.checkpoint' AND parked.state = 'succeeded'
        WHERE h.run_id = ${runId} AND h.kind = 'hook_trip' AND h.superseded_at IS NULL
          AND h.schema->'agentPrompt'->>'commandId' = ${owner.promptCommandId}
          AND h.schema->'agentPrompt'->>'assignmentId' = i.execution_assignment_id::text
          AND h.schema->>'supervisorSessionId' = i.host_session_id
          AND i.run_id = h.run_id AND (i.state = 'checkpointed' OR
            (i.state = 'exited' AND h.response->'_agentResume'->>'sourceCommandId' = ${owner.promptCommandId}))
          AND i.execution_assignment_id = ${executionCommands.executionAssignmentId}
          AND i.assignment_epoch = ${executionCommands.assignmentEpoch}
          AND i.execution_host_id = ${executionCommands.executionHostId}
          AND i.host_session_id = ${executionCommands.targetSessionId}
      )`,
    )).for("update");

  if (!command) return "retained";
  if (command.state !== "succeeded") {
    if (command.transportState !== "not_sent" || command.acceptedAt ||
        command.terminalEventId || command.receiptEvidence || !wasProvenUnsent(command))
      return "retained";
    if (command.state === "queued") {
      const fenced = await markFenced(tx, command.id, command.attempts, {
        reason: "superseded_by_hook_checkpoint",
      });

      if (!fenced.changed) return "retained";
    } else if (command.state !== "failed" && command.state !== "fenced") return "retained";
  }
  await tx.update(runs).set({
    budgetState: sql`${runs.budgetState} - 'pauseCheckpoint'`,
  }).where(eq(runs.id, runId));

  return "retired";
}

/** Both held and idle wake paths call this while still owning the Run lock,
 * before handing the prompt to a replacement assignment. */
export async function reconcileResumeCheckpoint(
  tx: Db,
  runId: string,
  readiness: Readiness,
): Promise<string | null> {
  if (readiness?.kind === "pending") return readiness.reason;
  if (readiness?.kind === "ready" && readiness.source.pause?.kind === "hook_trip" &&
      await reconcileHookOverlap(tx, runId) === "retained")
    return "guardrail_checkpoint_pending";

  return null;
}
