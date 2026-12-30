import "server-only";

import type { KnowledgePrincipalIdentity } from "@/lib/brain/knowledge-access";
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
  return sql`r.project_id = ${input.projectId}
    AND r.source_agent_id = ${input.agentId}
    AND r.agent_conversation_id IS NULL
    AND r.task_id IS NOT NULL AND r.run_kind IN ('agent','flow')
    AND NOT EXISTS (SELECT 1 FROM specialist_run_links s WHERE s.run_id = r.id)
    AND ${workRunRoleSql()} IS NOT NULL`;
}

/** Fast SQL rejection before applying the native disclosure check to eligible Runs. */
export function workProjectAuthoritySql(
  identity: KnowledgePrincipalIdentity,
): SQL {
  return sql`(r.knowledge_access IS NULL OR (
        r.knowledge_access->>'state' = 'complete'
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(CASE
            WHEN jsonb_typeof(r.knowledge_access->'restrictions') = 'array'
            THEN r.knowledge_access->'restrictions' ELSE '[]'::jsonb END) source
          WHERE CASE source->>'kind'
            WHEN 'project_context' THEN NOT (${projectContextReadPolicy(identity, sql`source->>'projectId'`)})
            WHEN 'project_visibility' THEN NOT (${projectVisibilityReadPolicy(identity, sql`source->>'projectId'`)})
            ELSE false
          END
        )
      ))`;
}

export function workRunNeedsDisclosureSql(): SQL {
  return sql`(r.parent_run_id IS NOT NULL OR ${runDisclosureGovernedSql({
    id: sql`r.id`,
    knowledgeAccess: sql`r.knowledge_access`,
    resultContract: sql`r.result_contract`,
  })})`;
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
export async function authorizedWorkRunIds(
  db: Db,
  userId: string,
  sourceIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (!sourceIds.length) return new Set();

  return db.transaction(async (tx) => {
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
          AND NOT EXISTS (SELECT 1 FROM specialist_run_links s WHERE s.run_id = p.id)
      )
      SELECT id, lineage FROM ancestry WHERE parent_run_id IS NULL
    `);
    const ids = [...new Set(rows.flatMap(({ lineage }) => lineage))].sort();
    const allowed = new Set(await readableSources(tx, userId, ids));

    return new Set(
      rows
        .filter(({ lineage }) => lineage.every((id) => allowed.has(id)))
        .map(({ id }) => id),
    );
  });
}
