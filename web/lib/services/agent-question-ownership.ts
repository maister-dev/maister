import "server-only";

import { sql, type SQL } from "drizzle-orm";

import { hitlRequests, runs } from "@/lib/db/schema";

/** A launch and an answer must preserve the same independent question owners. */
export function agentQuestionOwnerFilter(owner: Readonly<{
  executionRole?: string | null;
  agentId?: string | null;
  predecessorRunId?: string | null;
}>): SQL<boolean> {
  const predecessor = owner.predecessorRunId ?? null;
  const role = owner.executionRole;
  const scope = role === "primary"
    ? sql`(r.execution_role = 'primary' OR r.execution_role IS NULL OR r.id = ${predecessor})`
    : role === "auxiliary"
      ? sql`(r.execution_role IS DISTINCT FROM 'primary'
             AND (r.agent_id = ${owner.agentId ?? null} OR r.id = ${predecessor}))`
      : sql`r.execution_role IS NULL`;

  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${runs} r
    WHERE r.id = ${hitlRequests.runId}
      AND r.agent_kind IS DISTINCT FROM 'operational'
      AND ${scope}
  )`;
}
