import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type {
  LaunchAcceptanceAuthority,
  TaskLaunchPreparationOutcome,
} from "./launch-intent-authority";
import type { TaskLaunchReceipt } from "./launch-types";

import { and, eq, inArray, not, sql } from "drizzle-orm";
import pino from "pino";

import { projects, runs, taskLaunchIntents, tasks } from "@/lib/db/schema";
import { requiresLaunchUnattended } from "@/lib/runs/execution-policy";
import { launchRefusal } from "@/lib/tasks/launch-refusal";
import { taskLaunchReservationConflict } from "./launch-conflict";
import { assertNoPendingSourceReservation } from "./launch-locks";
import { taskLaunchReceipt } from "./launch-receipt";
import { assertNoReopenedPrimaryReviewRun } from "./primary-execution";
import {
  cancelledAutomaticArmPredicate,
  taskDeliveryExecutionPredicate,
} from "./qualification-predicates";

const log = pino({
  name: "task-launch-intent",
  level: process.env.LOG_LEVEL ?? "info",
});

export const ACTIVE_INTENT_STATES = [
  "queued",
  "preparing",
  "run_bound",
  "held",
] as const;

export const ACTIVE_RUN_STATUSES = [
  "Pending",
  "Running",
  "NeedsInput",
  "NeedsInputIdle",
  "HumanWorking",
  "WaitingOnChildren",
  "Waiting",
] as const;

type RequestKeyAuthority = Pick<
  LaunchAcceptanceAuthority,
  "principalKind" | "principalId" | "operation"
>;

function taskLaunchLockIdentity(
  authority: RequestKeyAuthority,
  projectId: string,
  requestKey: string,
): string {
  return `${authority.principalKind}:${authority.principalId}:${projectId}:${authority.operation}:${requestKey}`;
}

export async function acquireTaskLaunchKeyLock(
  tx: Db,
  authority: RequestKeyAuthority,
  projectId: string,
  requestKey: string,
): Promise<void> {
  const identity = taskLaunchLockIdentity(authority, projectId, requestKey);

  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(1818326382, hashtext(${identity}))`,
  );
}

export async function tryAcquireTaskLaunchKeyLock(
  tx: Db,
  authority: RequestKeyAuthority,
  projectId: string,
  requestKey: string,
): Promise<boolean> {
  const identity = taskLaunchLockIdentity(authority, projectId, requestKey);
  const result = await tx.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(1818326382, hashtext(${identity})) AS locked`,
  );

  return result.rows[0]?.locked === true;
}

export async function replayTaskLaunch(
  db: Db,
  authority: LaunchAcceptanceAuthority,
  projectId: string,
  requestKey: string,
  payloadDigest: string,
): Promise<TaskLaunchReceipt | null> {
  const [existing] = await db
    .select()
    .from(taskLaunchIntents)
    .where(
      and(
        eq(taskLaunchIntents.principalKind, authority.principalKind),
        eq(taskLaunchIntents.principalId, authority.principalId),
        eq(taskLaunchIntents.projectId, projectId),
        eq(taskLaunchIntents.operation, authority.operation),
        eq(taskLaunchIntents.requestKey, requestKey),
      ),
    );

  if (!existing) return null;
  if (existing.payloadDigest !== payloadDigest) {
    throw launchRefusal("launch_request_key_conflict");
  }
  await authority.assert(
    db,
    projectId,
    requiresLaunchUnattended(existing.settingsSnapshot.executionPolicy)
      ? ["launchRun", "launchUnattended"]
      : ["launchRun"],
  );
  log.debug(
    {
      intentId: existing.id,
      taskId: existing.taskId,
      principalKind: authority.principalKind,
    },
    "task-launch-replayed",
  );

  return taskLaunchReceipt(existing);
}

/** Check the locked task after replay and any atomic predecessor cancellation.
 * Only the automatic primary just retired by this transaction can transfer
 * its own arm, including across successive replacements. */
export async function assertAutomaticArmAvailable(
  tx: Db,
  taskId: string,
  predecessorId: string | null,
): Promise<void> {
  const [cancelled] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.id, taskId),
        cancelledAutomaticArmPredicate(),
        predecessorId
          ? not(cancelledAutomaticArmPredicate(predecessorId))
          : undefined,
      ),
    );

  if (cancelled) {
    log.warn({ taskId, predecessorId }, "task-launch-automatic-arm-consumed");
    throw launchRefusal("launch_automation_not_armed", "PRECONDITION");
  }
}

export async function assertNoOrdinaryReservationConflict(
  tx: Db,
  taskId: string,
  verifiedRequestId: string | undefined,
): Promise<void> {
  await assertNoPendingSourceReservation(tx, taskId, verifiedRequestId);
  await assertNoReopenedPrimaryReviewRun(tx, taskId, verifiedRequestId);
  const [reserved] = await tx
    .select({
      id: taskLaunchIntents.id,
      runId: taskLaunchIntents.runId,
      basis: taskLaunchIntents.basis,
    })
    .from(taskLaunchIntents)
    .where(
      and(
        eq(taskLaunchIntents.taskId, taskId),
        eq(taskLaunchIntents.reservationLane, "ordinary"),
        inArray(taskLaunchIntents.state, ACTIVE_INTENT_STATES),
      ),
    )
    .limit(1);

  if (reserved) {
    throw taskLaunchReservationConflict({
      intentId: reserved.id,
      runId: reserved.runId,
      basis: reserved.basis.kind,
    });
  }
  const [liveRun] = await tx
    .select({
      id: runs.id,
      intentId: runs.taskLaunchIntentId,
      admission: runs.taskAdmissionSnapshot,
    })
    .from(runs)
    .where(
      and(
        eq(runs.taskId, taskId),
        taskDeliveryExecutionPredicate(),
        sql`${runs.executionRole} IS DISTINCT FROM 'auxiliary'`,
        sql`NOT EXISTS (
            SELECT 1 FROM task_launch_intents owner
            WHERE owner.id = ${runs.taskLaunchIntentId}
              AND owner.reservation_lane <> 'ordinary'
          )`,
        inArray(runs.status, ACTIVE_RUN_STATUSES),
      ),
    )
    .limit(1);

  if (liveRun) {
    throw taskLaunchReservationConflict({
      intentId: liveRun.intentId,
      runId: liveRun.id,
      basis:
        liveRun.admission?.version === 2
          ? liveRun.admission.basis
          : "historical",
    });
  }
}

/** Replays audit with current access in a short key-scoped transaction. */
export async function commitTaskLaunchReplay(
  db: Db,
  authority: LaunchAcceptanceAuthority,
  prepared: Extract<TaskLaunchPreparationOutcome, { kind: "replayed" }>,
  requestKey: string,
): Promise<TaskLaunchReceipt> {
  return db.transaction(async (tx) => {
    await acquireTaskLaunchKeyLock(tx, authority, prepared.projectId, requestKey);
    if (authority.principalKind === "project_token") {
      const [project] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, prepared.projectId))
        .for("no key update");

      if (!project) throw launchRefusal("launch_task_missing", "PRECONDITION");
    }
    const replay = await replayTaskLaunch(
      tx,
      authority,
      prepared.projectId,
      requestKey,
      prepared.payloadDigest,
    );

    if (!replay) throw launchRefusal("launch_state_changed");
    await authority.recordSuccessAudit?.(tx, replay);

    return replay;
  });
}
