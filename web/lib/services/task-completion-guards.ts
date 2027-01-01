import "server-only";

import type { TaskStatus } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { NonCodeResultAcceptance } from "@/lib/run-results/retained-result-digest";
import type { SocialActor } from "@/lib/social/activity";
import type {
  TaskCompletionNewestResult,
  TaskCompletionRunEvidence,
} from "@/lib/tasks/completion-evidence";

import { and, desc, eq, sql } from "drizzle-orm";
import pino from "pino";

import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import {
  artifactInstances,
  runResults,
  runs,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { verifyAgentTaskNonArtifactEvidenceForViewer } from "@/lib/run-results/agent-task-evidence";
import {
  computeBoundResultArtifactSetToken,
  computeRetainedResultDigest,
  extractRequiredResultArtifactRefs,
  nonCodeResultAcceptanceSchema,
} from "@/lib/run-results/retained-result-digest";
import { recordTaskActivity } from "@/lib/social/activity";
import { cancelClarificationsForCompletedTasks } from "@/lib/tasks/clarification-requests";
import {
  evaluateAgentTaskResultEvidence,
  ownsTaskTargetRevision,
  taskCompletionEvidence,
} from "@/lib/tasks/completion-evidence";
import { lockTaskLaunchProject } from "@/lib/tasks/launch-locks";
import {
  acceptedCorrectionSql,
  findCompetingOrdinaryReservation,
  primaryAttemptOrder,
  primaryExecutionFilterSql,
} from "@/lib/tasks/primary-execution";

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

export type LockedTaskRow = {
  id: string;
  projectId: string;
  status: TaskStatus;
  revision: number;
  targetRevision: number;
};

export type NewestPrimaryRunRow = TaskCompletionRunEvidence & {
  supersededByCorrection: boolean;
};

export async function authorizeAndLockCompletionProject(
  tx: Db,
  taskId: string,
  projectId: string,
  input: CompleteTaskInput,
): Promise<void> {
  // Hold the current actor, project and membership until the task write commits.
  // Always lock projects BEFORE the task reservation to match canonical lock order.
  if (input.actor.type === "user") {
    if (
      !input.actor.id ||
      !(await lockProjectWriteGrant(
        tx,
        projectId,
        input.actor.id,
        input.nonCodeAcceptance ? ["editTask", "readRepoFiles"] : ["editTask"],
      ))
    ) {
      log.warn(
        { projectId, taskId, userId: input.actor.id },
        "task completion grant unavailable",
      );
      throw new MaisterError(
        "UNAUTHORIZED",
        "Task completion requires current project access",
      );
    }
  } else {
    await lockTaskLaunchProject(tx, projectId);
  }
}

export async function lockTask(
  tx: Db,
  taskId: string,
  projectId?: string,
): Promise<LockedTaskRow> {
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
export async function loadNewestPrimaryRun(
  tx: Db,
  taskId: string,
  projectId: string,
): Promise<NewestPrimaryRunRow | undefined> {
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
        primaryExecutionFilterSql(),
      ),
    )
    .orderBy(...primaryAttemptOrder)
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

export async function markTaskDone(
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

export function assertTaskCompletablePreconditions(
  task: LockedTaskRow,
  input: CompleteTaskInput,
): void {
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
}

export async function assertLatestPrimaryRunNotBlocked(
  tx: Db,
  task: LockedTaskRow,
  latest: NewestPrimaryRunRow | undefined,
): Promise<void> {
  const { id: taskId, projectId } = task;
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
    log.warn(
      { taskId, projectId, runId: latest.id },
      "accepted correction supersedes completion evidence",
    );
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
}

async function verifyBoundNonCodeArtifacts(
  tx: Db,
  taskId: string,
  projectId: string,
  runId: string,
  newestValue: unknown,
  acceptance: NonCodeResultAcceptance,
): Promise<void> {
  const artifacts = await tx
    .select({
      id: artifactInstances.id,
      kind: artifactInstances.kind,
      validity: artifactInstances.validity,
      hash: artifactInstances.hash,
      locator: artifactInstances.locator,
    })
    .from(artifactInstances)
    .where(eq(artifactInstances.runId, runId))
    .for("share");
  const requiredArtifactRefs = extractRequiredResultArtifactRefs(newestValue);
  const boundArtifacts = computeBoundResultArtifactSetToken(
    requiredArtifactRefs,
    artifacts,
  );

  if (!boundArtifacts.ok) {
    log.warn(
      {
        taskId,
        projectId,
        runId,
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
          runId,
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
          runId,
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
            runId,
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
        runId,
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
          runId,
          artifactVersion: acceptance.artifactVersion,
        },
      },
    );
  }
}

export async function verifyNonCodeReportAcceptance(
  tx: Db,
  task: LockedTaskRow,
  latest: NewestPrimaryRunRow,
  input: CompleteTaskInput,
): Promise<
  Readonly<{
    actorUserId: string;
    acceptance: NonCodeResultAcceptance;
    newest: TaskCompletionNewestResult;
    computedDigest: string;
  }>
> {
  const { id: taskId, projectId } = task;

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

  await verifyBoundNonCodeArtifacts(
    tx,
    taskId,
    projectId,
    latest.id,
    newest.value,
    acceptance,
  );

  await verifyAgentTaskNonArtifactEvidenceForViewer(tx, {
    runId: latest.id,
    projectId,
    resultValue: newest.value,
    viewerUserId: input.actor.id,
  });

  return {
    actorUserId: input.actor.id,
    acceptance,
    newest,
    computedDigest,
  };
}

export function assertCodeDeliveryCompletionEvidence(
  task: LockedTaskRow,
  latest: NewestPrimaryRunRow | undefined,
  input: CompleteTaskInput,
): { runId: string } {
  const { id: taskId, projectId } = task;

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

  return { runId: evidence.runId };
}
