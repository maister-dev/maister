import "server-only";

import type { TaskStatus } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { SocialActor } from "@/lib/social/activity";
import type { NonCodeResultAcceptance } from "@/lib/run-results/retained-result-digest";

import { and, desc, eq, sql } from "drizzle-orm";
import pino from "pino";

import { requireProjectActionForUser } from "@/lib/authz";
import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { artifactInstances, runResults, runs, tasks, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { verifyAgentTaskNonArtifactEvidenceForViewer } from "@/lib/run-results/agent-task-evidence";
import {
  computeBoundResultArtifactSetToken,
  computeRetainedResultDigest,
  extractRequiredResultArtifactRefs,
  nonCodeResultAcceptanceSchema,
} from "@/lib/run-results/retained-result-digest";
import {
  insertTaskActivityOnce,
  recordTaskActivity,
} from "@/lib/social/activity";
import { fanoutToSubscribers } from "@/lib/social/inbox";
import { cancelClarificationsForCompletedTasks } from "@/lib/tasks/clarification-requests";
import {
  evaluateAgentTaskResultEvidence,
  evaluateMergeCompletion,
  isNonCodeReportRunEvidence,
  ownsTaskTargetRevision,
  taskCompletionEvidence,
  type MergeCompletionDecision,
  type TaskCompletionNewestResult,
  type TaskCompletionRunEvidence,
} from "@/lib/tasks/completion-evidence";
import { lockTaskLaunchReservation } from "@/lib/tasks/launch-locks";
import { acceptedCorrectionSql, findCompetingOrdinaryReservation } from "@/lib/tasks/primary-execution";

const log = pino({
  name: "service-task-completion",
  level: process.env.LOG_LEVEL ?? "info",
});

export type CompleteTaskInput = {
  expectedRevision?: number;
  actor: SocialActor;
  /**
   * ADR-255 (P7/DAD-09): explicit human acceptance payload bound to the exact
   * latest primary Run, target revision, retained result revision/SHA-256, and
   * optional artifact version for frozen `non_code_report` obligations.
   */
  nonCodeAcceptance?: NonCodeResultAcceptance;
  /**
   * True for session-authenticated human browser calls (default); external/MCP
   * routes pass `false` so new non-code acceptance remains session-only.
   */
  sessionConfirmed?: boolean;
};

export type CompleteTaskResult = {
  taskId: string;
  status: "Done";
  revision: number;
  runId: string | null;
  alreadyDone: boolean;
};

async function lockTask(
  tx: Db,
  taskId: string,
  projectId?: string,
): Promise<{
  id: string;
  projectId: string;
  status: TaskStatus;
  revision: number;
  targetRevision: number;
}> {
  const taskRows = await tx
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      status: tasks.status,
      revision: tasks.revision,
      targetRevision: tasks.targetRevision,
    })
    .from(tasks)
    .where(
      projectId
        ? and(eq(tasks.id, taskId), eq(tasks.projectId, projectId))
        : eq(tasks.id, taskId),
    )
    .for("update");
  const task = taskRows[0];

  if (!task) {
    throw new MaisterError("PRECONDITION", `task not found: ${taskId}`);
  }

  return task;
}

