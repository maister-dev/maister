import "server-only";

import type {
  ProjectAgentWorkAssignment,
  ProjectAgentWorkClosure,
  ProjectAgentWorkSection,
} from "./work-outcome-contract";
import type { WorkDetailScope, WorkEvent } from "./work-outcome-pages";
import type { Db } from "@/lib/execution-host/db";

import { sql, type SQL } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { nonCodeResultAcceptanceSchema } from "@/lib/run-results/retained-result-digest";

import { readAuthorizedActivityIds } from "./activity-queries";
import { visibleWorkSourceSql } from "./work-history-query";
import {
  projectAgentRunPredicate,
  workProjectAuthoritySql,
  workRunNeedsDisclosureSql,
  workRunRoleSql,
} from "./work-history-sources";
import { workEventPage } from "./work-outcome-pages";
import {
  workCurrentClosureSql,
  workReportAcceptanceSql,
} from "./work-outcome-sources";

const log = pino({
  name: "agent-work-events",
  level: process.env.LOG_LEVEL ?? "info",
});
const actor = sql`json_build_object('type', a.actor_type, 'id', a.actor_id) AS actor`;
const acceptance = nonCodeResultAcceptanceSchema.omit({ runId: true }).extend({
  actorUserId: z.string().min(1).max(256),
  acceptedAt: z.iso.datetime({ offset: true }),
  artifactVersion:
    nonCodeResultAcceptanceSchema.shape.artifactVersion.transform(
      (value) => value ?? null,
    ),
});

type ClosureRow = WorkEvent &
  Omit<ProjectAgentWorkClosure, "activityId" | "acceptance"> & {
    acceptance: unknown;
    targetRevision: number;
  };

function projectClosure(row: ClosureRow): ProjectAgentWorkClosure {
  const { id: activityId, at, runId, actor, cause, current } = row;
  const event = { activityId, at, runId, actor, cause, current };

  if (cause !== "non_code_acceptance") return { ...event, acceptance: null };
  const parsed = acceptance.safeParse(row.acceptance);

  if (!parsed.success || parsed.data.targetRevision !== row.targetRevision) {
    log.warn(
      { reason: "acceptance_binding_conflict" },
      "Inconsistent historical closure",
    );

    return { ...event, current: false, acceptance: null };
  }

  return { ...event, acceptance: parsed.data };
}

export async function readWorkClosurePage(
  db: Db,
  input: WorkDetailScope,
): Promise<ProjectAgentWorkSection<ProjectAgentWorkClosure>> {
  const page = await workEventPage<ClosureRow>(
    db,
    input,
    "closures",
    sql`
    SELECT a.id, a.created_at AS event_at, r.id AS "runId", ${actor},
      (r.execution_witness->>'targetRevision')::integer AS "targetRevision",
      CASE a.payload->>'cause'
        WHEN 'non_code_acceptance' THEN 'non_code_acceptance'
        WHEN 'pr_merged' THEN 'pr_merged'
        ELSE 'completion' END AS cause,
      ${workCurrentClosureSql()} AS current,
      CASE WHEN ${workReportAcceptanceSql()} THEN json_build_object(
        'actorUserId', a.payload->'actorUserId', 'acceptedAt', a.payload->'acceptedAt',
        'targetRevision', a.payload->'targetRevision', 'resultRevision', a.payload->'resultRevision',
        'resultSha256', a.payload->'resultSha256', 'artifactVersion', a.payload->'artifactVersion'
      ) END AS acceptance
    FROM task_activity a
    JOIN tasks t ON t.id = a.task_id AND t.project_id = a.project_id
    JOIN runs r ON r.id = a.payload->>'runId' AND r.task_id = t.id AND r.project_id = t.project_id
    WHERE a.task_id = ${input.taskId} AND a.event_kind = 'task_completed'
      AND ${projectAgentRunPredicate(input)} AND ${workProjectAuthoritySql(input.identity)}
      AND ${visibleWorkSourceSql(input.allowedRunIds)}
      AND ${workRunRoleSql()} = 'primary'`,
  );

  return { ...page, items: page.items.map(projectClosure) };
}

type AssignmentRow = WorkEvent & Omit<ProjectAgentWorkAssignment, "activityId">;

