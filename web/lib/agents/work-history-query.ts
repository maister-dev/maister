import "server-only";

import type {
  ProjectAgentWorkFilters,
  ProjectAgentWorkItem,
} from "./work-history-contract";
import type { WorkCursorPosition } from "./work-cursor";
import type { KnowledgePrincipalIdentity } from "@/lib/brain/knowledge-access";

import { sql, type SQL } from "drizzle-orm";

import { utcTimestamp } from "./activity-queries";
import {
  projectAgentParticipationSql,
  projectAgentRunPredicate,
  workProjectAuthoritySql,
  workProjectAuthoritySqlFor,
  workRunNeedsDisclosureSql,
  workRunNeedsDisclosureSqlFor,
  workRunOutcomeSql,
  workRunRoleSql,
} from "./work-history-sources";
import {
  workCurrentClosureSql,
  workDeliverySql,
  workPrReopenedPredicate,
  workRejectedPredicate,
  workReportAcceptanceSql,
  workReturnPredicate,
  workReturnWitnessSql,
  workSuccessorPredicate,
} from "./work-outcome-sources";

export const WORK_BATCH_SIZE = 100;
export const WORK_BATCH_LIMIT = 5;

export type WorkHistoryWindow = {
  projectId: string;
  agentId: string;
  userId: string;
  taskId?: string;
  taskKey: string;
  canReadRepoFiles: boolean;
  filters: ProjectAgentWorkFilters;
  highWater: string;
};

type WorkBatchInput = WorkHistoryWindow & {
  allowedRunIds: readonly string[];
  before?: WorkCursorPosition;
};

export type WorkCandidate = ProjectAgentWorkItem & {
  matches: boolean;
  hasMore: boolean;
};

function taskSelector({ taskId, taskKey, filters }: WorkHistoryWindow): SQL {
  if (taskId) return sql`t.id = ${taskId}`;
  const query = filters.query;

  if (!query) return sql`TRUE`;

  // Board titles are searchable as literals. Never search the prompt or a Run.
  return sql`(t.number::text = ${query}
    OR lower(${taskKey} || '-' || t.number) = lower(${query})
    OR strpos(lower(t.title), lower(${query})) > 0)`;
}

/** Source authorization precedes the candidate budget, including for delegated Runs. */
export function guardedWorkRunsSql(
  input: WorkHistoryWindow,
  identity: KnowledgePrincipalIdentity,
): SQL {
  return sql`
    SELECT r.id FROM runs r
    ${projectAgentParticipationSql(input)}
    JOIN tasks t ON t.id = participation.task_id AND t.project_id = r.project_id
    WHERE r.project_id = ${input.projectId}
      AND participation.at <= ${input.highWater}::timestamptz
      AND (participation.role = 'node_participant' OR ${workRunNeedsDisclosureSql()})
      AND ${workProjectAuthoritySql(identity)}
      AND ${taskSelector(input)}
    UNION
    SELECT successor.id FROM runs r
    JOIN tasks t ON t.project_id = r.project_id AND t.id = r.task_id
    JOIN task_launch_intents i ON ${workReturnWitnessSql()}
    JOIN runs successor ON ${workSuccessorPredicate()}
    WHERE ${projectAgentRunPredicate(input)} AND ${workRunRoleSql()} = 'primary'
      AND r.activity_sort_at <= ${input.highWater}::timestamptz
      AND i.accepted_at <= ${input.highWater}::timestamptz
      AND ${taskSelector(input)}
      AND ${workRunNeedsDisclosureSqlFor("successor")}
      AND ${workProjectAuthoritySqlFor(identity, "successor")}
  `;
}