// Read only AFTER the reservation + task locks: a concurrent launch either
// committed first (and is the newest primary Run here) or is parked behind the lock.
async function loadNewestPrimaryRun(
  tx: Db,
  taskId: string,
  projectId: string,
): Promise<(TaskCompletionRunEvidence & { supersededByCorrection: boolean }) | undefined> {
  const latestRows = await tx
    .select({
      id: runs.id,
      status: runs.status,
      runKind: runs.runKind,
      agentWorkspace: runs.agentWorkspace,
      executionRole: runs.executionRole,
      taskLaunchIntentId: runs.taskLaunchIntentId,
      supersededByCorrection: acceptedCorrectionSql(),
      executionWitness: runs.executionWitness,
      deliveryPolicySnapshot: runs.deliveryPolicySnapshot,
      resultContract: runs.resultContract,
      promotionMode: workspaces.promotionMode,
      promotionState: workspaces.promotionState,
      prState: workspaces.prState,
    })
    .from(runs)
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .where(
      and(
        eq(runs.taskId, taskId),
        eq(runs.projectId, projectId),
        sql`((${runs.executionRole} = 'primary' AND ${runs.primaryAttemptNumber} IS NOT NULL) OR (${runs.executionRole} IS NULL AND ${runs.runKind} = 'flow'))`,
      ),
    )
    .orderBy(
      sql`CASE WHEN ${runs.executionRole} = 'primary' AND ${runs.primaryAttemptNumber} IS NOT NULL THEN 0 ELSE 1 END`,
      desc(runs.primaryAttemptNumber),
      desc(runs.startedAt),
      desc(runs.id),
    )
    .limit(1);

  const latest = latestRows[0];

  if (!latest) return undefined;

  let newestResult: TaskCompletionNewestResult | null = null;

  if (latest.resultContract?.kind === "agent_task") {
    const [resultRow] = await tx
      .select({
        revision: runResults.revision,
        validity: runResults.validity,
        schemaSha256: runResults.schemaSha256,
        value: runResults.value,
      })
      .from(runResults)
      .where(eq(runResults.runId, latest.id))
      .orderBy(desc(runResults.revision))
      .limit(1)
      .for("share");

    newestResult = resultRow ?? null;
  }

  return { ...latest, newestResult };
}

async function markTaskDone(
  tx: Db,
  task: { id: string; projectId: string; status: TaskStatus },
  actor: SocialActor,
  payload: Record<string, unknown>,
): Promise<number> {
  const [updated] = await tx
    .update(tasks)
    .set({
      status: "Done",
      revision: sql`${tasks.revision} + 1`,
      queuePaused: false,
      queueClaimedAt: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(tasks.id, task.id),
        eq(tasks.projectId, task.projectId),
        eq(tasks.status, task.status),
      ),
    )
    .returning({ revision: tasks.revision });

  if (!updated) {
    throw new MaisterError(
      "CONFLICT",
      "task changed while it was being completed",
    );
  }

  await recordTaskActivity(tx, {
    taskId: task.id,
    projectId: task.projectId,
    actor,
    eventKind: "task_completed",
    payload,
  });
  await cancelClarificationsForCompletedTasks(tx, [task.id]);

  return updated.revision;
}

/**
 * Complete a task only after its newest flow run has terminal delivery evidence.
 *
 * A run reaching Done is not sufficient: result-only runs have no promoted
 * changes, while pull-request delivery is not complete until the provider has
 * observed the PR as merged. The task row is locked before evidence is read so
 * a concurrent launch either lands first (and becomes the newest run) or hits
 * the terminal-state fence in launchRunStaged.
 */
