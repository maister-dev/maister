import "server-only";

import type { ExecutionHost } from "@/lib/db/schema";

import { sql, type SQL } from "drizzle-orm";

import {
  executionAssignments,
  runs,
  workspaceInputCaptures,
  workspaces,
} from "@/lib/db/schema";
import { configuredExecutionEndpointForHost } from "@/lib/execution-host/selected-endpoint";

export function usesHostWorkspacePreparation(host: ExecutionHost): boolean {
  if (host.kind === "outbound") return true;
  const protocol = host.capabilities.workspaceProtocol;

  return (
    configuredExecutionEndpointForHost(host.hostKey) !== null &&
    Array.isArray(protocol) &&
    protocol.length === 1 &&
    protocol[0] === 1
  );
}

/** General workspace hosts also support the existing empty-directory protocol. */
export function usesConversationWorkspace(host: ExecutionHost): boolean {
  return (
    host.kind === "local_direct" &&
    (usesHostWorkspacePreparation(host) ||
      (host.capabilities.conversationWorkspace === 1 &&
        configuredExecutionEndpointForHost(host.hostKey) !== null))
  );
}

export function workspaceSetupPendingSql(
  assignmentId: SQL,
  revisionId: SQL,
): SQL {
  return sql`workspace_flow_setup_pending(${assignmentId}, ${revisionId})`;
}

export function nextWorkspaceRequirementProbeSql(
  assignmentId: SQL,
  count: SQL,
): SQL {
  return sql`next_workspace_requirement_probe(${assignmentId}, ${count})`;
}

export function workspacePreparationReadySql(runId: SQL): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${runs} preparing_run
    JOIN ${executionAssignments} owner ON owner.id=preparing_run.execution_assignment_id
    WHERE preparing_run.id=${runId} AND owner.state='active' AND owner.addressed_stop_requested_at IS NOT NULL
  ) AND NOT EXISTS (
    SELECT 1 FROM ${workspaces} preparation
    JOIN ${runs} preparing_run ON preparing_run.id = preparation.run_id
    LEFT JOIN ${workspaceInputCaptures} capture ON capture.workspace_id = preparation.id
    WHERE preparation.run_id = ${runId}
      AND preparation.ownership_kind = 'host_owned'
      AND preparation.removed_at IS NULL
      AND (preparation.workspace_materialization_generation IS NULL OR
        workspace_dependency_setup_pending(preparation.id) OR
        ${workspaceSetupPendingSql(sql`preparation.preparation_assignment_id`, sql`capture.flow_setup_revision_id`)} OR
        ${nextWorkspaceRequirementProbeSql(sql`preparation.preparation_assignment_id`, sql`capture.requirement_probe_count`)} IS NOT NULL OR
        (
          (preparing_run.agent_kind = 'operational' OR (preparing_run.run_kind = 'flow' AND preparing_run.company_id IS NOT NULL))
          AND (
            preparing_run.operational_integrity_baseline->'version' = '3'::jsonb
            AND jsonb_typeof(preparing_run.operational_integrity_baseline->'generation') = 'number'
            AND (preparing_run.operational_integrity_baseline->>'generation')::bigint >= 1
          ) IS NOT TRUE
        ))
  )`;
}