/** A legacy event needs a single corroborated identity for that exact incarnation. */
function assignmentSideSql(
  input: WorkBatchInput,
  side: "previous" | "next",
): SQL {
  const agent =
    side === "previous"
      ? sql`a.agent_target_witness#>>'{previous,agentId}'`
      : sql`a.agent_target_witness#>>'{next,agentId}'`;
  const target =
    side === "previous"
      ? sql`a.payload->'previousTarget'`
      : sql`a.payload->'nextTarget'`;
  const revision =
    side === "previous"
      ? sql`a.payload->>'previousTargetRevision'`
      : sql`a.payload->>'nextTargetRevision'`;

  return sql`
    SELECT a.task_id, a.created_at AS at, ${revision} AS revision,
      ${target}->>'attachmentId' AS link_id, a.agent_target_witness IS NULL AS legacy
    FROM task_activity a
    WHERE a.project_id = ${input.projectId} AND a.event_kind = 'execution_target_changed'
      ${input.taskId ? sql`AND a.task_id = ${input.taskId}` : sql.empty()}
      AND (${agent} = ${input.agentId} OR (
        a.agent_target_witness IS NULL AND ${target}->>'kind' = 'agent'
        AND (SELECT count(DISTINCT evidence.agent_id) = 1
               AND min(evidence.agent_id) = ${input.agentId}
             FROM (
               SELECT l.agent_id FROM agent_project_links l
               WHERE l.project_id = a.project_id AND l.id = ${target}->>'attachmentId'
                 AND l.created_at <= a.created_at
               UNION ALL
               SELECT v.source_agent_id FROM visible_runs v
               WHERE v.task_id = a.task_id AND v.role = 'primary'
                 AND v.agent_link_id = ${target}->>'attachmentId'
                 AND v.target_revision = ${revision}
             ) evidence)
        AND NOT EXISTS (
          SELECT 1 FROM runs conflicting
          WHERE conflicting.project_id = a.project_id AND conflicting.task_id = a.task_id
            AND conflicting.execution_role = 'primary'
            AND conflicting.execution_witness->>'attachmentId' = ${target}->>'attachmentId'
            AND conflicting.execution_witness->>'targetRevision' = ${revision}
            AND conflicting.source_agent_id IS DISTINCT FROM ${input.agentId}
        )
      ))
  `;
}

export function visibleWorkSourceSql(allowedRunIds: readonly string[]): SQL {
  return sql`(NOT ${workRunNeedsDisclosureSql()} OR r.id = ANY(${sql.param(allowedRunIds)}::text[]))`;
}

export function visibleWorkRunSql(allowedRunIds: readonly string[]): SQL {
  return sql`((participation.role <> 'node_participant' AND NOT ${workRunNeedsDisclosureSql()})
    OR r.id = ANY(${sql.param(allowedRunIds)}::text[]))`;
}

function visibleRunsSql(input: WorkBatchInput): SQL {
  return sql`
    SELECT r.id, participation.task_id, participation.agent_id AS source_agent_id,
      coalesce(r.agent_link_id, r.execution_witness->>'attachmentId') AS agent_link_id,
      r.execution_witness->>'targetRevision' AS target_revision,
      r.primary_attempt_number, participation.at,
      participation.role <> 'node_participant' AND r.activity_timestamp_provenance NOT IN ('launch','verified_creation') AS estimated,
      r.run_kind = 'agent' AND r.execution_role IS NULL AS legacy,
      participation.role, ${workRunOutcomeSql()} AS outcome,
      ${
        input.canReadRepoFiles
          ? sql`CASE WHEN participation.role = 'primary'
        THEN ${workDeliverySql()} END`
          : sql`NULL::text`
      } AS delivery
    FROM runs r
    ${projectAgentParticipationSql(input)}
    JOIN tasks t ON t.id = participation.task_id AND t.project_id = r.project_id
    LEFT JOIN workspaces w ON w.run_id = r.id AND w.project_id = t.project_id
    WHERE r.project_id = ${input.projectId}
      AND participation.at <= ${input.highWater}::timestamptz
      AND ${visibleWorkRunSql(input.allowedRunIds)}
      AND ${taskSelector(input)}
  `;
}

