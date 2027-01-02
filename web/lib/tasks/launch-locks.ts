import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";

import { projects, runs, taskLaunchIntents, taskLaunchRequests, executionAssignments } from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { launchRefusal } from "@/lib/tasks/launch-refusal";

/**
 * Settings can disarm tasks. Pin their owner before reservation or row locks,
 * including disposition writes whose event FK would otherwise lock it last.
 */
export async function lockTaskLaunchProject(db: Db, projectId: string, mode?: { noWait: true }): Promise<void> {
  const [project] = await db.select({ id: projects.id }).from(projects)
    .where(eq(projects.id, projectId)).for("share", mode);

  if (!project) throw launchRefusal("launch_task_missing", "PRECONDITION");
}

/** Capacity lock, when needed, precedes this reservation lock; run/intent/task row locks follow it. */
export async function lockTaskLaunchReservation(
  db: Pick<Db, "execute">,
  taskId: string,
): Promise<void> {
  await db.execute(
    sql`SELECT pg_advisory_xact_lock(1818326383, hashtext(${taskId}))`,
  );
  await declareStageDPlacementWriter(db);
}

/**
 * Non-blocking reservation advisory lock for writers that already hold a project, Run or
 * task lock (such as qualifier finalization) and must never invert lock order.
 * Returns true when the reservation lock was acquired for this transaction.
 */
export async function tryLockTaskLaunchReservation(
  db: Pick<Db, "execute">,
  taskId: string,
): Promise<boolean> {
  const result = await db.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(1818326383, hashtext(${taskId})) AS locked`,
  );

  if (result.rows[0]?.locked === true) {
    await declareStageDPlacementWriter(db);

    return true;
  }

  return false;
}

export async function assertNoPendingSourceReservation(db: Db, taskId: string, ownRequestId?: string): Promise<void> {
  const [pending] = await db.select({ id: taskLaunchRequests.id }).from(taskLaunchRequests)
    .where(and(
      eq(taskLaunchRequests.taskId, taskId),
      eq(taskLaunchRequests.policyVersion, 2),
      eq(taskLaunchRequests.reservationLane, "ordinary"),
      inArray(taskLaunchRequests.state, ["pending_source", "held"]),
      ownRequestId ? ne(taskLaunchRequests.id, ownRequestId) : undefined,
    )).limit(1);
  if (pending) throw launchRefusal("launch_already_reserved");
}

/** Caller owns the task reservation. Lock run and assignment rows before taking the intent row. */
export async function lockTaskLaunchBoundRun(
  db: Db,
  intentId: string,
): Promise<void> {
  const [navigation] = await db
    .select({ runId: taskLaunchIntents.runId })
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, intentId));

  if (!navigation?.runId) return;
  await db
    .select()
    .from(runs)
    .where(eq(runs.id, navigation.runId))
    .for("update");
  await db
    .select()
    .from(executionAssignments)
    .where(eq(executionAssignments.runId, navigation.runId))
    .orderBy(asc(executionAssignments.id))
    .for("update");
}
