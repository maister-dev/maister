import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { isManualTriageHold } from "./manual-launch-hold";
import { isPrimaryExecutionRun } from "./primary-execution";
import { lockTaskLaunchReservation } from "./launch-locks";
import { loadTaskSemanticInput } from "./launch-input";
import { taskLaunchSelectedConfiguration } from "@/lib/tasks/launch-refusal";
import { emitTaskLaunchChanged } from "./launch-events";

import {
  runs,
  taskLaunchIntents,
  taskLaunchRequests,
  projects,
  workspaces,
} from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { retryDigest } from "@/lib/agents/retry-digest";
import { MaisterError } from "@/lib/errors";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { releaseUnboundTaskLaunchReservation } from "@/lib/execution-host/project-placement";

const log = pino({
  name: "task-launch-edit",
  level: process.env.LOG_LEVEL ?? "info",
});

const ACTIVE_PRIMARY_RUN_STATUSES = new Set([
  "Running",
  "NeedsInput",
  "NeedsInputIdle",
  "HumanWorking",
  "WaitingOnChildren",
  "Waiting",
  "Review",
]);

export type LockedTaskLaunches = Readonly<{
  intents: ReadonlyArray<typeof taskLaunchIntents.$inferSelect>;
  pendingRequests: ReadonlyArray<typeof taskLaunchRequests.$inferSelect>;
  queuedEditable: boolean;
  hasActivePrimaryOwner: boolean;
  latestPrimaryStatus: (typeof runs.$inferSelect)["status"] | null;
}>;

/** Before execution witnesses, a dispatched helper had only its bound Run's identity. */
export function isDispatchedPrimaryIntent(
  intent: Pick<typeof taskLaunchIntents.$inferSelect, "dispatchCommittedAt" | "executionWitness" | "runId">,
  primaryRunIds: readonly string[],
): boolean {
  return intent.dispatchCommittedAt !== null && (intent.executionWitness
    ? intent.executionWitness.role === "primary"
    : intent.runId !== null && primaryRunIds.includes(intent.runId));
}

/** Acquire before the task row. Same-task acceptance and dispatch take the same reservation lock. */
export async function lockTaskLaunchesForEdit(
  db: Db,
  projectId: string,
  taskId: string,
): Promise<LockedTaskLaunches> {
  await lockTaskLaunchReservation(db, taskId);
  const scope = and(
    eq(taskLaunchIntents.projectId, projectId),
    eq(taskLaunchIntents.taskId, taskId),
    inArray(taskLaunchIntents.state, [
      "queued",
      "preparing",
      "run_bound",
      "held",
    ]),
  );
  const candidates = await db
    .select({ runId: taskLaunchIntents.runId })
    .from(taskLaunchIntents)
    .where(scope);
  const primaryRuns = await db
    .select({
      id: runs.id,
      status: runs.status,
      primaryAttemptNumber: runs.primaryAttemptNumber,
      startedAt: runs.startedAt,
    })
    .from(runs)
    .where(
      and(
        eq(runs.projectId, projectId),
        eq(runs.taskId, taskId),
        sql`(${runs.executionRole} = 'primary' OR (${runs.executionRole} IS NULL AND ${runs.runKind} = 'flow'))`,
      ),
    );
  const runIds = [
    ...new Set([
      ...candidates.flatMap((row) => (row.runId ? [row.runId] : [])),
      ...primaryRuns.map((row) => row.id),
    ]),
  ];
  const boundRuns = runIds.length
    ? await db
        .select()
        .from(runs)
        .where(inArray(runs.id, runIds))
        .orderBy(asc(runs.id))
        .for("update")
    : [];
  const intents = await db
    .select()
    .from(taskLaunchIntents)
    .where(scope)
    .orderBy(asc(taskLaunchIntents.id))
    .for("update");
  const pendingRequests = await db
    .select()
    .from(taskLaunchRequests)
    .where(
      and(
        eq(taskLaunchRequests.projectId, projectId),
        eq(taskLaunchRequests.taskId, taskId),
        eq(taskLaunchRequests.policyVersion, 2),
        inArray(taskLaunchRequests.state, ["pending_source", "held"]),
      ),
    )
    .orderBy(asc(taskLaunchRequests.id))
    .for("update");

  const uncommittedIntentRunIds = new Set(
    intents
      .filter((intent) => intent.dispatchCommittedAt === null && intent.runId)
      .map((intent) => intent.runId as string),
  );
  const lockedPrimaryRuns = boundRuns.filter(isPrimaryExecutionRun);
  const primaryRunIds = lockedPrimaryRuns.map((run) => run.id);
  const promotingWorkspaces = primaryRunIds.length
    ? await db
        .select({ runId: workspaces.runId })
        .from(workspaces)
        .where(
          and(
            inArray(workspaces.runId, primaryRunIds),
            eq(workspaces.promotionState, "claiming"),
          ),
        )
        .limit(1)
    : [];

  const hasActivePrimaryOwner =
    intents.some((intent) => isDispatchedPrimaryIntent(intent, primaryRunIds)) ||
    promotingWorkspaces.length > 0 ||
    lockedPrimaryRuns.some(
      (run) =>
        ACTIVE_PRIMARY_RUN_STATUSES.has(run.status) ||
        (run.status === "Pending" && !uncommittedIntentRunIds.has(run.id)),
    );

  // Shared primary ordering: highest stamped primary_attempt_number first,
  // falling back to historical Flow ordering (started_at DESC, id DESC).
  const sortedPrimaryRuns = [...lockedPrimaryRuns].sort((a, b) => {
    const aStamped = a.primaryAttemptNumber !== null;
    const bStamped = b.primaryAttemptNumber !== null;

    if (aStamped !== bStamped) return aStamped ? -1 : 1;
    if (aStamped && bStamped) {
      return (b.primaryAttemptNumber as number) - (a.primaryAttemptNumber as number);
    }
    const timeDiff = b.startedAt.getTime() - a.startedAt.getTime();

    return timeDiff !== 0 ? timeDiff : b.id.localeCompare(a.id);
  });

  return {
    intents,
    pendingRequests,
    hasActivePrimaryOwner,
    latestPrimaryStatus: sortedPrimaryRuns[0]?.status ?? null,
    queuedEditable:
      intents.some(
        (intent) =>
          intent.dispatchCommittedAt === null &&
          (intent.runId === null ||
            boundRuns.some(
              (run) => run.id === intent.runId && run.status === "Pending",
            )),
      ) || pendingRequests.some((req) => req.state === "pending_source"),
  };
}

