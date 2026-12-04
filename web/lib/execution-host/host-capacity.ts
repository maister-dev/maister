import "server-only";

import type { Db } from "./db";
import type { ExecutionHost } from "@/lib/db/schema";

import { and, eq, sql, type SQLWrapper } from "drizzle-orm";
import pino from "pino";

import {
  executionAssignments, executionHostEnrollments, executionHostObservations, executionHostPressure,
  executionHostSlotReservations, executionHosts, taskLaunchHostReservations,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

import { HOST_PRESSURED_REASON } from "./host-pressure";
import { configuredAdditionalExecutionEndpoints, configuredExecutionEndpointForHost, configuredSelectedExecutionEndpoint } from "./selected-endpoint";
import { readActiveDeliveryLease } from "./enrollment/session-lease";

const log = pino({ name: "execution-host-capacity" });

export type HostCapacityWaitReason =
  | "launch_execution_host_capacity"
  | "launch_execution_host_draining"
  | "launch_execution_host_unavailable"
  | typeof HOST_PRESSURED_REASON;

export function usesHostCapacityReservations(): boolean {
  const primary = configuredSelectedExecutionEndpoint();
  return !!primary && (primary.maxConcurrentRuns !== undefined ||
    primary.draining === true || configuredAdditionalExecutionEndpoints().length !== 0);
}

// A manager transition alone cannot prove that an accepted child has stopped.
function retainedExecutionRisk(assignmentId: typeof executionAssignments.id) {
  return sql`(
    EXISTS (SELECT 1 FROM execution_commands c
      WHERE c.execution_assignment_id = ${assignmentId} AND c.attempts > 0
      AND c.kind IN ('workspace.prepare','workspace.materialize','workspace.run','session.create','session.prompt')
      AND NOT (c.kind='workspace.run' AND (
        (c.state='succeeded' AND coalesce(c.result->>'quiescence' = 'proved' AND c.result ? 'eventId', false)) OR
        (c.state='failed' AND coalesce(c.last_error ? 'eventId', false))
      ))
      AND (c.state IN ('queued','delivering','accepted','fenced')
        OR c.transport_state IN ('unknown','reconciliation_required')
        OR c.kind='workspace.run'
      )
    ) OR EXISTS (
      SELECT 1 FROM run_session_incarnations i
      WHERE i.execution_assignment_id = ${assignmentId}
        AND (i.state IN ('created','active') OR (i.state IN ('checkpointed','lost') AND NOT EXISTS (
          SELECT 1 FROM execution_events e WHERE e.execution_assignment_id=i.execution_assignment_id
            AND e.execution_host_id=i.execution_host_id AND e.host_session_id=i.host_session_id
            AND e.source='host' AND e.event_type IN ('session.exited','session.crashed')
        )))
    )
  )`;
}

export function occupiesExecutionHostSlot() {
  return sql`(${executionAssignments.state} = 'active' OR ${retainedExecutionRisk(executionAssignments.id)})`;
}

function reservedHostOccupancy(hostId: string | SQLWrapper) {
  return sql`(
    (SELECT count(*) FROM ${executionHostSlotReservations}
     JOIN ${executionAssignments} ON ${executionAssignments.id} = ${executionHostSlotReservations.assignmentId}
     WHERE ${executionAssignments.executionHostId} = ${hostId} AND ${occupiesExecutionHostSlot()})
    + (SELECT count(*) FROM ${taskLaunchHostReservations}
       WHERE ${taskLaunchHostReservations.hostId} = ${hostId} AND ${taskLaunchHostReservations.state} = 'provisional')
  )`;
}

/** Rank fresh pins before the bounded scheduling window using the same debit
 * count as the claim. The claim rechecks capacity under the host lock.
 */
export async function readFullyReservedHosts(db: Pick<Db, "execute">): Promise<string[]> {
  const endpoints = [
    configuredSelectedExecutionEndpoint(),
    ...configuredAdditionalExecutionEndpoints(),
  ];
  const directCaps = Object.fromEntries(endpoints.flatMap((endpoint) =>
    endpoint?.maxConcurrentRuns === undefined ? [] : [[endpoint.hostKey, endpoint.maxConcurrentRuns]],
  ));
  const { rows } = await db.execute<{ id: string }>(sql`
    SELECT host.id FROM execution_hosts host
    LEFT JOIN execution_host_enrollments enrollment ON enrollment.host_id = host.id
    LEFT JOIN execution_host_observations observed ON observed.host_id = host.id
    WHERE host.retired_at IS NULL AND
      ${reservedHostOccupancy(sql`host.id`)} >= CASE
        WHEN host.kind = 'outbound' AND observed.owner_slots IS NOT NULL
          THEN LEAST(observed.owner_slots, enrollment.slot_ceiling)
        WHEN host.kind = 'local_direct' AND jsonb_typeof(host.capabilities->'workspaceProtocol') = 'array'
          THEN (${JSON.stringify(directCaps)}::jsonb->>host.host_key)::integer
      END
  `);
  return rows.map(({ id }) => id);
}

/** Hold the original slot until its retained execution evidence is settled. */
export async function assertCapacityOwnerQuiescent(tx: Pick<Db, "select" | "execute">, runId: string): Promise<void> {
  // A withdrawn descriptor still owns its unresolved commands. Older
  // databases reached before capacity was enabled have no reservations.
  if (!usesHostCapacityReservations()) {
    const { rows } = await tx.execute<{ present: boolean }>(sql`
      SELECT to_regclass('public.execution_host_slot_reservations') IS NOT NULL AS present
    `);
    if (!rows[0]?.present) return;
  }
  const [unsettled] = await tx.select({ id: executionAssignments.id })
    .from(executionAssignments)
    .innerJoin(executionHostSlotReservations, eq(executionHostSlotReservations.assignmentId, executionAssignments.id))
    .where(and(eq(executionAssignments.runId, runId), retainedExecutionRisk(executionAssignments.id)))
    .limit(1);
  if (unsettled)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The original supervisor has not proved retirement", {
      details: { reason: "execution_host_quiescence_pending", assignmentId: unsettled.id },
    });
}

