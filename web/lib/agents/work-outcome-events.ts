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

import {
  authorizedWorkRunIds,
  projectAgentRunPredicate,
  workProjectAuthoritySql,
  workRunRoleSql,
} from "./work-history-sources";
import { workEventPage } from "./work-outcome-pages";
import {
  workCurrentClosureSql,
  workReportAcceptanceSql,
} from "./work-outcome-sources";

import { nonCodeResultAcceptanceSchema } from "@/lib/run-results/retained-result-digest";

const log = pino({
  name: "agent-work-events",
  level: process.env.LOG_LEVEL ?? "info",
});
const actor = sql`json_build_object('type', a.actor_type, 'id', a.actor_id) AS actor`;
const acceptance = nonCodeResultAcceptanceSchema.omit({ runId: true }).extend({
  actorUserId: z.string().min(1).max(256),
  acceptedAt: z.iso.datetime({ offset: true }),
  artifactVersion: z.string().min(1).max(256).nullable(),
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
      AND ${workRunRoleSql()} = 'primary'`,
  );

  return { ...page, items: page.items.map(projectClosure) };
}

type AssignmentRow = WorkEvent &
  Omit<ProjectAgentWorkAssignment, "activityId"> & {
    previousProof: { id: string; agentId: string }[] | null;
    nextProof: { id: string; agentId: string }[] | null;
  };

/** Legacy evidence must match this task, link incarnation and revision, on each side. */
function assignmentSide(side: "previous" | "next"): SQL {
  const target = sql.raw(`a.payload->'${side}Target'`);
  const revision = sql.raw(`a.payload->'${side}TargetRevision'`);
  const identity = sql.raw(`a.agent_target_witness#>>'{${side},agentId}'`);

  return sql`
    CASE WHEN (${revision})::text ~ '^[0-9]{1,10}$' THEN (${revision})::text::bigint::float8 END
      AS ${sql.identifier(`${side}TargetRevision`)},
    COALESCE(${identity}, (SELECT l.agent_id FROM agent_project_links l
      WHERE l.id = ${target}->>'attachmentId' AND l.project_id = a.project_id
        AND ${target}->>'kind' = 'agent')) AS ${sql.identifier(`${side}AgentId`)},
    CASE WHEN a.agent_target_witness IS NULL AND ${target}->>'kind' = 'agent' THEN (
      SELECT json_agg(evidence) FROM (
        SELECT DISTINCT ON (r.source_agent_id) r.id, r.source_agent_id AS "agentId"
        FROM runs r WHERE r.project_id = a.project_id AND r.task_id = a.task_id
          AND r.execution_witness->>'attachmentId' = ${target}->>'attachmentId'
          AND r.execution_witness->'targetRevision' = ${revision}
          AND r.source_agent_id IS NOT NULL AND ${workRunRoleSql()} = 'primary'
          AND NOT EXISTS (SELECT 1 FROM specialist_run_links s WHERE s.run_id = r.id)
        ORDER BY r.source_agent_id, r.id LIMIT 2
      ) evidence
    ) END AS ${sql.identifier(`${side}Proof`)}`;
}

function provenIdentity(
  link: string | null,
  proofs: AssignmentRow["previousProof"],
  allowed: ReadonlySet<string>,
): string | null {
  const identities = new Set(
    proofs?.filter(({ id }) => allowed.has(id)).map(({ agentId }) => agentId),
  );

  if (link) identities.add(link);

  return identities.size === 1 ? [...identities][0] : null;
}

export async function readWorkAssignmentPage(
  db: Db,
  input: WorkDetailScope,
): Promise<ProjectAgentWorkSection<ProjectAgentWorkAssignment>> {
  const page = await workEventPage<AssignmentRow>(
    db,
    input,
    "assignments",
    sql`
    SELECT a.id, a.created_at AS event_at, NULL::text AS "runId", ${actor},
      ${assignmentSide("previous")}, ${assignmentSide("next")}
    FROM task_activity a WHERE a.project_id = ${input.projectId} AND a.task_id = ${input.taskId}
      AND a.event_kind = 'execution_target_changed'
      AND (a.payload#>>'{previousTarget,kind}' = 'agent' OR a.payload#>>'{nextTarget,kind}' = 'agent')`,
  );
  const ids = page.items.flatMap(({ previousProof, nextProof }) =>
    [...(previousProof ?? []), ...(nextProof ?? [])].map(({ id }) => id),
  );
  const allowed = await authorizedWorkRunIds(db, input.userId, ids);

  return {
    ...page,
    items: page.items.map((row) => ({
      activityId: row.id,
      at: row.at,
      actor: row.actor,
      previousAgentId: provenIdentity(
        row.previousAgentId,
        row.previousProof,
        allowed,
      ),
      nextAgentId: provenIdentity(row.nextAgentId, row.nextProof, allowed),
      previousTargetRevision: row.previousTargetRevision,
      nextTargetRevision: row.nextTargetRevision,
    })),
  };
}
