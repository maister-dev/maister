import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { Run } from "@/lib/db/schema";
import type { LoadedAgentContext } from "./launch-types";
import type { ProjectAgentProfileSnapshot } from "./project-instance-profile";
import type {
  AgentRetryStrategy,
  HostPreparationSource,
} from "@/lib/agents/retry-types";

import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";

import { retryDigest } from "./retry-digest";
import { preparationSource } from "./retry-snapshot";
import { assertAgentResumeAuthority } from "./project-instance-profile";

import { MaisterError } from "@/lib/errors";
import { projectRolesForActions } from "@/lib/authz";
import { loadTaskQualificationInput } from "@/lib/tasks/qualification";
import {
  hasRejectedAgentCreateEvidence,
  hasUnprovenAgentCreateFailure,
} from "@/lib/agents/execution-quiescence";
import { usesStructuredKnowledgeContext } from "@/lib/run-results/contract";

export { retryDigest };

export function retryRefusal(reason: string): MaisterError {
  return new MaisterError("CONFLICT", `Agent retry refused: ${reason}`, {
    details: { reason },
  });
}

export async function retryGrantsCurrent(
  db: Db,
  link: LoadedAgentContext["link"],
  profile: ProjectAgentProfileSnapshot | null | undefined,
): Promise<boolean> {
  if (!profile)
    return link.selectedSkillPins == null &&
      link.toolAuthorityOverride == null && link.nativeSubagentPolicy !== "forbidden";
  try {
    await assertAgentResumeAuthority(db, link, profile);

    return true;
  } catch (error) {
    if (error instanceof MaisterError && ["CONFIG", "PRECONDITION"].includes(error.code))
      return false;
    throw error;
  }
}

export async function assertRetryAuthority(
  db: Db,
  projectId: string,
  userId: string,
): Promise<void> {
  const roles = projectRolesForActions(["launchRun"]);
  const allowed =
    await db.execute(sql`SELECT u.id FROM users u JOIN projects p ON p.id=${projectId}
    WHERE u.id=${userId} AND u.account_status='active' AND NOT u.must_change_password AND p.archived_at IS NULL
      AND (u.role='admin' OR EXISTS(SELECT 1 FROM project_members membership
        WHERE membership.project_id=p.id AND membership.user_id=u.id AND membership.role IN ${roles})) FOR SHARE OF u,p`);

  if (!allowed.rows.length)
    throw new MaisterError(
      "UNAUTHORIZED",
      "Current project launch permission is required",
      { details: { reason: "retry_authority_revoked" } },
    );
}

export async function assertQualificationRetryAuthority(
  db: Db,
  projectId: string,
  userId: string,
): Promise<void> {
  const roles = projectRolesForActions(["editTask", "launchRun"]);
  const allowed =
    await db.execute(sql`SELECT u.id FROM users u JOIN projects p ON p.id=${projectId}
    WHERE u.id=${userId} AND u.account_status='active' AND NOT u.must_change_password AND p.archived_at IS NULL
    AND (u.role='admin' OR EXISTS(SELECT 1 FROM project_members membership
      WHERE membership.project_id=p.id AND membership.user_id=u.id AND membership.role IN ${roles})) FOR SHARE OF u,p`);

  if (!allowed.rows.length)
    throw new MaisterError(
      "UNAUTHORIZED",
      "Current task editing and launch permissions are required",
      {
        details: { reason: "retry_authority_revoked" },
      },
    );
}

/** A native appointment can commit before the Run captures its knowledge or result contract. */
async function hasSpecialistRetrySource(
  db: Db,
  runId: string,
): Promise<boolean> {
  const { rows } = await db.execute(sql`
    SELECT 1 FROM specialist_run_links WHERE run_id=${runId}
      AND (work_witness IS NOT NULL OR (work_id IS NULL AND role IN ('specialist','coordinator','continuation')))
  `);

  return rows.length > 0;
}