export async function completeTaskInTransaction(
  taskId: string,
  projectId: string,
  input: CompleteTaskInput,
  tx: Db,
): Promise<CompleteTaskResult> {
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

  if (task.status === "Abandoned") {
    throw new MaisterError(
      "PRECONDITION",
      "an abandoned task cannot be completed",
    );
  }

  if (
    input.expectedRevision !== undefined &&
    input.expectedRevision !== task.revision
  ) {
    throw new MaisterError(
      "CONFLICT",
      "task has changed; reload before completing",
      {
        details: {
          reason: "stale_revision",
          actualRevision: task.revision,
        },
      },
    );
  }

  const latest = await loadNewestPrimaryRun(tx, taskId, projectId);
  const competing = await findCompetingOrdinaryReservation(
    tx,
    taskId,
    latest?.taskLaunchIntentId ?? null,
  );

  if (competing) {
    log.warn(
      {
        taskId,
        projectId,
        runId: latest?.id ?? null,
        competingKind: competing.kind,
        competingId: competing.id,
        competingRunId: competing.runId,
      },
      "task completion refused: competing ordinary execution reservation is active",
    );
    throw new MaisterError(
      "CONFLICT",
      "A newer execution attempt has already been reserved for this task",
      {
        details: {
          reason: "competing_reservation",
          competingKind: competing.kind,
          competingId: competing.id,
          competingRunId: competing.runId,
        },
      },
    );
  }

  if (latest?.supersededByCorrection) {
    log.warn({ taskId, projectId, runId: latest.id }, "[FIX:B06] accepted correction supersedes completion evidence");
    throw new MaisterError(
      "CONFLICT",
      "A correction attempt superseded this result. Launch a new attempt to complete the task.",
      { details: { reason: "superseded_by_newer_attempt", runId: latest.id } },
    );
  }

  if (latest && !ownsTaskTargetRevision(latest, task.targetRevision)) {
    log.warn(
      {
        taskId,
        projectId,
        runId: latest.id,
        runTargetRevision: latest.executionWitness?.targetRevision ?? null,
        taskTargetRevision: task.targetRevision,
      },
      "task completion refused: run targetRevision does not match current task targetRevision",
    );
    throw new MaisterError(
      "CONFLICT",
      "Task execution target changed after this run was launched",
      {
        details: {
          reason: "target_revision_changed",
          runId: latest.id,
          runTargetRevision: latest.executionWitness?.targetRevision ?? null,
          expectedTargetRevision: task.targetRevision,
        },
      },
    );
  }

  if (latest && isNonCodeReportRunEvidence(latest)) {
    if (input.actor.type !== "user" || !input.actor.id) {
      log.warn(
        { taskId, projectId, runId: latest.id, actorType: input.actor.type },
        "non-code report completion refused: human acceptance required",
      );
      throw new MaisterError(
        "UNAUTHORIZED",
        "Non-code task reports require explicit human acceptance",
        { details: { reason: "human_acceptance_required", runId: latest.id } },
      );
    }

    if (input.sessionConfirmed === false) {
      log.warn(
        { taskId, projectId, runId: latest.id, userId: input.actor.id },
        "non-code report completion refused: session confirmation required",
      );
      throw new MaisterError(
        "PRECONDITION",
        "Non-code report acceptance requires an authenticated session review",
        {
          details: {
            reason: "non_code_acceptance_requires_session",
            runId: latest.id,
          },
        },
      );
    }

    if (!input.nonCodeAcceptance) {
      log.warn(
        { taskId, projectId, runId: latest.id },
        "non-code report completion refused: acceptance evidence binding missing",
      );
      throw new MaisterError(
        "PRECONDITION",
        "Non-code report tasks require explicit acceptance bound to the reviewed result revision",
        {
          details: {
            reason: "non_code_acceptance_required",
            runId: latest.id,
            targetRevision: task.targetRevision,
            resultRevision: latest.newestResult?.revision ?? null,
          },
        },
      );
    }

    const parsedAcceptance = nonCodeResultAcceptanceSchema.safeParse(
      input.nonCodeAcceptance,
    );

    if (!parsedAcceptance.success) {
      throw new MaisterError(
        "CONFIG",
        "Invalid non-code result acceptance payload",
        { details: { reason: "invalid_non_code_acceptance" } },
      );
    }

    const acceptance = parsedAcceptance.data;

    // Live editTask + evidence read rights + knowledge disclosure check (DAD-09 / EDGE-DAD-03).
    await requireProjectActionForUser(
      input.actor.id,
      projectId,
      "editTask",
      tx,
    );
    await requireProjectActionForUser(
      input.actor.id,
      projectId,
      "readRepoFiles",
      tx,
    );
    try {
      await authorizeRunKnowledgeDisclosure(
        tx,
        { kind: "user", userId: input.actor.id },
        latest.id,
      );
    } catch (error) {
      if (isMaisterError(error) && error.code === "UNAUTHORIZED") {
        throw error;
      }
      log.warn(
        { taskId, projectId, runId: latest.id, userId: input.actor.id },
        "non-code report acceptance refused: evidence inaccessible or redacted",
      );
      throw new MaisterError(
        "UNAUTHORIZED",
        "Reviewed report evidence is inaccessible or redacted for this user",
        { details: { reason: "evidence_inaccessible", runId: latest.id } },
      );
    }

    if (latest.status !== "Done") {
      throw new MaisterError(
        "PRECONDITION",
        `latest primary run is not Done (got ${latest.status})`,
        {
          details: {
            reason: "run_not_done",
            runId: latest.id,
            runStatus: latest.status,
          },
        },
      );
    }

    if (
      acceptance.runId !== latest.id ||
      acceptance.targetRevision !== task.targetRevision
    ) {
      log.warn(
        {
          taskId,
          projectId,
          expectedRunId: acceptance.runId,
          actualRunId: latest.id,
          expectedTargetRevision: acceptance.targetRevision,
          actualTargetRevision: task.targetRevision,
        },
        "non-code report acceptance refused: task target or primary run changed",
      );
      throw new MaisterError(
        "CONFLICT",
        "The reviewed task target or primary run changed before acceptance",
        {
          details: {
            reason: "evidence_changed",
            actualRunId: latest.id,
            actualTargetRevision: task.targetRevision,
          },
        },
      );
    }

    const newest = latest.newestResult ?? null;

    if (!newest) {
      throw new MaisterError(
        "PRECONDITION",
        "assigned agent run has no valid task result",
        { details: { reason: "result_missing", runId: latest.id } },
      );
    }

    if (acceptance.resultRevision !== newest.revision) {
      log.warn(
        {
          taskId,
          projectId,
          runId: latest.id,
          expectedResultRevision: acceptance.resultRevision,
          actualResultRevision: newest.revision,
        },
        "non-code report acceptance refused: result revision changed",
      );
      throw new MaisterError(
        "CONFLICT",
        "The retained task result changed after review; reload before accepting",
        {
          details: {
            reason: "evidence_changed",
            runId: latest.id,
            actualResultRevision: newest.revision,
          },
        },
      );
    }

    const resultCheck = evaluateAgentTaskResultEvidence(latest);

    if (!resultCheck.ok) {
      log.warn(
        { taskId, projectId, reason: resultCheck.reason, ...resultCheck.details },
        "non-code report acceptance refused: result invalid or incomplete",
      );
      throw new MaisterError("PRECONDITION", resultCheck.message, {
        details: { reason: resultCheck.reason, ...resultCheck.details },
      });
    }

    const computedDigest = computeRetainedResultDigest({
      runId: latest.id,
      revision: newest.revision,
      schemaSha256: newest.schemaSha256,
      value: newest.value,
    });

    if (acceptance.resultSha256 !== computedDigest) {
      log.warn(
        { taskId, projectId, runId: latest.id, revision: newest.revision },
        "non-code report acceptance refused: retained result digest mismatch",
      );
      throw new MaisterError(
        "CONFLICT",
        "The retained task result digest changed after review",
        {
          details: {
            reason: "evidence_changed",
            runId: latest.id,
            resultRevision: newest.revision,
          },
        },
      );
    }

    const artifacts = await tx
      .select({
        id: artifactInstances.id,
        kind: artifactInstances.kind,
        validity: artifactInstances.validity,
        hash: artifactInstances.hash,
        locator: artifactInstances.locator,
      })
      .from(artifactInstances)
      .where(eq(artifactInstances.runId, latest.id))
      .for("share");
    const requiredArtifactRefs = extractRequiredResultArtifactRefs(
      newest.value,
    );
    const boundArtifacts = computeBoundResultArtifactSetToken(
      requiredArtifactRefs,
      artifacts,
    );

    if (!boundArtifacts.ok) {
      log.warn(
        {
          taskId,
          projectId,
          runId: latest.id,
          artifactId: boundArtifacts.artifactId,
          reason: boundArtifacts.reason,
        },
        "non-code report acceptance refused: required retained artifact withdrawn or mismatched",
      );
      throw new MaisterError(
        "CONFLICT",
        "The reviewed retained artifact was withdrawn or changed before acceptance",
        {
          details: {
            reason: "evidence_changed",
            runId: latest.id,
            artifactId: boundArtifacts.artifactId,
            evidenceReason: boundArtifacts.reason,
          },
        },
      );
    }

    if (boundArtifacts.required) {
      if (
        !acceptance.artifactVersion ||
        acceptance.artifactVersion !== boundArtifacts.token
      ) {
        log.warn(
          {
            taskId,
            projectId,
            runId: latest.id,
            expectedArtifactVersion: boundArtifacts.token,
            providedArtifactVersion: acceptance.artifactVersion ?? null,
          },
          "non-code report acceptance refused: artifact version missing or does not match bound evidence set",
        );
        throw new MaisterError(
          "CONFLICT",
          "The reviewed retained artifact version is missing or no longer matches the current report evidence",
          {
            details: {
              reason: "evidence_changed",
              runId: latest.id,
              artifactVersion: acceptance.artifactVersion ?? null,
            },
          },
        );
      }
    } else if (
      acceptance.artifactVersion !== undefined &&
      acceptance.artifactVersion !== null
    ) {
      log.warn(
        {
          taskId,
          projectId,
          runId: latest.id,
          providedArtifactVersion: acceptance.artifactVersion,
        },
        "non-code report acceptance refused: unexpected artifact version for artifactless report",
      );
      throw new MaisterError(
        "CONFLICT",
        "The reviewed retained artifact no longer exists on this report",
        {
          details: {
            reason: "evidence_changed",
            runId: latest.id,
            artifactVersion: acceptance.artifactVersion,
          },
        },
      );
    }

    await verifyAgentTaskNonArtifactEvidenceForViewer(tx, {
      runId: latest.id,
      projectId,
      resultValue: newest.value,
      viewerUserId: input.actor.id,
    });

    const acceptedAt = new Date().toISOString();
    const revision = await markTaskDone(tx, task, input.actor, {
      runId: latest.id,
      cause: "non_code_acceptance",
      decision: "accepted",
      acceptedAt,
      actorUserId: input.actor.id,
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
        actorUserId: input.actor.id,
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

  if (input.nonCodeAcceptance !== undefined) {
    log.warn(
      { taskId, projectId, runId: latest?.id ?? null },
      "non-code acceptance refused on code-obligated task",
    );
    throw new MaisterError(
      "PRECONDITION",
      "This task carries a frozen code-delivery obligation and cannot be closed via non-code acceptance",
      {
        details: {
          reason: "code_delivery_required",
          runId: latest?.id ?? null,
        },
      },
    );
  }

  const evidence = taskCompletionEvidence(latest);

  if (!evidence.ok) {
    log.warn(
      { taskId, projectId, reason: evidence.reason, ...evidence.details },
      "task completion refused: delivery or result evidence incomplete",
    );
    throw new MaisterError("PRECONDITION", evidence.message, {
      details: {
        reason: evidence.reason,
        ...evidence.details,
      },
    });
  }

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
  const newest = (await loadNewestPrimaryRun(tx, taskId, task.projectId)) ?? null;
  const competing = await findCompetingOrdinaryReservation(
    tx,
    taskId,
    newest?.taskLaunchIntentId ?? null,
  );
  const decision = evaluateMergeCompletion({
    taskStatus: task.status,
    taskTargetRevision: task.targetRevision,
    hasCompetingReservation: competing !== null || newest?.supersededByCorrection === true,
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
