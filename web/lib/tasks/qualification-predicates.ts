import { sql, type SQL } from "drizzle-orm";

import { tasks } from "@/lib/db/schema";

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