function primaryProofSql(input: WorkDetailScope): SQL {
  return sql`(r.agent_conversation_id IS NULL
    AND r.activity_sort_at <= ${input.highWater}::timestamptz
    AND ${workRunRoleSql()} = 'primary'
    AND NOT EXISTS (SELECT 1 FROM specialist_run_links s WHERE s.run_id = r.id))`;
}

/** The task grant covers the selected agent only. Handoffs can also cite another executor. */
async function assignmentGrants(
  db: Db,
  input: WorkDetailScope,
): Promise<readonly string[]> {
  const other = await readAuthorizedActivityIds(
    db,
    input.userId,
    sql`
    SELECT r.id FROM runs r
    WHERE r.project_id = ${input.projectId} AND r.task_id = ${input.taskId}
      AND r.source_agent_id <> ${input.agentId}
      AND ${primaryProofSql(input)} AND ${workRunNeedsDisclosureSql()}
      AND ${workProjectAuthoritySql(input.identity)}
      AND EXISTS (SELECT 1 FROM task_activity a
        WHERE a.project_id = r.project_id AND a.task_id = r.task_id
          AND a.event_kind = 'execution_target_changed' AND a.agent_target_witness IS NULL)
  `,
  );

  return [...input.allowedRunIds, ...other];
}

/** Contradictory witnesses veto attribution, but only readable evidence can prove an identity. */
function assignmentSide(
  side: "previous" | "next",
  input: WorkDetailScope,
  allowedRunIds: readonly string[],
): SQL {
  const target = sql.raw(`a.payload->'${side}Target'`);
  const revision = sql.raw(`a.payload->>'${side}TargetRevision'`);
  const identity = sql.raw(`a.agent_target_witness#>>'{${side},agentId}'`);

  return sql`
    CASE WHEN ${revision} ~ '^[0-9]{1,10}$' THEN (${revision})::bigint::float8 END
      AS ${sql.identifier(`${side}TargetRevision`)},
    CASE WHEN a.agent_target_witness IS NOT NULL THEN ${identity}
    WHEN ${target}->>'kind' = 'agent' THEN (
      SELECT min(agent_id) FROM (
        SELECT l.agent_id, TRUE AS proven FROM agent_project_links l
        WHERE l.id = ${target}->>'attachmentId' AND l.project_id = a.project_id
          AND l.created_at <= a.created_at
        UNION ALL
        SELECT r.source_agent_id, ${primaryProofSql(input)} AND ${visibleWorkSourceSql(allowedRunIds)}
        FROM runs r WHERE r.project_id = a.project_id AND r.task_id = a.task_id
          AND r.execution_role = 'primary'
          AND r.execution_witness->>'attachmentId' = ${target}->>'attachmentId'
          AND r.execution_witness->>'targetRevision' = ${revision}
      ) evidence
      HAVING count(DISTINCT agent_id) = 1 AND bool_and(agent_id IS NOT NULL) AND bool_or(proven)
    ) END AS ${sql.identifier(`${side}AgentId`)}`;
}

export async function readWorkAssignmentPage(
  db: Db,
  input: WorkDetailScope,
): Promise<ProjectAgentWorkSection<ProjectAgentWorkAssignment>> {
  const allowedRunIds = await assignmentGrants(db, input);
  const page = await workEventPage<AssignmentRow>(
    db,
    input,
    "assignments",
    sql`
    SELECT a.id, a.created_at AS event_at, NULL::text AS "runId", ${actor},
      ${assignmentSide("previous", input, allowedRunIds)}, ${assignmentSide("next", input, allowedRunIds)}
    FROM task_activity a WHERE a.project_id = ${input.projectId} AND a.task_id = ${input.taskId}
      AND a.event_kind = 'execution_target_changed'
      AND (a.payload#>>'{previousTarget,kind}' = 'agent' OR a.payload#>>'{nextTarget,kind}' = 'agent')`,
  );

  return {
    ...page,
    items: page.items.map((row) => ({
      activityId: row.id,
      at: row.at,
      actor: row.actor,
      previousAgentId: row.previousAgentId,
      nextAgentId: row.nextAgentId,
      previousTargetRevision: row.previousTargetRevision,
      nextTargetRevision: row.nextTargetRevision,
    })),
  };
}
