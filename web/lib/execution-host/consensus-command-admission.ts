import "server-only";

import type { Db } from "./db";

import { and, eq, sql } from "drizzle-orm";
import { runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

export function draftRoundIdentity(
  parentRunId: string,
  nodeAttemptId: string,
  round: number,
  participantId: string,
) {
  return and(
    eq(runs.parentRunId, parentRunId),
    sql`${runs.triggerPayload}->>'kind' = 'consensus_draft'`,
    sql`${runs.triggerPayload}->>'nodeAttemptId' = ${nodeAttemptId}`,
    sql`${runs.triggerPayload}->>'participantId' = ${participantId}`,
    sql`${runs.triggerPayload}->>'round' = ${String(round)}`,
  );
}

/** Preparation can run while the parent is parked, before the child is Running.
 * Revalidate that the current round still owns this exact independent checkout. */
export async function assertDraftPreparation(
  db: Db,
  runId: string,
): Promise<void> {
  const current = await db.execute(sql`
    SELECT 1 FROM runs child
    JOIN runs parent ON parent.id=child.parent_run_id AND parent.project_id=child.project_id
    JOIN node_attempts attempt ON attempt.id=child.trigger_payload->>'nodeAttemptId'
      AND attempt.run_id=parent.id AND attempt.node_id=parent.current_step_id
    JOIN workspaces source ON source.run_id=parent.id AND source.ownership_kind='host_owned'
    JOIN workspaces draft ON draft.run_id=child.id AND draft.ownership_kind='host_owned'
    WHERE child.id=${runId} AND child.run_kind='agent' AND child.trigger_source='flow'
      AND child.agent_workspace='repo_read' AND child.workspace_mode='own'
      AND parent.run_kind='flow' AND parent.status IN ('Running','WaitingOnChildren')
      AND parent.company_cancellation_intent IS NULL
      AND child.root_run_id=coalesce(parent.root_run_id,parent.id)
      AND child.task_id IS NOT DISTINCT FROM parent.task_id
      AND child.created_by_user_id IS NOT DISTINCT FROM parent.created_by_user_id
      AND child.trigger_payload->>'nodeId'=parent.current_step_id
      AND child.trigger_payload->>'participantKind'=CASE WHEN child.agent_id IS NULL THEN 'runner' ELSE 'agent' END
      AND attempt.node_type='consensus' AND attempt.status IN ('Running','NeedsInput')
      AND source.removed_at IS NULL AND source.archived_at IS NULL
      AND source.execution_host_id=draft.execution_host_id AND source.base_commit=draft.base_commit
      AND NOT EXISTS (SELECT 1 FROM node_attempts later WHERE later.run_id=parent.id
        AND later.node_id=attempt.node_id AND later.attempt>attempt.attempt)
      AND NOT EXISTS (SELECT 1 FROM runs later WHERE later.parent_run_id=parent.id
        AND later.trigger_payload->>'kind'='consensus_draft'
        AND later.trigger_payload->>'nodeAttemptId'=attempt.id
        AND (later.trigger_payload->>'round')::integer>(child.trigger_payload->>'round')::integer)
  `);
  if (!current.rowCount)
    throw new MaisterError(
      "CONFLICT",
      "The consensus round no longer owns this participant",
      {
        details: { reason: "consensus_child_scope_changed" },
      },
    );
}

/** Acquire parent, node-attempt and child authority before a command owner locks its local generation. */
export async function lockConsensusDraftCommandAdmission(
  db: Db,
  runId: string,
): Promise<void> {
  await db.execute(
    sql`SELECT lock_consensus_draft_command_admission(${runId})`,
  );
}

/** Mutation paths lock the hierarchy first; the SQL state guard then validates only actual outbound transitions. */
export async function lockConsensusDraftCommandHierarchy(
  db: Db,
  runId: string,
): Promise<void> {
  await db.execute(
    sql`SELECT lock_consensus_draft_command_hierarchy(${runId})`,
  );
}
