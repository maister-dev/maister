import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { RunSchedule, RunScheduleFireOutcome } from "@/lib/db/schema";

import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";

import { runScheduleTaskLaunchKey } from "./launch-authority";

import { runScheduleAttempts as attempts, runSchedules } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

type Identity = Pick<RunSchedule, "projectId" | "id" | "revision">;

export async function recordScheduleAttempt(
  tx: Db,
  row: Identity,
  stamp: Date,
  outcome: RunScheduleFireOutcome,
  triggerKind: "manual" | "cron",
  manualOperationId?: string,
) {
  const id = randomUUID();

  await tx.insert(attempts).values({
    id,
    projectId: row.projectId,
    originalScheduleId: row.id,
    scheduleId: row.id,
    scheduleRevision: row.revision,
    triggerKind,
    occurrenceStamp: runScheduleTaskLaunchKey(row.id, stamp),
    manualOperationId,
    outcome,
    createdAt: stamp,
  });

  return id;
}

export async function settleScheduleAttempt(
  tx: Db,
  scheduleId: string,
  stamp: Date,
  outcome: RunScheduleFireOutcome,
  runId: string | null,
  errorCode?: string,
  reason?: string,
) {
  await tx
    .update(attempts)
    .set({ outcome, runId, errorCode, errorReason: reason })
    .where(
      and(
        eq(attempts.originalScheduleId, scheduleId),
        eq(
          attempts.occurrenceStamp,
          runScheduleTaskLaunchKey(scheduleId, stamp),
        ),
        sql`${attempts.outcome} IN ('dispatching','catchup_queued')`,
      ),
    );
}

export function assertScheduleRevision(
  row: Identity,
  expectedRevision?: number,
) {
  if (expectedRevision !== undefined && expectedRevision !== row.revision)
    throw new MaisterError("CONFLICT", "Schedule changed", {
      details: { reason: "schedule_changed" },
    });
}

/** The schedule lock is shared with native launch admission. An accepted fire owns its effect. */
export async function fenceScheduleChange(
  tx: Db,
  row: RunSchedule,
  expectedRevision?: number,
) {
  assertScheduleRevision(row, expectedRevision);
  const {
    rows: [active],
  } =
    await tx.execute(sql`SELECT i.id,i.run_id,a.occurrence_stamp FROM run_schedule_attempts a
    JOIN task_launch_intents i ON i.principal_kind='system' AND i.principal_id='run_schedule:'||a.occurrence_stamp
    AND i.operation='launch' AND i.request_key=a.occurrence_stamp
    WHERE a.original_schedule_id=${row.id} AND i.dispatch_committed_at IS NULL AND i.state IN ('queued','preparing','run_bound')
    ORDER BY a.created_at LIMIT 1`);

  if (active)
    throw new MaisterError("CONFLICT", "Occurrence awaits first dispatch", {
      details: {
        reason: "schedule_admitted",
        occurrence: active.occurrence_stamp,
      },
    });
  if (row.queueOnePending && row.queuedFireAt) {
    await settleScheduleAttempt(
      tx,
      row.id,
      row.queuedFireAt,
      "launch_failed",
      null,
      "CONFLICT",
      "launch_source_changed",
    );
    await tx
      .update(runSchedules)
      .set({
        queueOnePending: false,
        queuedFireAt: null,
        lastFireOutcome: "launch_failed",
        lastFireError: "CONFLICT: launch_source_changed",
        lastRunId: null,
      })
      .where(eq(runSchedules.id, row.id));
  }
  if (row.lastFireOutcome !== "dispatching" || !row.lastFiredAt) return;
  const stamp = runScheduleTaskLaunchKey(row.id, row.lastFiredAt);
  const {
    rows: [winner],
  } = await tx.execute(sql`SELECT id,run_id FROM task_launch_intents
    WHERE principal_kind='system' AND principal_id=${"run_schedule:" + stamp} AND operation='launch' AND request_key=${stamp}`);

  if (winner)
    throw new MaisterError("CONFLICT", "Occurrence already accepted", {
      details: {
        reason: "schedule_admitted",
        occurrence: stamp,
        intentId: winner.id,
        runId: winner.run_id,
      },
    });
  await settleScheduleAttempt(
    tx,
    row.id,
    row.lastFiredAt,
    "launch_failed",
    null,
    "CONFLICT",
    "launch_source_changed",
  );
  await tx
    .update(runSchedules)
    .set({
      lastFireOutcome: "launch_failed",
      lastFireError: "CONFLICT: launch_source_changed",
      lastRunId: null,
    })
    .where(eq(runSchedules.id, row.id));
}
