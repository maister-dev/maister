import "server-only";

import type { KnowledgePrincipalIdentity } from "@/lib/brain/knowledge-access";
import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type { Db } from "@/lib/execution-host/db";

import { sql, type SQL } from "drizzle-orm";

import {
  projectContextReadPolicy,
  projectVisibilityReadPolicy,
} from "@/lib/brain/knowledge-context-policy";
import {
  authorizeRunsKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
  runDisclosureGovernedSql,
} from "@/lib/brain/knowledge-run-disclosure";
import { isMaisterError } from "@/lib/errors";
import { unavailableKnowledgeReference } from "@/lib/brain/knowledge-reference-error";
import { authorizeProjectAssignmentInputs } from "@/lib/specialist-assignments/access";
import { primaryExecutionRunSql } from "@/lib/tasks/primary-execution";

/** The agent on a Flow is its initiator, even when the Flow is a primary. */
export function workRunRoleSql(): SQL {
  return sql`CASE
    WHEN r.run_kind = 'flow' THEN 'flow_initiator'
    WHEN r.task_qualification_snapshot->>'role' = 'qualifier'
      AND r.task_qualification_snapshot->>'taskId' = r.task_id THEN 'qualifier'
    WHEN r.run_kind = 'agent' AND ${primaryExecutionRunSql("r")}
      AND r.primary_attempt_number IS NOT NULL
      AND r.execution_witness->>'role' = 'primary'
      AND r.execution_witness->>'targetKind' = 'agent'
      AND r.execution_witness->>'attachmentId' IS NOT NULL
      AND (r.agent_link_id IS NULL OR r.execution_witness->>'attachmentId' = r.agent_link_id)
      THEN 'primary'
    WHEN r.run_kind = 'agent' AND r.execution_role IS DISTINCT FROM 'primary'
      THEN 'helper'
  END`;
}

export function workRunOutcomeSql(): SQL {
  return sql`CASE r.status
    WHEN 'Failed' THEN 'failed'
    WHEN 'Abandoned' THEN 'interrupted'
    WHEN 'Crashed' THEN 'interrupted'
    WHEN 'Done' THEN 'completed'
    WHEN 'Review' THEN 'review'
    ELSE 'active'
  END`;
}

/** Specialist sources require their own revision-bound authorization path. */
export function projectAgentRunPredicate(input: {
  projectId: string;
  agentId: string;
}): SQL {
  return sql`r.source_agent_id = ${input.agentId} AND ${ordinaryWorkRunSql(input.projectId)}`;
}

function ordinaryWorkRunSql(projectId: string): SQL {
  return sql`r.project_id = ${projectId}
    AND r.source_agent_id IS NOT NULL
    AND r.agent_conversation_id IS NULL
    AND r.task_id IS NOT NULL AND r.run_kind IN ('agent','flow')
    AND NOT EXISTS (SELECT 1 FROM specialist_run_links s WHERE s.run_id = r.id)
    AND ${workRunRoleSql()} IS NOT NULL`;
}

/**
 * A Run may prove work on two tasks, or several timed node executions.
 * Preserve each event for filtering. Collapse repeats only in the Run pager.
 */
export function projectAgentParticipationSql(input: {
  projectId: string;
  agentId?: string;
}): SQL {
  return sql`JOIN LATERAL (
    SELECT r.task_id, r.source_agent_id AS agent_id, ${workRunRoleSql()} AS role,
      r.activity_sort_at AS at, NULL::jsonb AS specialist
    WHERE ${ordinaryWorkRunSql(input.projectId)}
    UNION ALL
    SELECT subject.task_id, r.source_agent_id, subject.role, r.activity_sort_at,
      jsonb_build_object('assignmentId', a.id, 'inputRevision', link.input_revision,
        'role', link.role, 'sourceTaskId', source.id, 'carrierTaskId', carrier.id,
        'sourceTaskNumber', source.number, 'carrierTaskNumber', carrier.number)
    FROM specialist_run_links link
    JOIN specialist_assignments a ON a.id = link.assignment_id AND a.project_id = r.project_id
    JOIN specialist_input_revisions i ON i.assignment_id = link.assignment_id AND i.revision = link.input_revision
    LEFT JOIN task_comments origin ON a.origin->>'kind' = 'task_comment'
      AND a.origin->>'projectId' = a.project_id AND origin.project_id = a.project_id
      AND origin.task_id = a.origin->>'taskId' AND origin.id = a.origin->>'commentId'
    LEFT JOIN tasks source ON source.id = origin.task_id AND source.project_id = a.project_id
    LEFT JOIN tasks carrier ON carrier.id = a.project_task_id AND carrier.project_id = a.project_id
    CROSS JOIN LATERAL (VALUES (source.id,'specialist'), (carrier.id,'carrier')) subject(task_id,role)
    WHERE link.run_id = r.id AND r.project_id = ${input.projectId}
      AND r.agent_conversation_id IS NULL AND r.run_kind IN ('agent','flow')
      AND r.source_agent_id IS NOT NULL
      AND (link.role = 'child' OR i.standing_definition->>'agentId' = r.source_agent_id)
      AND (a.origin->>'kind' <> 'task_comment' OR source.id IS NOT NULL)
      AND (a.project_task_id IS NULL OR carrier.id IS NOT NULL)
      AND (r.task_id IS NULL OR r.task_id = a.project_task_id OR r.task_id = origin.task_id)
      AND subject.task_id IS NOT NULL
      AND (subject.role <> 'carrier' OR subject.task_id IS DISTINCT FROM origin.task_id)
    UNION ALL
    SELECT r.task_id, n.knowledge_actor->>'agentId', 'node_participant', n.started_at, NULL
    FROM node_attempts n
    WHERE r.project_id = ${input.projectId} AND r.run_kind = 'flow' AND r.task_id IS NOT NULL
      AND r.agent_conversation_id IS NULL AND n.run_id = r.id
      AND n.knowledge_actor->>'schemaVersion' = '1' AND n.knowledge_actor->>'agentId' IS NOT NULL
      AND n.started_at IS NOT NULL AND n.status <> 'Pending'
      AND NOT EXISTS (SELECT 1 FROM specialist_run_links s WHERE s.run_id = r.id)
  ) participation ON ${input.agentId === undefined ? sql`true` : sql`participation.agent_id = ${input.agentId}`}`;
}

