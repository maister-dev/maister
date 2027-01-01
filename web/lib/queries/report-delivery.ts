import "server-only";

import { sql, type SQL } from "drizzle-orm";

import { runs } from "@/lib/db/schema";
import { acceptedCorrectionSql } from "@/lib/tasks/primary-execution";

export type ReportDeliveryState = "report" | "review" | "accepted";

/** Task history and the Run inspector read the same retained revision and decision.
 * An incomplete or superseded report has neither an open review nor an acceptance. */
export function reportDeliveryStateSql(): SQL<ReportDeliveryState | null> {
  return sql<ReportDeliveryState | null>`CASE
    WHEN ${runs.deliveryPolicySnapshot}->>'deliveryObligation' = 'non_code_report'
    THEN COALESCE((
      SELECT CASE
        WHEN rr.validity <> 'valid' OR rr.value->>'outcome' IS DISTINCT FROM 'complete' THEN 'report'
        WHEN t.status = 'Done' AND (
          SELECT a.payload FROM task_activity a
          WHERE a.task_id = t.id AND a.event_kind = 'task_completed'
          ORDER BY a.created_at DESC, a.id DESC LIMIT 1
        ) @> jsonb_build_object(
          'cause', 'non_code_acceptance', 'decision', 'accepted', 'runId', rr.run_id,
          'targetRevision', t.target_revision, 'resultRevision', rr.revision
        ) THEN 'accepted'
        WHEN t.status = 'InFlight' THEN 'review'
        ELSE 'report'
      END
      FROM run_results rr JOIN tasks t ON t.id = ${runs.taskId}
      WHERE rr.run_id = ${runs.id}
        AND ${runs.status} = 'Done' AND ${runs.executionRole} = 'primary'
        AND ${runs.executionWitness}->'targetRevision' = to_jsonb(t.target_revision)
        AND NOT ${acceptedCorrectionSql()}
        AND NOT EXISTS (
          SELECT 1 FROM runs newer WHERE newer.task_id = t.id AND newer.execution_role = 'primary'
            AND newer.primary_attempt_number > ${runs.primaryAttemptNumber}
        )
      ORDER BY rr.revision DESC LIMIT 1
    ), 'report')
  END`;
}
