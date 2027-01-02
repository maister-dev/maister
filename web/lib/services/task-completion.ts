import "server-only";

import type {
  CompleteTaskInput,
  CompleteTaskResult,
} from "./task-completion-guards";
import type { Db } from "@/lib/execution-host/db";
import type { SocialActor } from "@/lib/social/activity";
import type { MergeCompletionDecision } from "@/lib/tasks/completion-evidence";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { runs, tasks, workspaces } from "@/lib/db/schema";
import { insertTaskActivityOnce } from "@/lib/social/activity";
import { fanoutToSubscribers } from "@/lib/social/inbox";
import {
  evaluateMergeCompletion,
  isNonCodeReportRunEvidence,
} from "@/lib/tasks/completion-evidence";
import {
  lockTaskLaunchProject,
  lockTaskLaunchReservation,
} from "@/lib/tasks/launch-locks";
import { findCompetingOrdinaryReservation } from "@/lib/tasks/primary-execution";

import {
  assertCodeDeliveryCompletionEvidence,
  assertLatestPrimaryRunNotBlocked,
  assertTaskCompletablePreconditions,
  authorizeAndLockCompletionProject,
  loadNewestPrimaryRun,
  lockTask,
  markTaskDone,
  verifyNonCodeReportAcceptance,
} from "./task-completion-guards";

export type {
  CompleteTaskInput,
  CompleteTaskResult,
} from "./task-completion-guards";

const log = pino({
  name: "service-task-completion",
  level: process.env.LOG_LEVEL ?? "info",
});

/**
 * Complete the newest primary Flow or assigned agent attempt under a live write grant.
 * Code delivery needs confirmed promotion and a merged PR when applicable. A
 * non-code report needs explicit session acceptance of the current evidence.
 * Lock the task before reading either so a concurrent launch cannot overtake it.
 */
export async function completeTaskInTransaction(
  taskId: string,
  projectId: string,
  input: CompleteTaskInput,
  tx: Db,
): Promise<CompleteTaskResult> {
  await authorizeAndLockCompletionProject(tx, taskId, projectId, input);
  await lockTaskLaunchReservation(tx, taskId);
  const task = await lockTask(tx, taskId, projectId);

  // Idempotent retries succeed even when they carry the pre-completion
  // revision. This matters for chat/API clients retrying after a lost response.
  if (task.status === "Done") {
    return {
      taskId,
      status: "Done",
      revision: task.revision,
      runId: null,
      alreadyDone: true,
    };
  }

  assertTaskCompletablePreconditions(task, input);

  const latest = await loadNewestPrimaryRun(tx, taskId, projectId);

  await assertLatestPrimaryRunNotBlocked(tx, task, latest);

  if (latest && isNonCodeReportRunEvidence(latest)) {
    const { actorUserId, acceptance, newest, computedDigest } =
      await verifyNonCodeReportAcceptance(tx, task, latest, input);
    const acceptedAt = new Date().toISOString();
    const revision = await markTaskDone(tx, task, input.actor, {
      runId: latest.id,
      cause: "non_code_acceptance",
      decision: "accepted",
      acceptedAt,
      actorUserId,
      targetRevision: task.targetRevision,
      resultRevision: newest.revision,
      resultSha256: computedDigest,
      ...(acceptance.artifactVersion
        ? { artifactVersion: acceptance.artifactVersion }
        : {}),
    });

    log.info(
      {
        taskId,
        projectId,
        runId: latest.id,
        revision,
        targetRevision: task.targetRevision,
        resultRevision: newest.revision,
        actorUserId,
      },
      "task completed via explicit human non-code report acceptance",
    );

    return {
      taskId,
      status: "Done",
      revision,
      runId: latest.id,
      alreadyDone: false,
    };
  }

  const evidence = assertCodeDeliveryCompletionEvidence(task, latest, input);
  const revision = await markTaskDone(tx, task, input.actor, {
    runId: evidence.runId,
  });

  log.info(
    {
      taskId,
      projectId,
      runId: evidence.runId,
      revision,
      actorType: input.actor.type,
    },
    "task completed after delivery verification",
  );

  return {
    taskId,
    status: "Done",
    revision,
    runId: evidence.runId,
    alreadyDone: false,
  };
}

/**
 * ADR-207: platform-owned completion from a confirmed PR merge (`run.pr_merged`
 * or the finalize's `run.done`). Never throws for an ineligible task: a skip
 * writes nothing, a refusal writes one deduplicated activity (and inbox items),
 * so one ineligible task can never stall the dispatcher.
 */
export async function completeTaskFromConfirmedMerge(
  taskId: string,
  runId: string,
  tx: Db,
): Promise<MergeCompletionDecision> {
  const [taskNav] = await tx
    .select({ projectId: tasks.projectId })
    .from(tasks)
    .where(eq(tasks.id, taskId));

  if (taskNav) {
    await lockTaskLaunchProject(tx, taskNav.projectId);
  }
  await lockTaskLaunchReservation(tx, taskId);
  const task = await lockTask(tx, taskId);
  const [mergedRun] = await tx
    .select({
      id: runs.id,
      runKind: runs.runKind,
      executionRole: runs.executionRole,
      prState: workspaces.prState,
      prNumber: workspaces.prNumber,
    })
    .from(runs)
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .where(and(eq(runs.id, runId), eq(runs.taskId, taskId)));
  const newest =
    (await loadNewestPrimaryRun(tx, taskId, task.projectId)) ?? null;
  const competing = await findCompetingOrdinaryReservation(
    tx,
    taskId,
    newest?.taskLaunchIntentId ?? null,
  );
  const decision = evaluateMergeCompletion({
    taskStatus: task.status,
    taskTargetRevision: task.targetRevision,
    hasCompetingReservation:
      competing !== null || newest?.supersededByCorrection === true,
    mergedRun: mergedRun ?? null,
    newest,
  });
  const system: SocialActor = { type: "system", id: null };

  if (decision.kind === "apply") {
    const revision = await markTaskDone(tx, task, system, {
      runId,
      cause: "pr_merged",
      prNumber: mergedRun?.prNumber ?? null,
    });

    log.info(
      { taskId, runId, revision },
      "[taskCompletion] completed after confirmed merge",
    );
  } else if (decision.kind === "refuse") {
    const activityId = await insertTaskActivityOnce(tx, {
      taskId,
      projectId: task.projectId,
      actor: system,
      eventKind: "delivery_completion_not_applied",
      payload: { runId, reason: decision.reason },
    });

    if (activityId) {
      await fanoutToSubscribers(tx, {
        taskId,
        projectId: task.projectId,
        eventKind: "delivery_completion_not_applied",
        sourceRef: { kind: "delivery_refusal", taskId, runId, activityId },
        excludeActor: system,
      });
    }
    log.warn(
      { taskId, runId, reason: decision.reason },
      "[taskCompletion] automatic completion refused",
    );
  } else {
    log.debug(
      { taskId, runId, reason: decision.reason },
      "[taskCompletion] skipped",
    );
  }

  return decision;
}

export async function completeTask(
  taskId: string,
  projectId: string,
  input: CompleteTaskInput,
  db?: Db,
): Promise<CompleteTaskResult> {
  const database = db ?? getDb();

  return database.transaction((tx: Db) =>
    completeTaskInTransaction(taskId, projectId, input, tx),
  );
}