/** Fresh assessment does not replay the failed operation or assert its absence of business effects. */
export async function freshQualificationSafetyReason(
  db: Db,
  source: Run,
): Promise<string | null> {
  if (source.agentConversationId) return "retry_source_unavailable";
  if (
    usesStructuredKnowledgeContext(source) ||
    source.runKind !== "agent" ||
    source.persistent ||
    source.parentRunId ||
    source.workspaceMode === "shared" ||
    !source.taskId
  )
    return "retry_source_unsupported";
  if (await hasSpecialistRetrySource(db, source.id))
    return "retry_source_unsupported";
  if (source.status !== "Failed" && source.status !== "Crashed")
    return "retry_source_not_failed";
  if (!source.endedAt) return "reconciliation_required";
  const unresolved = await db.execute(sql`SELECT 1 WHERE
    EXISTS(SELECT 1 FROM execution_assignments assignment WHERE assignment.run_id=${source.id} AND assignment.state='active')
    OR EXISTS(SELECT 1 FROM run_session_incarnations incarnation WHERE incarnation.run_id=${source.id} AND incarnation.state IN ('created','active'))
    OR EXISTS(SELECT 1 FROM execution_commands command WHERE command.run_id=${source.id}
      AND (command.state IN ('queued','delivering','accepted')
        OR command.transport_state IN ('dispatching','unknown','reconciliation_required')
        OR command.kind='session.prompt' AND command.application_state IN ('pending','applying','poisoned')))`);

  return unresolved.rows.length ||
    (await hasUnprovenAgentCreateFailure(db, source.id))
    ? "reconciliation_required"
    : null;
}

export async function qualificationTaskRetryReason(
  db: Db,
  input: {
    projectId: string;
    taskId: string;
    qualificationSha: string;
    excludeIntentId?: string;
  },
): Promise<string | null> {
  const current = await loadTaskQualificationInput(
    db,
    input.projectId,
    input.taskId,
  );
  const assessment =
    await db.execute(sql`SELECT 1 FROM tasks task JOIN task_qualifications qualification ON qualification.id=task.current_qualification_id
    WHERE task.id=${input.taskId} AND task.project_id=${input.projectId}
      AND qualification.publication_state='accepted'
      AND qualification.input_revision=${current.inputRevision} AND qualification.input_digest=${current.inputDigest}
      AND qualification.revision=task.current_qualification_revision AND qualification.evidence_target=${current.target}
      AND qualification.evidence_sha=${input.qualificationSha}`);

  if (assessment.rows.length) return "retry_qualification_current";

  return concurrentQualificationReason(db, input);
}

/** Caller holds the task row lock when this predicate protects an insert. */
export async function concurrentQualificationReason(
  db: Db,
  input: { projectId: string; taskId: string; excludeIntentId?: string },
): Promise<string | null> {
  const active = await db.execute(sql`SELECT 1 WHERE
    EXISTS(SELECT 1 FROM runs run WHERE run.project_id=${input.projectId} AND run.task_id=${input.taskId}
      AND run.status IN ('Pending','Running','NeedsInput','NeedsInputIdle','HumanWorking','WaitingOnChildren','Review'))
    OR EXISTS(SELECT 1 FROM agent_retry_intents intent WHERE intent.project_id=${input.projectId}
      AND intent.recipe->>'taskId'=${input.taskId} AND intent.state='accepted'
      AND intent.recipe->>'strategy'='fresh_qualification'
      AND (${input.excludeIntentId ?? null}::text IS NULL OR intent.id<>${input.excludeIntentId ?? null}))`);

  return active.rows.length ? "retry_task_busy" : null;
}

/** A delivery retry gets a fresh allocation. Only the sealed predecessor
 * establishes the repository identity on which the preview was based. */
export async function deliveryRetryEvidence(
  db: Db,
  source: Pick<Run, "id" | "agentKind" | "agentWorkspace" | "projectId">,
): Promise<{
  preparation?: HostPreparationSource;
  reason?: "retry_context_changed";
}> {
  if (
    (source.agentKind !== "code_delivery" &&
      source.agentKind !== "operational") ||
    (source.agentWorkspace !== "worktree" &&
      source.agentWorkspace !== "repo_read")
  )
    return {};
  const query =
    source.agentWorkspace === "worktree"
      ? sql`project_worktree_retry_source(${source.id})`
      : sql`project_readonly_retry_source(${source.id})`;
  const result = await db.execute<{ preparation: unknown }>(sql`
    SELECT ${query}->'preparation' AS preparation
    FROM projects p WHERE p.id = ${source.projectId} AND
      (p.source_kind = 'remote' OR EXISTS (
        SELECT FROM workspaces w WHERE w.run_id = ${source.id} AND w.ownership_kind = 'host_owned'
      ))`);
  if (!result.rows.length) return {};
  const checked = preparationSource.safeParse(result.rows[0].preparation);
  if (!checked.success || checked.data.projectId !== source.projectId)
    return { reason: "retry_context_changed" };
  return { preparation: checked.data };
}