/** Fast SQL rejection before applying the native disclosure check to eligible Runs. */
export function workProjectAuthoritySql(
  identity: KnowledgePrincipalIdentity,
): SQL {
  return workProjectAuthoritySqlFor(identity, "r");
}

export function workProjectAuthoritySqlFor(
  identity: KnowledgePrincipalIdentity,
  alias: string,
): SQL {
  const table = sql.identifier(alias);

  return sql`(${table}.knowledge_access IS NULL OR (
        ${table}.knowledge_access->>'state' = 'complete'
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(CASE
            WHEN jsonb_typeof(${table}.knowledge_access->'restrictions') = 'array'
            THEN ${table}.knowledge_access->'restrictions' ELSE '[]'::jsonb END) source
          WHERE CASE source->>'kind'
            WHEN 'project_context' THEN NOT (${projectContextReadPolicy(identity, sql`source->>'projectId'`)})
            WHEN 'project_visibility' THEN NOT (${projectVisibilityReadPolicy(identity, sql`source->>'projectId'`)})
            ELSE false
          END
        )
      ))`;
}

export function workRunNeedsDisclosureSqlFor(alias: string): SQL {
  const table = sql.identifier(alias);

  return sql`(${table}.parent_run_id IS NOT NULL OR EXISTS (SELECT 1 FROM specialist_run_links s WHERE s.run_id = ${table}.id)
    OR ${runDisclosureGovernedSql({
      id: sql`${table}.id`,
      knowledgeAccess: sql`${table}.knowledge_access`,
      resultContract: sql`${table}.result_contract`,
    })})`;
}

export function workRunNeedsDisclosureSql(): SQL {
  return workRunNeedsDisclosureSqlFor("r");
}

/**
 * The native gate checks the union, including predecessor knowledge. Split a
 * denied batch only to isolate affected Runs, never to skip a dependency.
 */
async function readableSources(
  tx: Db,
  userId: string,
  ids: readonly string[],
): Promise<string[]> {
  if (!ids.length) return [];
  if (ids.length <= 256) {
    try {
      await authorizeRunsKnowledgeDisclosure(tx, { kind: "user", userId }, ids);
      await authorizeProjectAssignmentInputs(tx, userId, ids);

      return [...ids];
    } catch (error) {
      if (
        !isRunKnowledgeUnavailable(error) &&
        !(isMaisterError(error) && error.code === "UNAUTHORIZED")
      )
        throw error;
      if (ids.length === 1) return [];
    }
  }
  const middle = Math.floor(ids.length / 2);

  return [
    ...(await readableSources(tx, userId, ids.slice(0, middle))),
    ...(await readableSources(tx, userId, ids.slice(middle))),
  ];
}

/** Check delegated parents as well. Missing, foreign or cyclic ancestry fails closed. */
async function workLineages(tx: Db, sourceIds: readonly string[]) {
  const { rows } = await tx.execute<{ id: string; lineage: string[] }>(sql`
      WITH RECURSIVE ancestry AS (
        SELECT id, project_id, parent_run_id, ARRAY[id] AS lineage
        FROM runs WHERE id IN ${[...sourceIds]} AND project_id IS NOT NULL
          AND agent_conversation_id IS NULL
        UNION ALL
        SELECT a.id, a.project_id, p.parent_run_id, a.lineage || p.id
        FROM ancestry a JOIN runs p
          ON p.id = a.parent_run_id AND p.project_id = a.project_id
        WHERE p.run_kind IN ('flow','agent') AND NOT p.id = ANY(a.lineage)
          AND p.agent_conversation_id IS NULL
          AND cardinality(a.lineage) < 64
      )
      SELECT id, lineage FROM ancestry WHERE parent_run_id IS NULL
    `);
  return rows;
}

/** A private turn must retain every parent and assignment grant for execution and replay. */
export async function authorizeWorkRunSources(
  tx: Db,
  userId: string,
  runId: string,
): Promise<KnowledgeAccessRestriction[]> {
  const [root] = await workLineages(tx, [runId]);
  if (!root) throw unavailableKnowledgeReference();
  return [
    ...(await authorizeRunsKnowledgeDisclosure(
      tx,
      { kind: "user", userId },
      root.lineage,
    )),
    ...(await authorizeProjectAssignmentInputs(tx, userId, root.lineage)),
  ];
}

export async function authorizedWorkRunIds(
  db: Db,
  userId: string,
  sourceIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (!sourceIds.length) return new Set();

  return db.transaction(async (tx) => {
    const rows = await workLineages(tx, sourceIds);
    const ids = [...new Set(rows.flatMap(({ lineage }) => lineage))].sort();
    const allowed = new Set(await readableSources(tx, userId, ids));

    return new Set(
      rows
        .filter(({ lineage }) => lineage.every((id) => allowed.has(id)))
        .map(({ id }) => id),
    );
  });
}
