import "server-only";

import type { SQL } from "drizzle-orm";

import { sql } from "drizzle-orm";

import { projectTokens } from "@/lib/db/schema";

/** An exact current project grant is required at admission and receipt application. */
export function projectWaitSignalGrant(
  projectId: string,
  token: string | SQL,
): SQL {
  return sql`${projectTokens.id} = ${token}
    AND ${projectTokens.project_id} = ${projectId}
    AND ${projectTokens.token_kind} = 'project'
    AND ${projectTokens.owner_user_id} IS NULL AND ${projectTokens.origin_kind} IS NULL
    AND ${projectTokens.bound_run_id} IS NULL AND ${projectTokens.agent_id} IS NULL
    AND ${projectTokens.knowledge_node_attempt_id} IS NULL AND ${projectTokens.company_id} IS NULL
    AND ${projectTokens.company_run_id} IS NULL AND ${projectTokens.installation_run_id} IS NULL
    AND ${projectTokens.librarian_turn_id} IS NULL AND ${projectTokens.space_discussion_turn_id} IS NULL
    AND ${projectTokens.name} <> '' AND ${projectTokens.name} !~ '^(agent|orchestrator)-run:'
    AND ${projectTokens.scopes} ? 'waits:signal'
    AND ${projectTokens.revoked_at} IS NULL
    AND (${projectTokens.expires_at} IS NULL OR ${projectTokens.expires_at} > clock_timestamp())`;
}
