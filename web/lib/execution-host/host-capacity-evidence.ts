import "server-only";

import { sql, type SQLWrapper } from "drizzle-orm";

import { executionAssignments, executionHostSlotReservations, taskLaunchHostReservations } from "@/lib/db/schema";

// A manager transition alone cannot prove that an accepted child has stopped.
export function retainedExecutionRisk(assignmentId: typeof executionAssignments.id) {
  return sql`(
    EXISTS (SELECT 1 FROM execution_commands c
      WHERE c.execution_assignment_id = ${assignmentId} AND c.attempts > 0
      AND c.kind IN ('workspace.prepare','workspace.materialize','workspace.run','session.create','session.prompt')
      AND NOT (c.kind='workspace.run' AND (
        (c.state='succeeded' AND coalesce(c.result->>'quiescence' = 'proved' AND c.result ? 'eventId', false)) OR
        (c.state='failed' AND coalesce(c.last_error ? 'eventId', false)) OR
        EXISTS (SELECT 1 FROM execution_commands stop
          WHERE stop.kind='workspace.cancel' AND stop.state='succeeded'
            AND stop.run_id=c.run_id AND stop.execution_host_id=c.execution_host_id
            AND stop.execution_assignment_id=c.execution_assignment_id AND stop.assignment_epoch=c.assignment_epoch
            AND stop.target_session_id=c.target_session_id AND stop.payload->>'generation'=c.payload->>'generation'
            AND stop.result->>'targetCommandId'=c.id AND stop.result->>'quiescence'='proved'
            AND nullif(stop.result->>'eventId', '') IS NOT NULL)
      ))
      AND (c.state IN ('queued','delivering','accepted','fenced')
        OR c.transport_state IN ('unknown','reconciliation_required')
        OR c.kind='workspace.run'
      )
    ) OR EXISTS (
      -- The host's exit for this exact session is the proof, whatever the
      -- projected state: an exit that lands after the release is stale_epoch
      -- and never moves an open row.
      SELECT 1 FROM run_session_incarnations i
      WHERE i.execution_assignment_id = ${assignmentId}
        AND i.state IN ('created','active','checkpointed','lost') AND NOT EXISTS (
          SELECT 1 FROM execution_events e WHERE e.run_id=i.run_id
            AND e.execution_assignment_id=i.execution_assignment_id
            AND e.execution_host_id=i.execution_host_id AND e.host_session_id=i.host_session_id
            AND e.source='host' AND e.event_type IN ('session.exited','session.crashed')
        )
    )
  )`;
}

export function occupiesExecutionHostSlot() {
  return sql`(${executionAssignments.state} = 'active' OR ${retainedExecutionRisk(executionAssignments.id)})`;
}

/** Pending predecessor assignments have no debit until they enter admission. */
export function reservedHostOccupancy(hostId: string | SQLWrapper, filter?: Readonly<{
  assignment: SQLWrapper;
  provisional: SQLWrapper;
}>) {
  return sql`(
    (SELECT count(*) FROM ${executionHostSlotReservations}
     JOIN ${executionAssignments} ON ${executionAssignments.id} = ${executionHostSlotReservations.assignmentId}
     WHERE ${executionAssignments.executionHostId} = ${hostId} AND ${occupiesExecutionHostSlot()}
       AND (${filter?.assignment ?? sql`true`}))
    + (SELECT count(*) FROM ${taskLaunchHostReservations}
       WHERE ${taskLaunchHostReservations.hostId} = ${hostId} AND ${taskLaunchHostReservations.state} = 'provisional'
         AND (${filter?.provisional ?? sql`true`}))
  )`;
}
