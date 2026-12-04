import "server-only";

import type { DirectHostConversion } from "../../../../runtime/execution-host-conversion";
import type { Db } from "@/lib/execution-host/db";

import { and, eq, sql } from "drizzle-orm";

import { executionAssignments, executionEventStreams, executionHosts, taskLaunchHostReservations } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { occupiesExecutionHostSlot } from "../host-capacity-evidence";
import { configuredExecutionEndpointForHost } from "../selected-endpoint";

/** A drained route and an acknowledged frontier are prerequisites to transferring its identity. */
export async function lockConvertibleDirectHost(db: Db, conversion: DirectHostConversion) {
  await takeSchedulerLock(db);
  const [host] = await db.select().from(executionHosts)
    .where(eq(executionHosts.hostKey, conversion.hostKey)).for("update");
  const endpoint = configuredExecutionEndpointForHost(conversion.hostKey);
  if (!host || host.kind !== "local_direct" || host.retiredAt || endpoint?.draining !== true)
    throw new MaisterError("PRECONDITION", "Drain the configured direct supervisor before conversion", {
      details: { reason: "direct_host_not_drained" },
    });
  const { rows: [evidence] } = await db.execute<{ unsettled: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${executionAssignments} WHERE ${executionAssignments.executionHostId}=${host.id}
        AND ${occupiesExecutionHostSlot()}
    ) OR EXISTS (
      SELECT 1 FROM ${taskLaunchHostReservations} WHERE ${taskLaunchHostReservations.hostId}=${host.id}
        AND ${taskLaunchHostReservations.state}='provisional'
    ) AS unsettled
  `);
  if (evidence.unsettled)
    throw new MaisterError("PRECONDITION", "Reconcile the direct supervisor's accepted work before conversion", {
      details: { reason: "direct_host_work_unsettled" },
    });
  const [stream] = await db.select().from(executionEventStreams).where(and(
    eq(executionEventStreams.executionHostId, host.id),
    eq(executionEventStreams.state, "active"),
    eq(executionEventStreams.streamId, conversion.streamId),
  )).for("update");
  const frontier = BigInt(conversion.acknowledgedThrough);
  if (!stream || stream.gapStatus === "open" || stream.gapStatus === "unrecoverable" ||
    stream.lastAckConfirmedSequence !== frontier || stream.lastReceivedSequence !== frontier ||
    stream.lastContiguousSequence !== frontier)
    throw new MaisterError("PRECONDITION", "The supervisor outbox and Web event frontier must match", {
      details: { reason: "direct_host_frontier_mismatch" },
    });
  return { host, stream, slotCeiling: endpoint.maxConcurrentRuns ?? null };
}