function assignmentFactsSql(input: WorkBatchInput): SQL {
  // Apply the watermark after this join. An assignment witnessed after the
  // first page must never enter an older page as an undated legacy target.
  return sql`
    SELECT t.id AS task_id, 'assigned' AS role, a.at, a.legacy,
      l.id AS link_id, t.target_revision::text AS revision
    FROM tasks t JOIN agent_project_links l
      ON l.project_id = t.project_id AND l.id = t.assigned_agent_link_id
    LEFT JOIN target_changes a ON a.task_id = t.id
      AND a.link_id = l.id AND a.revision = t.target_revision::text
    WHERE t.project_id = ${input.projectId} AND l.agent_id = ${input.agentId}
      AND t.created_at <= ${input.highWater}::timestamptz
      AND ${taskSelector(input)}
    UNION ALL
    SELECT t.id, 'previously_assigned', a.at, a.legacy, a.link_id, a.revision
    FROM target_changes a JOIN tasks t ON t.id = a.task_id
    WHERE t.project_id = ${input.projectId} AND ${taskSelector(input)}
      AND (t.assigned_agent_link_id IS DISTINCT FROM a.link_id
        OR t.target_revision::text IS DISTINCT FROM a.revision)
  `;
}

/** Exact closures and handoffs are content, never projected to readBoard-only viewers. */
function historicalFactsSql(input: WorkBatchInput): SQL {
  if (!input.canReadRepoFiles) return sql.empty();

  return sql`
    UNION ALL
    SELECT v.task_id, v.role, a.created_at, false, false,
      CASE WHEN ${workReportAcceptanceSql()} THEN 'accepted' ELSE 'completed' END,
      v.delivery, CASE WHEN ${workCurrentClosureSql()} THEN v.id END
    FROM visible_runs v
    JOIN runs r ON r.id = v.id
    JOIN tasks t ON t.id = r.task_id AND t.project_id = r.project_id
    JOIN task_activity a ON a.task_id = t.id AND a.project_id = t.project_id
      AND a.event_kind = 'task_completed' AND a.payload->>'runId' = r.id
    WHERE v.role = 'primary'
      AND (a.payload->>'cause' IS DISTINCT FROM 'non_code_acceptance' OR ${workReportAcceptanceSql()})
    UNION ALL
    SELECT v.task_id, v.role, event.at, false, false, event.outcome, v.delivery, NULL
    FROM visible_runs v
    JOIN runs r ON r.id = v.id
    JOIN tasks t ON t.id = r.task_id AND t.project_id = r.project_id
    CROSS JOIN LATERAL (
      SELECT i.accepted_at, 'returned' FROM task_launch_intents i
      WHERE ${workReturnPredicate(input.allowedRunIds)}
      UNION ALL
      SELECT i.accepted_at, 'reopened' FROM task_launch_intents i
      WHERE ${workReturnPredicate(input.allowedRunIds)}
        AND i.settings_snapshot#>'{returnContext,reopenedCompletedTask}' = 'true'::jsonb
      UNION ALL
      SELECT e.occurred_at, 'reopened' FROM domain_events e WHERE ${workPrReopenedPredicate()}
      UNION ALL
      SELECT q.published_at, 'rejected' FROM task_qualifications q WHERE ${workRejectedPredicate()}
    ) AS event(at, outcome)
    WHERE v.role IN ('primary','qualifier') AND event.at IS NOT NULL
  `;
}

function keyset(before: WorkCursorPosition | undefined): SQL {
  if (!before) return sql.empty();
  if (before.at === null)
    return sql`WHERE g.at IS NULL AND g.task_id < ${before.id}`;

  return sql`WHERE (g.at IS NULL OR (g.at, g.task_id) < (${before.at}::timestamptz, ${before.id}))`;
}