export async function retryStrategySafetyReason(
  db: Db,
  source: Run,
  strategy: AgentRetryStrategy,
): Promise<string | null> {
  return strategy === "fresh_qualification"
    ? freshQualificationSafetyReason(db, source)
    : retrySafetyReason(db, source);
}

/** Positive machine evidence is required; absence of a result or prompt alone never proves pre-work failure. */
export async function retrySafetyReason(
  db: Db,
  source: Run,
): Promise<string | null> {
  if (source.agentConversationId) return "retry_source_unavailable";
  if (
    usesStructuredKnowledgeContext(source) ||
    source.runKind !== "agent" ||
    source.persistent ||
    source.parentRunId ||
    source.workspaceMode === "shared"
  )
    return "retry_source_unsupported";
  if (await hasSpecialistRetrySource(db, source.id))
    return "retry_source_unsupported";

  return preDispatchRetrySafetyReason(db, source);
}

/** A rejected create or durable before-dispatch failure can prove the absence of an agent turn. */
export async function retryQuiescenceReason(
  db: Db,
  source: Run,
): Promise<string | null> {
  if (source.agentConversationId) return "retry_source_unavailable";
  if (source.status !== "Failed" && source.status !== "Crashed")
    return "retry_source_not_failed";
  const unsafe = await db.execute(sql`SELECT 1 WHERE
    EXISTS(SELECT 1 FROM run_sessions session WHERE session.run_id=${source.id} AND session.acp_session_id IS NOT NULL)
    OR EXISTS(SELECT 1 FROM run_session_incarnations incarnation WHERE incarnation.run_id=${source.id} AND incarnation.state IN ('created','active'))
    OR EXISTS(SELECT 1 FROM execution_assignments assignment WHERE assignment.run_id=${source.id} AND assignment.state='active')
    OR EXISTS(SELECT 1 FROM execution_commands command WHERE command.run_id=${source.id}
      AND (command.kind IN ('session.prompt','session.steer') OR command.kind='session.create'
        AND NOT (command.state='failed' AND command.receipt_evidence->>'phase'='rejected'
          AND command.receipt_evidence->>'inflight'='false')
        OR (command.kind IN ('workspace.prepare','workspace.materialize','workspace.integrity.capture','workspace.integrity.advance','workspace.integrity.verify')
          AND command.state NOT IN ('succeeded','failed','fenced','cancelled'))))`);

  if (unsafe.rows.length) return "reconciliation_required";

  return null;
}

export async function preDispatchRetrySafetyReason(
  db: Db,
  source: Run,
): Promise<string | null> {
  const unsafe = await retryQuiescenceReason(db, source);

  if (unsafe) return unsafe;
  const creates = await db.execute(
    sql`SELECT 1 FROM execution_commands WHERE run_id=${source.id} AND kind='session.create' LIMIT 1`,
  );

  if (
    creates.rows.length &&
    !(await hasRejectedAgentCreateEvidence(db, source))
  )
    return "reconciliation_required";
  const proof = await db.execute(sql`SELECT 1 WHERE EXISTS(
    SELECT 1 FROM domain_events fact WHERE fact.run_id=${source.id} AND fact.kind IN ('run.failed','run.crashed')
      AND fact.payload->'cause'->>'source'='agent' AND
      (fact.payload->>'failurePhase'='before_dispatch'
       OR fact.payload->'cause'->>'reason' IN ('agent_workspace_prepare_failed','agent_dispatch_failed','runner_snapshot_missing','effective_definition_unresolved')
       OR fact.payload->>'reason' IN
        ('agent_workspace_prepare_failed','agent_dispatch_failed','runner_snapshot_missing','effective_definition_unresolved')))
    OR EXISTS(SELECT 1 FROM execution_commands command WHERE command.run_id=${source.id}
      AND command.kind='session.create' AND command.state='failed'
      AND command.receipt_evidence->>'phase'='rejected' AND command.receipt_evidence->>'inflight'='false')`);

  return proof.rows.length ? null : "reconciliation_required";
}
