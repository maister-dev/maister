import { sql, type SQL } from "drizzle-orm";

import { runs, tasks } from "@/lib/db/schema";

/** Operational agents and consensus drafts never reserve delivery of the task. */
export function taskDeliveryExecutionPredicate(): SQL {
  return sql`(
    ${runs.agentKind} IS DISTINCT FROM 'operational'
    AND (${runs.taskAdmissionSnapshot}->>'version'='3'
      AND ${runs.taskAdmissionSnapshot}->>'mode'='execution_child'
      AND ${runs.taskAdmissionSnapshot}->>'scope'='consensus_draft') IS DISTINCT FROM TRUE
  )`;
}

/** A retained catalog entry or agent link alone does not confer a project package pin. */
export function attachedAgentPackagePredicate(projectId: SQL, packageName: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM project_package_attachments pin
    JOIN package_installs installation ON installation.id = pin.package_install_id
    WHERE pin.project_id = ${projectId} AND pin.package_name = ${packageName}
      AND installation.package_status = 'Installed'
      AND installation.trust_status IN ('trusted', 'trusted_by_policy')
  )`;
}

/** Database freshness only; the admission owner separately verifies the local repository SHA. */
export function taskQualificationAdmittedPredicate(): SQL {
  return sql`(${tasks.qualificationMode} IN ('legacy','execution_child') OR EXISTS(
    SELECT 1 FROM task_qualifications qualification WHERE qualification.id=${tasks.currentQualificationId}
      AND qualification.task_id=${tasks.id} AND qualification.project_id=${tasks.projectId}
      AND qualification.publication_state='accepted' AND qualification.value->>'decision'='ready'
      AND qualification.input_revision=${tasks.qualificationInputRevision}
      AND qualification.revision=${tasks.currentQualificationRevision}))`;
}

/** Automated roots never inherit the legacy/manual qualification exception. */
export function automaticTaskQualificationAdmittedPredicate(): SQL {
  return sql`(${tasks.qualificationMode}='required' AND EXISTS(
    SELECT 1 FROM task_qualifications qualification WHERE qualification.id=${tasks.currentQualificationId}
      AND qualification.task_id=${tasks.id} AND qualification.project_id=${tasks.projectId}
      AND qualification.publication_state='accepted' AND qualification.value->>'decision'='ready'
      AND qualification.input_revision=${tasks.qualificationInputRevision}
      AND qualification.revision=${tasks.currentQualificationRevision}))`;
}

/** A human backlog decision applies only to the semantic input they reviewed. */
export function manualBacklogAdmissionPredicate(): SQL {
  return sql`EXISTS(SELECT 1 FROM task_activity admission
    WHERE admission.task_id=${tasks.id} AND admission.event_kind='backlog_admitted'
    AND admission.payload->>'inputRevision'=${tasks.qualificationInputRevision}::text)`;
}

export function incomingRequestPredicate(): SQL {
  return sql`(${tasks.qualificationMode}='required' AND NOT ${acceptedBacklogPredicate()})`;
}

export function acceptedBacklogPredicate(): SQL {
  return sql`(${tasks.qualificationMode}<>'execution_child' AND
    (${taskQualificationAdmittedPredicate()} OR ${manualBacklogAdmissionPredicate()}))`;
}

/** Explicit none/triage-only intent cannot be replaced by an agent enqueue proposal. */
export function taskTriageAutoEnqueuePredicate(): ReturnType<typeof sql> {
  return sql`(${tasks.launchIntent} IS NULL OR ${tasks.launchIntent}='triage_then_launch')`;
}

/**
 * F16: SQL prefilter for Flow C2 auto-launch eligibility. Structured v2
 * qualifications must explicitly authorize `targetKind = 'flow'`, the task's
 * current `flow_id`. A later triage verdict can arm the same Flow.
 * Historical v1 rows without
 * `schemaVersion` remain compatible when they do not name a conflicting route.
 */
export function automaticFlowTargetEligibilityPredicate(): SQL {
  return sql`(
    ${tasks.flowId} IS NOT NULL
    AND ${tasks.assignedAgentLinkId} IS NULL
    AND EXISTS (
      SELECT 1 FROM projects p WHERE p.id = ${tasks.projectId} AND p.archived_at IS NULL
    )
    AND EXISTS (
      SELECT 1
      FROM task_qualifications q
      WHERE q.id = ${tasks.currentQualificationId}
        AND q.task_id = ${tasks.id}
        AND q.project_id = ${tasks.projectId}
        AND q.publication_state = 'accepted'
        AND q.value->>'decision' = 'ready'
        AND q.input_revision = ${tasks.qualificationInputRevision}
        AND q.revision = ${tasks.currentQualificationRevision}
        AND (
          (
            q.routing->>'schemaVersion' = '2'
            AND q.routing->>'targetKind' = 'flow'
            AND q.routing->>'flowId' = ${tasks.flowId}
          )
          OR (
            q.routing->>'schemaVersion' IS NULL
            AND (
              q.routing->>'flowId' IS NULL
              OR q.routing->>'flowId' = ${tasks.flowId}
            )
          )
        )
    )
  )`;
}

/**
 * ADR-255 (P5/DAR-06): SQL prefilter for qualified automatic direct-agent
 * launch eligibility. Requires explicit project opt-in (`allowAgentAutoLaunch`,
 * never inferred from `edgeDrain`), an enabled attachment with
 * `task_participation = 'automatic'`, fresh `launch_armed_at`, and an accepted
 * current `ready` assessment targeting the current attachment revision with
 * `enqueue = true`. Live SHA, package trust, runner, host, isolation, and
 * blocker checks are re-verified by `armedAutomaticTaskLaunchBasis` before effect.
 */
export function automaticAgentTargetEligibilityPredicate(): SQL {
  return sql`(
    ${tasks.assignedAgentLinkId} IS NOT NULL
    AND ${tasks.flowId} IS NULL
    AND ${tasks.qualificationMode} = 'required'
    AND ${tasks.launchMode} = 'auto'
    AND ${tasks.triageStatus} = 'triaged'
    AND ${tasks.launchArmedAt} IS NOT NULL
    AND ${taskTriageAutoEnqueuePredicate()}
    AND EXISTS (
      SELECT 1
      FROM projects p
      WHERE p.id = ${tasks.projectId}
        AND p.archived_at IS NULL
        AND p.task_queue_settings->>'allowAgentAutoLaunch' = 'true'
    )
    AND EXISTS (
      SELECT 1
      FROM agent_project_links l
      JOIN agents a ON a.id = l.agent_id
      WHERE l.id = ${tasks.assignedAgentLinkId}
        AND l.project_id = ${tasks.projectId}
        AND l.enabled IS TRUE
        AND l.task_participation = 'automatic'
        AND a.enabled IS TRUE
        AND a.quarantined_at IS NULL
        AND ${attachedAgentPackagePredicate(sql`l.project_id`, sql`a.package_name`)}
        AND EXISTS (
          SELECT 1
          FROM task_qualifications q
          WHERE q.id = ${tasks.currentQualificationId}
            AND q.task_id = ${tasks.id}
            AND q.project_id = ${tasks.projectId}
            AND q.publication_state = 'accepted'
            AND q.value->>'decision' = 'ready'
            AND q.input_revision = ${tasks.qualificationInputRevision}
            AND q.revision = ${tasks.currentQualificationRevision}
            AND q.routing->>'targetKind' = 'agent'
            AND q.routing->>'attachmentId' = l.id
            AND q.routing->>'enqueue' = 'true'
            AND q.routing->>'expectedLinkRevision' = l.link_revision::text
        )
    )
  )`;
}

/** Keep already delivered work visible while held pre-delivery requests use Incoming. */
export function incomingWorkPredicate(): SQL {
  return sql`(${tasks.status}='Backlog' AND ${incomingRequestPredicate()} AND NOT EXISTS(
 SELECT 1 FROM runs delivery_run WHERE delivery_run.task_id=${tasks.id}
 AND (delivery_run.execution_role='primary' OR (delivery_run.execution_role IS NULL AND delivery_run.run_kind='flow'))
 AND delivery_run.status NOT IN ('Failed','Abandoned')))`;
}

export function boardTaskPredicate(): SQL {
  return sql`(${tasks.flowId} IS NOT NULL OR ${tasks.assignedAgentLinkId} IS NOT NULL OR NOT ${incomingWorkPredicate()})`;
}

/** A cancelled automatic primary spends the arm across issuers, even when a
 * helper or a preparation has advanced the shared attempt counter. A later
 * arm, qualification or target is independent of the old cancellation. */
export function cancelledAutomaticArmPredicate(predecessorId?: string): SQL<boolean> {
  return sql<boolean>`(EXISTS (
    SELECT 1 FROM task_launch_requests req WHERE req.task_id = ${tasks.id}
      ${predecessorId ? sql`AND req.id = ${predecessorId}` : sql.empty()}
      AND req.state IN ('cancelled', 'replaced')
      AND req.request_witness->>'qualificationId' = ${tasks.currentQualificationId}
      AND req.execution_witness->>'role' = 'primary'
      AND req.execution_witness->>'targetRevision' = ${tasks.targetRevision}::text
      AND (${tasks.launchArmedAt} IS NULL OR req.requested_at >= ${tasks.launchArmedAt})
  ) OR EXISTS (
    SELECT 1 FROM task_launch_intents i WHERE i.task_id = ${tasks.id}
      ${predecessorId ? sql`AND i.id = ${predecessorId}` : sql.empty()}
      AND i.state = 'cancelled'
      AND i.basis->>'kind' = 'automatic'
      AND i.basis->>'qualificationId' = ${tasks.currentQualificationId}
      AND i.execution_witness->>'role' = 'primary'
      AND i.execution_witness->>'targetRevision' = ${tasks.targetRevision}::text
      AND (i.principal_kind = 'project_token' OR (i.principal_kind = 'system' AND i.principal_id = 'scheduler'))
      AND (${tasks.launchArmedAt} IS NULL OR i.accepted_at >= ${tasks.launchArmedAt})
  ))`;
}

/** Match new identities exactly. Historical receipts have no arm suffix,
 * so their timestamps scope them to the arm that admitted them. */
export function unusedAutomaticRequestPredicate(): SQL<boolean> {
  const base = sql`concat('qualification:', ${tasks.currentQualificationId}, ':target:', ${tasks.targetRevision}, ':attempt:', ${tasks.attemptNumber})`;
  const current = sql`concat(${base}, ':arm:', floor(extract(epoch FROM ${tasks.launchArmedAt}) * 1000)::bigint)`;
  const legacy = sql`(
    ${base},
    concat('qualification:', ${tasks.currentQualificationId}, ':attempt:', ${tasks.attemptNumber})
  )`;

  return sql<boolean>`NOT ${cancelledAutomaticArmPredicate()} AND NOT EXISTS (
    SELECT 1 FROM task_launch_requests req WHERE req.task_id = ${tasks.id}
      AND req.principal_kind = 'system' AND req.principal_id = 'scheduler'
      AND req.operation = 'launch' AND (req.request_key = ${current}
        OR (req.request_key IN ${legacy} AND (${tasks.launchArmedAt} IS NULL OR req.requested_at >= ${tasks.launchArmedAt})))
  ) AND NOT EXISTS (
    SELECT 1 FROM task_launch_intents i WHERE i.task_id = ${tasks.id}
      AND i.principal_kind = 'system' AND i.principal_id = 'scheduler'
      AND i.operation = 'launch' AND (i.request_key = ${current}
        OR (i.request_key IN ${legacy} AND (${tasks.launchArmedAt} IS NULL OR i.accepted_at >= ${tasks.launchArmedAt})))
  )`;
}

/** Active receipts take precedence in classifyTaskLaunchStatus. */
export function automaticArmStateSql(): SQL<"stale" | "consumed" | "ready" | null> {
  return sql`CASE WHEN ${tasks.launchMode} = 'auto' THEN
    CASE WHEN NOT (${unusedAutomaticRequestPredicate()}) THEN 'consumed'
      WHEN ${tasks.assignedAgentLinkId} IS NOT NULL
        AND NOT ${automaticAgentTargetEligibilityPredicate()} THEN 'stale'
      ELSE 'ready' END END`;
}
