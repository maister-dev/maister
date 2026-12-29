import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchExecutionWitness } from "./execution-witness-types";
import type { TaskLaunchPreparationIdentity } from "./launch-types";

import { and, eq, inArray } from "drizzle-orm";
import pino from "pino";

import { tasks } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { actorForUserId, recordTaskActivity } from "@/lib/social/activity";

const log = pino({
  name: "task-primary-bind",
  level: process.env.LOG_LEVEL ?? "info",
});

export type RunExecutionBinding = Readonly<{
  executionRole: "primary" | "auxiliary" | null;
  primaryAttemptNumber: number | null;
  executionWitness: TaskLaunchExecutionWitness | null;
}>;

/**
 * Derive write-once `runs` primary/auxiliary witness columns from a claimed
 * launch intent. Only an intent carrying a verified `primary` execution witness
 * stamps `execution_role = 'primary'` and `primary_attempt_number`.
 */
export function runExecutionBindingFromIntent(
  intent: Readonly<{ executionWitness: TaskLaunchExecutionWitness | null }> | null,
  identity: Pick<TaskLaunchPreparationIdentity, "taskAttemptNumber"> | null,
  fallbackAuxiliary: boolean,
): RunExecutionBinding {
  const witness = intent?.executionWitness ?? null;

  if (witness) {
    return {
      executionRole: witness.role,
      primaryAttemptNumber:
        witness.role === "primary" ? (identity?.taskAttemptNumber ?? null) : null,
      executionWitness: witness,
    };
  }

  if (fallbackAuxiliary) {
    return {
      executionRole: "auxiliary",
      primaryAttemptNumber: null,
      executionWitness: null,
    };
  }

  return {
    executionRole: null,
    primaryAttemptNumber: null,
    executionWitness: null,
  };
}

/**
 * Shared atomic primary bind transition (ADR-255, T07): advances the task to
 * `InFlight` and emits one `run_launched` activity row inside the same DB
 * transaction as the Run insert. Used by both Flow and primary assigned-agent
 * bindings; auxiliary helper/trigger/operational runs must NOT call this.
 */
export async function transitionTaskInFlightForPrimaryBind(
  tx: Db,
  input: Readonly<{
    taskId: string;
    projectId: string;
    runId: string;
    attemptNumber: number;
    actorUserId: string | null;
    acceptedTaskStatus?: "Backlog" | "InFlight" | "Done" | "Abandoned";
    isManual: boolean;
  }>,
): Promise<void> {
  const allowedStatuses: Array<"Backlog" | "InFlight" | "Done" | "Abandoned"> = [
    "Backlog",
    "InFlight",
    ...(input.isManual && input.acceptedTaskStatus
      ? [input.acceptedTaskStatus]
      : []),
  ];

  const taskTransition = await tx
    .update(tasks)
    .set({
      status: "InFlight",
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(tasks.id, input.taskId),
        inArray(tasks.status, allowedStatuses),
      ),
    )
    .returning({ id: tasks.id });

  if (taskTransition.length === 0) {
    throw new MaisterError(
      "PRECONDITION",
      "task became terminal before the run could be created",
    );
  }

  await recordTaskActivity(tx, {
    taskId: input.taskId,
    projectId: input.projectId,
    actor: actorForUserId(input.actorUserId),
    eventKind: "run_launched",
    payload: { runId: input.runId, attemptNumber: input.attemptNumber },
  });

  log.info(
    {
      taskId: input.taskId,
      projectId: input.projectId,
      runId: input.runId,
      attemptNumber: input.attemptNumber,
      executionRole: "primary",
    },
    "primary task run bound",
  );
}