/** Each row is a task. High fan-out attempts never consume task page slots. */
export function projectAgentWorkBatchSql(input: WorkBatchInput): SQL {
  const { role, outcome, delivery, from, to } = input.filters;

  return sql`
    WITH visible_runs AS (${visibleRunsSql(input)}),
    target_changes AS (
      ${assignmentSideSql(input, "next")}
      UNION ALL
      ${assignmentSideSql(input, "previous")}
    ),
    assignments AS (${assignmentFactsSql(input)}),
    primaries AS (
      SELECT DISTINCT ON (task_id) task_id, id FROM visible_runs
      WHERE role = 'primary'
      ORDER BY task_id, primary_attempt_number DESC, id DESC
    ),
    attempted_targets AS (
      SELECT DISTINCT task_id, agent_link_id, target_revision FROM visible_runs
      WHERE role = 'primary'
    ),
    facts(task_id, role, at, estimated, legacy, outcome, delivery, resolution) AS (
      SELECT a.task_id, a.role, a.at, false, a.legacy,
        CASE WHEN p.task_id IS NULL THEN 'unattempted' END,
        CASE WHEN p.task_id IS NULL THEN 'none' END, NULL::text
      FROM assignments a LEFT JOIN attempted_targets p ON p.task_id = a.task_id
        AND p.agent_link_id = a.link_id AND p.target_revision = a.revision
      UNION ALL
      SELECT task_id, role, at, estimated, legacy, outcome, delivery, NULL FROM visible_runs
      ${historicalFactsSql(input)}
    ),
    events AS (
      SELECT f.*, coalesce((
        TRUE
        ${role ? sql`AND f.role = ${role}` : sql.empty()}
        ${from ? sql`AND f.at >= ${from}::timestamptz` : sql.empty()}
        ${to ? sql`AND f.at < ${to}::timestamptz` : sql.empty()}
      ), false) AS in_scope,
      coalesce((
        TRUE
        ${outcome ? sql`AND f.outcome = ${outcome}` : sql.empty()}
        ${delivery ? sql`AND f.delivery = ${delivery}` : sql.empty()}
      ), false) AS qualifies
      FROM facts f WHERE f.at IS NULL OR f.at <= ${input.highWater}::timestamptz
    ),
    groups AS (
      SELECT task_id,
        array_agg(DISTINCT role ORDER BY role) AS roles,
        array_remove(array_agg(DISTINCT outcome ORDER BY outcome), NULL) AS outcomes,
        array_remove(array_agg(DISTINCT delivery ORDER BY delivery), NULL) AS deliveries,
        CASE WHEN count(DISTINCT resolution) = 1 THEN min(resolution) END AS resolution,
        bool_or(legacy) AS partial,
        bool_or(in_scope AND qualifies) AS matches,
        CASE WHEN bool_or(in_scope AND qualifies)
          THEN max(at) FILTER (WHERE in_scope AND qualifies)
          ELSE max(at) FILTER (WHERE in_scope)
        END AS at,
        (array_agg(estimated ORDER BY at DESC NULLS LAST, estimated)
          FILTER (WHERE in_scope AND qualifies))[1] AS estimated
      FROM events GROUP BY task_id HAVING bool_or(in_scope)
    )
    SELECT g.task_id AS "taskId", t.number AS "taskNumber",
      nullif(left(t.title, 4096), '') AS title, t.status,
      g.roles, g.outcomes, g.deliveries, g.matches,
      lead(g.task_id) OVER (ORDER BY g.at DESC NULLS LAST, g.task_id DESC) IS NOT NULL AS "hasMore",
      ${utcTimestamp(sql`g.at`)} AS "lastActivityAt", g.estimated,
      CASE WHEN g.partial THEN 'partial' ELSE 'proven' END AS attribution,
      ${input.canReadRepoFiles ? sql`p.id` : sql`NULL`} AS "latestPrimaryRunId",
      g.resolution AS "resolvingRunId", ${input.canReadRepoFiles}::boolean AS "canInspect"
    FROM groups g JOIN tasks t ON t.id = g.task_id AND t.project_id = ${input.projectId}
    LEFT JOIN primaries p ON p.task_id = g.task_id
    ${keyset(input.before)}
    ORDER BY g.at DESC NULLS LAST, g.task_id DESC LIMIT ${WORK_BATCH_SIZE}
  `;
}
