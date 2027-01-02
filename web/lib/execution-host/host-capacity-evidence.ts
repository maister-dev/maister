import "server-only";

import { sql, type SQLWrapper } from "drizzle-orm";

import {
  executionAssignments,
  executionHostSlotReservations,
  taskLaunchHostReservations,
} from "@/lib/db/schema";

// A manager transition alone cannot prove that an accepted child has stopped.
export function retainedExecutionRisk(
  assignmentId: typeof executionAssignments.id,
) {
  return sql`(
    EXISTS (SELECT 1 FROM execution_commands c
      WHERE c.execution_assignment_id = ${assignmentId} AND c.attempts > 0
      AND c.kind IN ('workspace.prepare','workspace.materialize','workspace.integrity.capture','workspace.integrity.advance','workspace.run','session.create','session.prompt','runtime_object.reserve','runtime_object.upload')
      AND NOT (c.kind='workspace.run' AND (
        (c.state='succeeded' AND coalesce(c.result->>'quiescence' = 'proved' AND c.result ? 'eventId', false)
          AND (NOT (c.payload ? 'isolationIntent') OR EXISTS (
            SELECT 1 FROM execution_isolation_bindings b
            WHERE b.command_id = c.id AND b.state = 'retired'
          ))) OR
        (c.state='failed' AND coalesce(c.last_error ? 'eventId', false)
          AND (NOT (c.payload ? 'isolationIntent') OR EXISTS (
            SELECT 1 FROM execution_isolation_bindings b
            WHERE b.command_id = c.id AND b.state = 'retired'
          ))) OR
        (c.state='fenced' AND c.transport_state IN ('acknowledged','not_sent')
          AND (NOT (c.payload ? 'isolationIntent') OR EXISTS (
            SELECT 1 FROM execution_isolation_bindings b
            WHERE b.command_id = c.id AND b.state = 'retired'
          ))) OR
        (NOT (c.payload ? 'isolationIntent') AND EXISTS (SELECT 1 FROM execution_commands stop
          WHERE stop.kind='workspace.cancel' AND stop.state='succeeded'
            AND stop.run_id=c.run_id AND stop.execution_host_id=c.execution_host_id
            AND stop.execution_assignment_id=c.execution_assignment_id AND stop.assignment_epoch=c.assignment_epoch
            AND stop.target_session_id=c.target_session_id AND stop.payload->>'generation'=c.payload->>'generation'
            AND stop.result->>'targetCommandId'=c.id AND stop.result->>'quiescence'='proved'
            AND nullif(stop.result->>'eventId', '') IS NOT NULL))
      ))
      AND (c.state IN ('queued','delivering','accepted')
        OR (c.state = 'fenced' AND c.transport_state NOT IN ('acknowledged','not_sent'))
        OR c.transport_state IN ('unknown','reconciliation_required')
        OR c.kind='workspace.run'
      )
    ) OR EXISTS (
      SELECT 1 FROM run_session_incarnations i
      WHERE i.execution_assignment_id = ${assignmentId}
        AND i.state IN ('created','active','checkpointed','lost')
        AND NOT EXISTS (
          SELECT 1 FROM execution_events e WHERE e.execution_assignment_id=i.execution_assignment_id
            AND e.execution_host_id=i.execution_host_id AND e.host_session_id=i.host_session_id
            AND e.source='host'
            AND e.ingest_disposition IN ('accepted','stale_epoch')
            AND e.event_type IN ('session.exited','session.crashed')
        )
    )
  )`;
}

export function occupiesExecutionHostSlot() {
  return sql`(${executionAssignments.state} = 'active' OR ${retainedExecutionRisk(executionAssignments.id)})`;
}

/** Pending predecessor assignments have no debit until they enter admission. */
export function reservedHostOccupancy(
  hostId: string | SQLWrapper,
  filter?: Readonly<{
    assignment: SQLWrapper;
    provisional: SQLWrapper;
  }>,
) {
  return sql`(
    (SELECT count(*) FROM ${executionHostSlotReservations}
     JOIN ${executionAssignments} ON ${executionAssignments.id} = ${executionHostSlotReservations.assignmentId}
     WHERE ${executionAssignments.executionHostId} = ${hostId} AND ${occupiesExecutionHostSlot()}
       AND (${filter?.assignment ?? sql`true`}))
    + (SELECT count(*) FROM ${taskLaunchHostReservations}
       WHERE ${taskLaunchHostReservations.hostId} = ${hostId} AND ${taskLaunchHostReservations.state} = 'provisional'
         AND EXISTS (
           SELECT 1 FROM task_launch_intents active_intent
           WHERE active_intent.id = ${taskLaunchHostReservations.intentId}
             AND active_intent.state = 'preparing'
             AND active_intent.lease_expires_at > clock_timestamp()
         )
         AND (${filter?.provisional ?? sql`true`}))
  )`;
}
