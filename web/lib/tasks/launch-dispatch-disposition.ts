import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, isNull, or, sql } from "drizzle-orm";
import pino from "pino";

import { reacquireTaskLaunchLeaseForDeferral, releaseDeferredReservation } from "./launch-dispatch-claim";
import { emitTaskLaunchChanged } from "./launch-events";
import { lockTaskLaunchProject, lockTaskLaunchReservation } from "./launch-locks";

import { operationalCauseChain } from "@/lib/agents/operational-diagnostics";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { taskLaunchIntents } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { takeSchedulerLock } from "@/lib/scheduler/lock";

const log = pino({
  name: "task-launch-dispatch",
  level: process.env.LOG_LEVEL ?? "info",
});

/** A refused admission has no live preparation owner; preserve its identity for the next sweep. */
export async function deferQueuedTaskLaunchIntent(
  db: Db,
  intentId: string,
  error: unknown,
): Promise<void> {
  const [initial] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, intentId));

  if (!initial) throw error;
  await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await lockTaskLaunchProject(tx, initial.projectId);
    await lockTaskLaunchReservation(tx, initial.taskId);
    if (initial.state === "preparing" && (initial.runId || initial.originalRunId)) return;
    if (!await reacquireTaskLaunchLeaseForDeferral(tx, initial)) return;
    const reason =
      isMaisterError(error) && typeof error.details?.reason === "string"
        ? error.details.reason
        : "launch_dispatch_unavailable";
    const backoffSeconds = Math.min(30, 2 ** Math.min(5, initial.attempts));
    const [deferred] = await tx
      .update(taskLaunchIntents)
      .set({
        state: "queued",
        reason,
        dueAt: sql`clock_timestamp()+make_interval(secs=>${backoffSeconds})`,
        leaseToken: null,
        leaseExpiresAt: null,
        stateVersion: initial.stateVersion + 1,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(taskLaunchIntents.id, intentId),
          eq(taskLaunchIntents.stateVersion, initial.stateVersion),
          eq(taskLaunchIntents.state, initial.state),
        ),
      )
      .returning();

    if (!deferred) return;
    await releaseDeferredReservation(tx, deferred);
    await emitTaskLaunchChanged(tx, deferred, { type: "system", id: null });
    log.warn(
      { intentId, reason, attempts: deferred.attempts, backoffSeconds },
      "[FIX:delegation-contention] accepted launch waits for its current execution writer",
    );
  });
}

/** Refused due work is held only when queued or its unbound preparation no longer has a valid owner. */
export async function holdQueuedTaskLaunchIntent(
  db: Db,
  intentId: string,
  error: unknown,
): Promise<void> {
  const [initial] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, intentId));

  if (!initial) throw error;
  const held = await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await lockTaskLaunchProject(tx, initial.projectId);
    await lockTaskLaunchReservation(tx, initial.taskId);
    const reason =
      isMaisterError(error) && typeof error.details?.reason === "string"
        ? error.details.reason
        : "launch_workspace_unavailable";
    const [held] = await tx
      .update(taskLaunchIntents)
      .set({
        state: "held",
        stateVersion: initial.stateVersion + 1,
        reason,
        leaseToken: null,
        leaseExpiresAt: null,
        cleanupState: initial.preparationIdentity
          ? "pending"
          : initial.cleanupState,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(taskLaunchIntents.id, initial.id),
          or(
            eq(taskLaunchIntents.state, "queued"),
            and(
              eq(taskLaunchIntents.state, "preparing"),
              isNull(taskLaunchIntents.runId),
              isNull(taskLaunchIntents.originalRunId),
              sql`${taskLaunchIntents.leaseExpiresAt}<=clock_timestamp()`,
            ),
          ),
          eq(taskLaunchIntents.stateVersion, initial.stateVersion),
        ),
      )
      .returning();

    if (held) {
      await releaseDeferredReservation(tx, held);
      await emitTaskLaunchChanged(tx, held, { type: "system", id: null });
    }

    return held;
  });

  if (!held) {
    log.debug(
      { intentId },
      "launch refusal left a current owner or changed request untouched",
    );

    return;
  }
  log.warn(
    {
      intentId,
      causeChain: operationalCauseChain(error),
      ...queryErrorDiagnostics(error),
    },
    "accepted launch held before preparation claim",
  );
}