export async function readHostCapacityWaitReason(
  tx: Db,
  hostId: string,
  assignmentId?: string,
): Promise<HostCapacityWaitReason | null> {
  const [host] = await tx.select().from(executionHosts)
    .where(eq(executionHosts.id, hostId)).for("no key update");
  if (!host || host.retiredAt) return "launch_execution_host_unavailable";
  const [owned] = assignmentId ? await tx.select({ id: executionHostSlotReservations.assignmentId })
    .from(executionHostSlotReservations).where(eq(executionHostSlotReservations.assignmentId, assignmentId)) : [];
  const availability = await hostSlotAvailability(tx, host, owned !== undefined);
  if (availability.reason || availability.total === undefined)
    return availability.reason ?? null;
  return await hostSlotOccupancy(tx, hostId) >= availability.total
    ? "launch_execution_host_capacity"
    : null;
}

type SlotAvailability = Readonly<{ total?: number; reason?: HostCapacityWaitReason }>;

async function hostSlotAvailability(tx: Db, host: ExecutionHost, alreadyReserved: boolean): Promise<SlotAvailability> {
  const hostId = host.id;
  let total: number | undefined;
  if (host.kind === "outbound") {
    const lease = await readActiveDeliveryLease(tx, hostId);
    if (!lease) return { reason: "launch_execution_host_unavailable" };
    if (alreadyReserved) return {};
    const [slots] = await tx.select({ owner: executionHostObservations.ownerSlots,
      ceiling: executionHostEnrollments.slotCeiling, drain: executionHostEnrollments.drainRequestedAt,
    }).from(executionHostEnrollments).innerJoin(executionHostObservations,
      eq(executionHostObservations.hostId, executionHostEnrollments.hostId))
      .where(eq(executionHostEnrollments.hostId, hostId));
    if (!slots || slots.owner === null) return { reason: "launch_execution_host_unavailable" };
    if (slots.drain) return { reason: "launch_execution_host_draining" };
    total = Math.min(slots.owner, slots.ceiling ?? slots.owner);
  } else {
    if (!usesHostCapacityReservations()) {
      const [pressure] = await tx.select({ hostId: executionHostPressure.executionHostId })
        .from(executionHostPressure).where(eq(executionHostPressure.executionHostId, hostId));
      return pressure ? { reason: HOST_PRESSURED_REASON } : {};
    }
    if (!Array.isArray(host.capabilities.workspaceProtocol)) return {};
    const settings = configuredExecutionEndpointForHost(host.hostKey);
    if (!settings || host.readiness !== "ready") return { reason: "launch_execution_host_unavailable" };
    if (alreadyReserved) return {};
    if (settings.draining) return { reason: "launch_execution_host_draining" };
    total = settings.maxConcurrentRuns;
  }
  const [pressure] = await tx.select({ since: executionHostPressure.pressuredSince })
    .from(executionHostPressure).where(eq(executionHostPressure.executionHostId, hostId));
  return pressure ? { reason: HOST_PRESSURED_REASON } : { total };
}

async function hostSlotOccupancy(db: Db, hostId: string): Promise<number> {
  const { rows: [{ occupied }] } = await db.execute<{ occupied: number }>(sql`
    SELECT ${reservedHostOccupancy(hostId)}::int AS occupied
  `);
  return occupied;
}

/** Compare a retained owner without taking a host lock before scheduler arbitration. */
export async function previewRetainedHostSlot(db: Db, hostId: string): Promise<Readonly<{
  hostId: string; occupied: number; total: number;
}> | undefined> {
  const [host] = await db.select().from(executionHosts).where(eq(executionHosts.id, hostId));
  if (!host || host.retiredAt) return undefined;
  const available = await hostSlotAvailability(db, host, false);
  if (available.reason || available.total === undefined) return undefined;
  const occupied = await hostSlotOccupancy(db, hostId);
  return occupied < available.total ? { hostId, occupied, total: available.total } : undefined;
}

/** The caller holds the scheduler transaction and commits this before any child effect. */
export async function reserveRunHostCapacity(tx: Db, runId: string): Promise<HostCapacityWaitReason | null> {
  const [assignment] = await tx.select({
    id: executionAssignments.id,
    hostId: executionAssignments.executionHostId,
    epoch: executionAssignments.epoch,
  }).from(executionAssignments)
    .where(and(eq(executionAssignments.runId, runId), eq(executionAssignments.state, "active")));
  if (!assignment) return null;
  const reason = await readHostCapacityWaitReason(tx, assignment.hostId, assignment.id);
  if (reason) {
    log.info({ runId, ...assignment, reason }, "selected execution host admission deferred");
    return reason;
  }
  const inserted = await tx.execute(sql`
    INSERT INTO execution_host_slot_reservations (assignment_id, reserved_at)
    SELECT a.id, clock_timestamp() FROM execution_assignments a JOIN execution_hosts h ON h.id=a.execution_host_id
    WHERE a.id=${assignment.id} AND a.state='active'
      AND (h.kind = 'outbound' OR (${usesHostCapacityReservations()} AND h.capabilities ? 'workspaceProtocol'))
    ON CONFLICT (assignment_id) DO NOTHING RETURNING assignment_id`
  );
  if (inserted.rows.length)
    log.info({ runId, ...assignment }, "selected execution host slot reserved");

  return null;
}
