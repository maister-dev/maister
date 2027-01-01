import "server-only";

import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

import { workRunNeedsDisclosureSqlFor } from "./work-history-sources";

import { primaryExecutionRunSql } from "@/lib/tasks/primary-execution";

/** Shared by search and detail. The outer query owns r (Run) and w (workspace). */
export function workDeliverySql(): SQL {
  return sql`CASE
    WHEN r.result_contract->>'kind' = 'agent_task'
      AND r.delivery_policy_snapshot->>'deliveryObligation' = 'non_code_report'
      AND r.agent_workspace IN ('repo_read', 'none') THEN 'report'
    WHEN w.promotion_state = 'failed' THEN 'failed'
    WHEN w.pr_state = 'merged' THEN 'merged'
    WHEN w.promotion_state = 'done' AND COALESCE(w.promotion_mode,
      CASE WHEN w.pr_url IS NOT NULL OR w.pr_number IS NOT NULL THEN 'pull_request'
           ELSE r.delivery_policy_snapshot->>'strategy' END
    ) IN ('local_merge','merge','rebase_merge','ai_rebase_merge') THEN 'merged'
    WHEN w.pr_url IS NOT NULL OR w.pr_number IS NOT NULL THEN 'pull_request'
    WHEN w.promotion_state = 'done' AND w.branch IS NOT NULL THEN 'branch'
    WHEN w.promotion_state = 'claiming' OR r.status = 'Review' THEN 'pending'
    WHEN w.promotion_state IS NULL OR w.promotion_state = 'none' THEN 'none'
    ELSE 'unknown'
  END`;
}

export function workReturnWitnessSql(): SQL {
  return sql`i.project_id = r.project_id AND i.task_id = r.task_id
    AND i.execution_witness->>'predecessorRunId' = r.id
    AND i.execution_witness#>>'{predecessorHandoff,kind}' = 'return_for_corrections'
    AND i.execution_witness#>>'{predecessorHandoff,predecessorRunId}' = r.id
    AND i.settings_snapshot#>>'{returnContext,predecessorRunId}' = r.id
    AND i.settings_snapshot#>'{returnContext,version}' = '1'::jsonb
    AND i.settings_snapshot#>'{returnContext,reopenedCompletedTask}' =
      COALESCE(i.execution_witness#>'{predecessorHandoff,reopenedCompletedTask}', 'false'::jsonb)`;
}

export function workSuccessorPredicate(): SQL {
  return sql`successor.project_id = r.project_id AND successor.task_id = r.task_id
    AND successor.id = i.run_id AND successor.task_launch_intent_id = i.id
    AND successor.execution_role = 'primary' AND successor.agent_conversation_id IS NULL
    AND successor.execution_witness = i.execution_witness`;
}

/** P8 stores the accepted return on the intent before a successor Run exists. */
export function workReturnPredicate(allowedRunIds?: readonly string[]): SQL {
  const visibleSuccessor =
    allowedRunIds === undefined
      ? sql.empty()
      : sql`AND (NOT ${workRunNeedsDisclosureSqlFor("successor")} OR successor.id = ANY(${sql.param(allowedRunIds)}::text[]))`;

  return sql`${workReturnWitnessSql()}
    AND (i.run_id IS NULL AND i.original_run_id IS NULL OR EXISTS (
      SELECT 1 FROM runs successor WHERE ${workSuccessorPredicate()}
        ${visibleSuccessor}
    ))`;
}

export function workPrReopenedPredicate(): SQL {
  return sql`e.project_id = r.project_id AND e.task_id = r.task_id AND e.run_id = r.id
    AND e.kind = 'run.review_opened' AND e.payload->>'cause' = 'pr_reopened'`;
}

/** Only explicit rejection of a submitted qualification is a rejection here. */
export function workRejectedPredicate(): SQL {
  return sql`q.project_id = r.project_id AND q.task_id = r.task_id
    AND q.author_run_id = r.id AND q.publication_state = 'rejected'`;
}

/** Report acceptance is an explicit decision over the frozen target, never inferred from Git. */
export function workReportAcceptanceSql(): SQL {
  return sql`(a.payload->>'cause' = 'non_code_acceptance'
    AND a.payload->>'decision' = 'accepted'
    AND a.payload->'targetRevision' = r.execution_witness->'targetRevision'
    AND r.delivery_policy_snapshot->>'deliveryObligation' = 'non_code_report'
    AND length(a.payload->>'actorUserId') BETWEEN 1 AND 256
    AND jsonb_typeof(a.payload->'resultRevision') = 'number'
    AND a.payload->>'resultRevision' ~ '^[1-9][0-9]*$'
    AND a.payload->>'resultSha256' ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof(a.payload->'acceptedAt') = 'string') IS TRUE`;
}

/** Completion is historical even after reopening. Use the same report proof as work history. */
export function completedAgentTaskSql(runId: SQLWrapper): SQL<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM runs r JOIN task_activity a
      ON a.project_id = r.project_id AND a.task_id = r.task_id
      AND a.event_kind = 'task_completed' AND a.payload->>'runId' = r.id
    WHERE r.id = ${runId} AND r.run_kind = 'agent' AND r.status = 'Done'
      AND ${primaryExecutionRunSql("r")}
      AND (a.payload->>'cause' IS DISTINCT FROM 'non_code_acceptance' OR ${workReportAcceptanceSql()})
  )`;
}

/** A closure a is historical after a superseding event, even before the next Run binds. */
export function workCurrentClosureSql(): SQL {
  return sql`(t.status = 'Done' AND r.status = 'Done'
    AND ${primaryExecutionRunSql("r")}
    AND (a.payload->>'cause' IS DISTINCT FROM 'non_code_acceptance' OR ${workReportAcceptanceSql()})
    AND NOT EXISTS (SELECT 1 FROM task_activity other
      JOIN runs other_primary ON other_primary.project_id = other.project_id
        AND other_primary.task_id = other.task_id AND other_primary.id = other.payload->>'runId'
        AND ${primaryExecutionRunSql("other_primary")}
      WHERE other.project_id = t.project_id AND other.task_id = t.id
        AND other.event_kind = 'task_completed' AND other.id <> a.id
        AND (other.created_at, other.id) > (a.created_at, a.id))
    AND NOT EXISTS (SELECT 1 FROM runs newer
      WHERE newer.project_id = r.project_id AND newer.task_id = r.task_id
        AND ${primaryExecutionRunSql("newer")}
        AND (newer.primary_attempt_number > r.primary_attempt_number
          OR (r.primary_attempt_number IS NULL AND (newer.primary_attempt_number IS NOT NULL
            OR (newer.started_at, newer.id) > (r.started_at, r.id)))))
    AND NOT EXISTS (SELECT 1 FROM domain_events e
      WHERE ${workPrReopenedPredicate()} AND e.occurred_at >= a.created_at)
    AND NOT EXISTS (SELECT 1 FROM task_launch_intents i
      WHERE ${workReturnPredicate()} AND i.accepted_at >= a.created_at))`;
}