export type TaskEditChangeHints = Readonly<{
  targetChanged?: boolean;
  inputChanged?: boolean;
  settingsChanged?: boolean;
}>;

/** Caller owns reservation/run/intent/task locks. Historical and dispatched requests remain frozen. */
export async function holdChangedTaskLaunches(
  db: Db,
  projectId: string,
  taskId: string,
  locked: LockedTaskLaunches,
  hints?: TaskEditChangeHints,
): Promise<void> {
  const hasHoldableIntent = locked.intents.some(
    (intent) => !intent.dispatchCommittedAt && intent.state !== "held",
  );
  const hasPendingSourceRequest = locked.pendingRequests.some(
    (req) => req.state === "pending_source",
  );

  if (!hasHoldableIntent && !hasPendingSourceRequest) return;
  const { task, snapshot } = await loadTaskSemanticInput(db, projectId, taskId);
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId));

  if (!project)
    throw new MaisterError("PRECONDITION", "Launch project is missing", {
      details: { reason: "launch_task_missing" },
    });
  const settingsDigest = retryDigest(taskLaunchSelectedConfiguration(task));
  const holdReason = isManualTriageHold(task) ? "launch_task_held" : null;

  for (const intent of locked.intents) {
    if (intent.dispatchCommittedAt || intent.state === "held") continue;
    const inputDigest = retryDigest({
      ...snapshot,
      target: intent.inputSnapshot.target,
      deliveryTarget: intent.inputSnapshot.deliveryTarget,
    });
    const reason = task.queuePaused
      ? "queue_paused"
      : intent.inputDigest !== inputDigest
        ? "launch_input_changed"
        : intent.settingsSnapshot.taskSettingsDigest !== settingsDigest
          ? "launch_settings_changed"
          : holdReason;

    if (!reason) continue;
    const [held] = await db
      .update(taskLaunchIntents)
      .set({
        state: "held",
        reason,
        stateVersion: intent.stateVersion + 1,
        leaseToken: null,
        leaseExpiresAt: null,
        cleanupState: !intent.runId && intent.preparationIdentity
          ? "pending"
          : intent.cleanupState,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(taskLaunchIntents.id, intent.id),
          eq(taskLaunchIntents.stateVersion, intent.stateVersion),
          isNull(taskLaunchIntents.dispatchCommittedAt),
        ),
      )
      .returning();

    if (!held)
      throw new MaisterError("CONFLICT", "Launch changed during task editing", {
        details: { reason: "launch_state_changed" },
      });
    if (
      !held.runId &&
      (held.preparationIdentity?.version === 3 ||
        held.preparationIdentity?.version === 4)
    )
      await releaseUnboundTaskLaunchReservation(db, held.id);
    await emitTaskLaunchChanged(db, held, { type: "system", id: null });
    log.info(
      { intentId: held.id, taskId, reason, stateVersion: held.stateVersion },
      "task-launch-held-on-edit",
    );
  }

  if (hasPendingSourceRequest) {
    const requestReason = task.queuePaused
      ? "queue_paused"
      : hints?.inputChanged
        ? "launch_input_changed"
        : hints?.targetChanged || hints?.settingsChanged
          ? "launch_settings_changed"
          : holdReason;

    if (requestReason) {
      await declareStageDPlacementWriter(db);
      let anyHeld = false;

      for (const req of locked.pendingRequests) {
        if (req.state !== "pending_source") continue;
        const [heldReq] = await db
          .update(taskLaunchRequests)
          .set({
            state: sql`case when ${taskLaunchRequests.sourceDeadline} <= statement_timestamp() then 'expired' else 'held' end`,
            stateVersion: req.stateVersion + 1n,
            terminalWitness: sql`jsonb_build_object('reason', case when ${taskLaunchRequests.sourceDeadline} <= statement_timestamp() then 'launch_source_deadline_expired' else ${requestReason} end)`,
          })
          .where(
            and(
              eq(taskLaunchRequests.id, req.id),
              eq(taskLaunchRequests.state, "pending_source"),
              eq(taskLaunchRequests.stateVersion, req.stateVersion),
            ),
          )
          .returning({ id: taskLaunchRequests.id, state: taskLaunchRequests.state });

        if (!heldReq) {
          throw new MaisterError(
            "CONFLICT",
            "Pending launch request changed during task editing",
            { details: { reason: "launch_state_changed" } },
          );
        }
        anyHeld = true;
        log.info(
          {
            requestId: heldReq.id,
            taskId,
            reason: requestReason,
            state: heldReq.state,
          },
          "task-launch-request-held-on-edit",
        );
      }
      if (anyHeld) runEventWakeBus.wakeProjection();
    }
  }
}
