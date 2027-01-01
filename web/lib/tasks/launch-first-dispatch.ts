import "server-only";

import { prepareTaskAgentFiles } from "./launch-agent-files";
import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchDispatchReceipt } from "./launch-types";

import { and, desc, eq, sql } from "drizzle-orm";
import pino from "pino";

import { isOperationalHostBaselineV3 } from "@/lib/agents/operational-baseline";
import { isAutomaticTaskLaunchDrain } from "./launch-capacity";
import {
  assertFrozenTaskAgentCurrent,
  assertFrozenTaskAgentRepository,
  assertBoundAddressedTaskAgentWorkspace,
  taskAgentPreparationWorkspace,
} from "./launch-agent-execution";
import {
  assertFrozenTaskLaunchCurrent,
  assertFrozenTaskLaunchRepository,
  assertTaskLaunchBoundWorkspace,
} from "./launch-execution";
import { lockTaskLaunchExecutionParent } from "./launch-parent-admission";
import { lockTaskLaunchReservation } from "./launch-locks";
import { launchRefusal } from "@/lib/tasks/launch-refusal";
import { emitTaskLaunchChanged } from "./launch-events";

import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-prep-predicates";
import { retryDigest } from "@/lib/agents/retry-digest";
import { preparePackageDeliveryCapture } from "@/lib/capabilities/capture-package-delivery";
import { agentPreparationResourceId } from "@/lib/agents/preparation-resource";
import {
  runs,
  projects,
  workspaces,
  agentProjectLinks,
  taskLaunchIntents,
  executionAssignments,
  tasks,
  agentPreparationOperations,
} from "@/lib/db/schema";

const log = pino({
  name: "task-launch-first-dispatch",
  level: process.env.LOG_LEVEL ?? "info",
});

export type PreparedTaskLaunchDispatch = Readonly<{
  intentId: string;
  taskId: string;
  projectId: string;
  basis: "manual" | "automatic" | "execution_child";
  ownsCapacity: boolean;
  automaticDrain: boolean;
  lockPrerequisites: (tx: Db) => Promise<void>;
  apply: (tx: Db) => Promise<void>;
  releaseCapacity: (tx: Db, reason?: string) => Promise<void>;
}>;

/** Lock project before runs in canonical order (projects -> runs -> tasks -> agent_project_links). */
async function lockDispatchProject(
  tx: Db,
  intent: typeof taskLaunchIntents.$inferSelect,
): Promise<void> {
  const { executionWitness: witness } = intent;

  if (witness?.targetKind === "agent" && witness.attachmentId) {
    await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, intent.projectId))
      .for("share");
  }
}

/** Keep link opt-outs serialized with the final task check and receipt in canonical lock order (tasks -> agent_project_links). */
async function lockDispatchTask(
  tx: Db,
  intent: typeof taskLaunchIntents.$inferSelect,
): Promise<void> {
  await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(eq(tasks.id, intent.taskId), eq(tasks.projectId, intent.projectId)),
    )
    .for("update");

  const { executionWitness: witness } = intent;

  if (witness?.targetKind === "agent" && witness.attachmentId) {
    await tx
      .select({ id: agentProjectLinks.id })
      .from(agentProjectLinks)
      .where(
        and(
          eq(agentProjectLinks.projectId, intent.projectId),
          eq(agentProjectLinks.id, witness.attachmentId),
        ),
      )
      .for("share");
  }
}

/** Repository probing precedes the short atomic dispatch transaction. */
export async function prepareTaskLaunchFirstDispatch(
  db: Db,
  runId: string,
): Promise<PreparedTaskLaunchDispatch | null> {
  const [run] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.id, runId), workspacePreparationReadySql(sql`runs.id`)));

  if (!run?.taskLaunchIntentId) return null;
  const [intent] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, run.taskLaunchIntentId));

  if (
    !intent ||
    intent.originalRunId !== run.id ||
    intent.runId !== run.id ||
    intent.taskId !== run.taskId ||
    intent.projectId !== run.projectId ||
    retryDigest(run.executionWitness ?? null) !==
      retryDigest(intent.executionWitness ?? null) ||
    (intent.executionWitness?.role === "primary" &&
      (run.executionRole !== "primary" ||
        run.primaryAttemptNumber !==
          intent.preparationIdentity?.taskAttemptNumber))
  )
    throw launchRefusal("launch_worker_fenced");
  if (intent.dispatchCommittedAt) {
    if (!intent.dispatchReceipt)
      throw launchRefusal("launch_input_snapshot_incomplete", "PRECONDITION");

    return null;
  }
  if (intent.state !== "run_bound")
    throw launchRefusal(intent.reason ?? "launch_state_changed");
  if (run.taskAdmissionCheckedAt)
    throw launchRefusal("launch_input_snapshot_incomplete", "PRECONDITION");
  const agent = intent.settingsSnapshot.kind === "agent";
  const packageDelivery = preparePackageDeliveryCapture();
  const agentFiles = prepareTaskAgentFiles();
  const validateCurrent = agent
    ? (tx: Db, current: typeof taskLaunchIntents.$inferSelect) =>
        assertFrozenTaskAgentCurrent(tx, current, agentFiles.recheck)
    : (tx: Db, current: typeof taskLaunchIntents.$inferSelect) =>
        assertFrozenTaskLaunchCurrent(tx, current, packageDelivery.recheck);

  if (agent) await assertFrozenTaskAgentCurrent(db, intent, agentFiles.prepare);
  // Agent Running admits infrastructure preparation, whose physical owner
  // verifies repository integrity at commitTaskAgentLaunchFirstDispatch.
  // A scheduler-side probe here would race that owner's materialization.
  if (!agent) {
    await assertFrozenTaskLaunchCurrent(db, intent, packageDelivery.prepare);
    await assertFrozenTaskLaunchRepository(db, intent);
    await assertTaskLaunchBoundWorkspace(db, intent);
  }
  const [assignment] = await db
    .select()
    .from(executionAssignments)
    .where(
      and(
        eq(executionAssignments.runId, run.id),
        eq(executionAssignments.state, "active"),
      ),
    )
    .orderBy(desc(executionAssignments.epoch))
    .limit(1);

  if (!assignment)
    throw launchRefusal("launch_assignment_unavailable", "PRECONDITION");
  const lockPrerequisites = async (tx: Db): Promise<void> => {
    await lockTaskLaunchExecutionParent(tx, intent);
    await lockTaskLaunchReservation(tx, intent.taskId);
    await lockDispatchProject(tx, intent);
  };

  const lockCurrent = async (
    tx: Db,
  ): Promise<{
    run: typeof runs.$inferSelect;
    assignment: typeof executionAssignments.$inferSelect;
    intent: typeof taskLaunchIntents.$inferSelect;
  }> => {
    await lockPrerequisites(tx);
    const [currentRun] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const [currentAssignment] = await tx
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.id, assignment.id))
      .for("update");
    const [current] = await tx
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, intent.id))
      .for("update");

    if (
      !currentRun ||
      currentRun.taskLaunchIntentId !== intent.id ||
      !["Pending", "Running"].includes(currentRun.status) ||
      !currentAssignment ||
      currentRun.executionAssignmentId !== currentAssignment.id ||
      currentAssignment.state !== "active" ||
      currentAssignment.epoch !== assignment.epoch ||
      current?.state !== "run_bound" ||
      current.runId !== runId
    )
      throw launchRefusal("launch_worker_fenced");
    await lockDispatchTask(tx, current);

    return { run: currentRun, assignment: currentAssignment, intent: current };
  };

  return {
    intentId: intent.id,
    taskId: intent.taskId,
    projectId: intent.projectId,
    basis: intent.basis.kind,
    ownsCapacity: intent.preparationIdentity !== null,
    automaticDrain: isAutomaticTaskLaunchDrain(intent),
    lockPrerequisites,
    releaseCapacity: async (tx, reason = "launch_capacity_wait") => {
      const current = await lockCurrent(tx);

      if (current.intent.dispatchCommittedAt) return;
      if (current.run.status !== "Pending")
        throw launchRefusal("launch_worker_fenced");
      const modelEffects = await tx.execute(
        sql`SELECT 1 FROM execution_commands WHERE run_id=${runId} AND kind IN ('session.create','session.prompt') LIMIT 1`,
      );

      if (modelEffects.rows.length) throw launchRefusal("launch_worker_fenced");
      await validateCurrent(tx, current.intent);
      const [queued] = await tx
        .update(taskLaunchIntents)
        .set({
          state: "queued",
          stateVersion: current.intent.stateVersion + 1,
          reason,
          dueAt: sql`clock_timestamp()+interval '1 second'`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(eq(taskLaunchIntents.id, current.intent.id))
        .returning();

      await emitTaskLaunchChanged(tx, queued, { type: "system", id: null });
      log.info(
        {
          intentId: current.intent.id,
          runId,
          taskId: current.intent.taskId,
          agentLinkId: current.intent.agentLinkId,
          reason,
        },
        "released bound task launch preparation slot",
      );
    },
    apply: async (tx) => {
      const current = await lockCurrent(tx);

      if (current.intent.dispatchCommittedAt) return;
      await validateCurrent(tx, current.intent);
      // Agent Running admits infrastructure preparation; its owned generation
      // commits first dispatch immediately before create/prompt.
      if (agent) return;
      await recordFirstDispatch(tx, current.intent, current.assignment);
    },
  };
}

/** Commit the first addressed Agent dispatch against its sealed workspace and assignment. */
export async function commitAddressedTaskAgentLaunchFirstDispatch(
  db: Db,
  input: Readonly<{ runId: string; assignmentId: string; intentId: string }>,
): Promise<void> {
  const [accepted] = await db.select().from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, input.intentId));
  if (!accepted || accepted.runId !== input.runId)
    throw launchRefusal("launch_worker_fenced");
  const agentFiles = prepareTaskAgentFiles();
  if (!accepted.dispatchCommittedAt) {
    await assertFrozenTaskAgentCurrent(db, accepted, agentFiles.prepare);
    await assertFrozenTaskAgentRepository(db, accepted);
  }

  await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    if (!accepted.dispatchCommittedAt)
      await lockTaskLaunchExecutionParent(tx, accepted);
    await lockTaskLaunchReservation(tx, accepted.taskId);
    if (!accepted.dispatchCommittedAt)
      await lockDispatchProject(tx, accepted);
    // Promotion hold locks this workspace first. Keep its generation stable
    // until the bound workspace and assignment are checked together below.
    await tx.select({ id: workspaces.id }).from(workspaces)
      .where(and(eq(workspaces.runId, input.runId), eq(workspaces.projectId, accepted.projectId)))
      .for("share");
    const [run] = await tx.select().from(runs)
      .where(eq(runs.id, input.runId)).for("update");
    const [assignment] = await tx.select().from(executionAssignments)
      .where(eq(executionAssignments.id, input.assignmentId)).for("update");
    const [intent] = await tx.select().from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.id)).for("update");
    if (
      run?.status !== "Running" ||
      run.taskLaunchIntentId !== accepted.id ||
      run.executionAssignmentId !== input.assignmentId ||
      !assignment ||
      assignment.runId !== run.id ||
      assignment.state !== "active" ||
      !intent ||
      intent.state !== "run_bound" ||
      intent.runId !== run.id ||
      intent.originalRunId !== run.id
    )
      throw launchRefusal("launch_worker_fenced");
    const workspace = await assertBoundAddressedTaskAgentWorkspace(tx, intent, assignment.id);
    const handle = assignment.executionWorkspaceId;
    if (
      !handle ||
      (workspace.rootWorkspaceId === null && workspace.executionWorkspaceId !== handle) ||
      !workspace.workspaceGeneration ||
      assignment.addressedStopRequestedAt
    )
      throw launchRefusal("launch_agent_preparation_incomplete", "PRECONDITION");
    if (intent.dispatchCommittedAt) {
      if (!intent.dispatchReceipt)
        throw launchRefusal("launch_input_snapshot_incomplete", "PRECONDITION");
      return;
    }
    if (!workspace.workspaceMaterializationGeneration)
      throw launchRefusal("launch_agent_preparation_incomplete", "PRECONDITION");
    await lockDispatchTask(tx, intent);
    await assertFrozenTaskAgentCurrent(tx, intent, agentFiles.recheck);
    await assertNoPriorAgentEffects(tx, run.id);
    await recordFirstDispatch(tx, intent, assignment, {
      addressedPreparation: {
        workspaceId: workspace.id,
        handle,
        generation: workspace.workspaceGeneration,
        materializationGeneration: workspace.workspaceMaterializationGeneration,
      },
    });
  });
}

/** Commits the first agent model effect only after the current owned generation is materialized. */
export async function commitTaskAgentLaunchFirstDispatch(
  db: Db,
  input: Readonly<{
    runId: string;
    assignmentId: string;
    preparationId: string;
  }>,
): Promise<void> {
  const [initial] = await db
    .select()
    .from(runs)
    .where(eq(runs.id, input.runId));

  if (!initial?.taskLaunchIntentId || !initial.taskId || !initial.projectId)
    throw launchRefusal("launch_worker_fenced");
  const [accepted] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, initial.taskLaunchIntentId));

  if (
    !accepted ||
    accepted.runId !== initial.id ||
    accepted.settingsSnapshot.kind !== "agent"
  )
    throw launchRefusal("launch_worker_fenced");
  const agentFiles = prepareTaskAgentFiles();
  if (!accepted.dispatchCommittedAt) {
    await assertFrozenTaskAgentCurrent(db, accepted, agentFiles.prepare);
    await assertFrozenTaskAgentRepository(db, accepted);
  }
  const physicalResourceId = await agentPreparationResourceId(
    await taskAgentPreparationWorkspace(db, initial),
  );

  await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    if (!accepted.dispatchCommittedAt)
      await lockTaskLaunchExecutionParent(tx, accepted);
    await lockTaskLaunchReservation(tx, accepted.taskId);
    if (!accepted.dispatchCommittedAt)
      await lockDispatchProject(tx, accepted);
    const [run] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, input.runId))
      .for("update");
    const [assignment] = await tx
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.id, input.assignmentId))
      .for("update");
    const [operation] = await tx
      .select()
      .from(agentPreparationOperations)
      .where(eq(agentPreparationOperations.id, input.preparationId))
      .for("update");
    const [intent] = await tx
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.id))
      .for("update");

    if (
      !run ||
      !["Running", "NeedsInput"].includes(run.status) ||
      run.taskLaunchIntentId !== accepted.id ||
      run.executionAssignmentId !== input.assignmentId ||
      !assignment ||
      assignment.runId !== run.id ||
      assignment.state !== "active" ||
      !operation ||
      operation.runId !== run.id ||
      operation.assignmentId !== assignment.id ||
      operation.assignmentEpoch !== assignment.epoch ||
      !intent ||
      intent.state !== "run_bound" ||
      intent.runId !== run.id ||
      intent.originalRunId !== run.id
    )
      throw launchRefusal("launch_worker_fenced");

    const lease = await tx.execute<{ valid: boolean }>(
      sql`SELECT ${operation.leaseExpiresAt}::timestamptz>clock_timestamp() AS valid`,
    );

    // T20 (ADR-256): a verified resumed primary task session already committed
    // its first dispatch on the initial epoch and legitimately moved HEAD or
    // modified dirty files before parking; never require pristine initial
    // materialization or baseCommit equality on resume.
    if (
      run.executionRole === "primary" &&
      assignment.placementReason === "resume" &&
      intent.dispatchCommittedAt !== null &&
      intent.dispatchReceipt !== null
    ) {
      if (
        intent.preparationIdentity?.version !== 2 ||
        physicalResourceId !== operation.resourceId ||
        !lease.rows[0]?.valid
      ) {
        throw launchRefusal(
          "launch_agent_preparation_incomplete",
          "PRECONDITION",
        );
      }

      return;
    }

    if (operation.phase !== "materialized")
      throw launchRefusal("launch_worker_fenced");
    const baseline = run.operationalIntegrityBaseline;

    if (
      intent.preparationIdentity?.version !== 2 ||
      physicalResourceId !== operation.resourceId ||
      (intent.settingsSnapshot.workspace !== "none" &&
        !(
          intent.settingsSnapshot.version === 2 &&
          intent.settingsSnapshot.workspace === "worktree" &&
          intent.settingsSnapshot.serverExecution?.execution.workspaceMode ===
            "shared"
        ) &&
        baseline?.head !== intent.settingsSnapshot.baseCommit)
    )
      throw launchRefusal(
        "launch_agent_preparation_incomplete",
        "PRECONDITION",
      );
    if (
      !lease.rows[0]?.valid ||
      !baseline ||
      baseline.generation !== operation.generation ||
      baseline.resourceKind !==
        (intent.settingsSnapshot.workspace === "none"
          ? "plain_directory"
          : intent.settingsSnapshot.workspace === "repo_read"
            ? intent.settingsSnapshot.version === 2 &&
              intent.settingsSnapshot.agentSnapshot?.workspaceRef
              ? "ephemeral_checkout"
              : "shared_repository"
            : "worktree")
    )
      throw launchRefusal(
        "launch_agent_preparation_incomplete",
        "PRECONDITION",
      );
    if (intent.dispatchCommittedAt) {
      if (!intent.dispatchReceipt)
        throw launchRefusal("launch_input_snapshot_incomplete", "PRECONDITION");

      return;
    }
    await lockDispatchTask(tx, intent);
    await assertFrozenTaskAgentCurrent(tx, intent, agentFiles.recheck);
    await assertNoPriorAgentEffects(tx, run.id);
    await recordFirstDispatch(tx, intent, assignment, {
      preparation: {
        id: operation.id,
        resourceId: operation.resourceId,
        incarnation: operation.incarnation,
        generation: baseline.generation,
        baselineDigest: isOperationalHostBaselineV3(baseline)
          ? baseline.baselineDigest
          : retryDigest(baseline),
        materializationDigest: isOperationalHostBaselineV3(baseline)
          ? (baseline.materializationDigest ?? retryDigest([]))
          : retryDigest(baseline.platform),
      },
    });
  });
}

async function assertNoPriorAgentEffects(tx: Db, runId: string): Promise<void> {
  const priorEffects = await tx.execute(
    sql`SELECT 1 FROM execution_commands WHERE run_id=${runId} AND kind IN ('session.create','session.prompt') LIMIT 1`,
  );
  if (priorEffects.rows.length)
    throw launchRefusal("launch_dispatch_commit_unknown", "PRECONDITION");
}


async function recordFirstDispatch(
  tx: Db,
  intent: typeof taskLaunchIntents.$inferSelect,
  assignment: typeof executionAssignments.$inferSelect,
  preparation: Pick<TaskLaunchDispatchReceipt, "preparation" | "addressedPreparation"> = {},
): Promise<void> {
  const time = await tx.execute<{ committedAt: string }>(
    sql`SELECT to_char(date_trunc('milliseconds',clock_timestamp()) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "committedAt"`,
  );
  const committedAt = new Date(time.rows[0].committedAt);
  const [committed] = await tx.update(taskLaunchIntents)
    .set({
      dispatchCommittedAt: committedAt,
      dispatchReceipt: {
        version: 1,
        runId: assignment.runId,
        assignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        inputDigest: intent.inputDigest,
        settingsDigest: intent.settingsDigest,
        committedAt: committedAt.toISOString(),
        ...preparation,
      },
      stateVersion: intent.stateVersion + 1,
      updatedAt: committedAt,
    })
    .where(eq(taskLaunchIntents.id, intent.id))
    .returning();
  await tx.update(runs)
    .set({ taskAdmissionCheckedAt: committedAt })
    .where(eq(runs.id, assignment.runId));
  await emitTaskLaunchChanged(tx, committed, { type: "system", id: null });
  log.info(
    {
      intentId: committed.id,
      runId: assignment.runId,
      taskId: intent.taskId,
      projectId: intent.projectId,
      targetKind: intent.settingsSnapshot.kind,
      basis: intent.basis.kind,
      executionRole: intent.executionWitness?.role ?? null,
    },
    "task-launch-first-dispatch-committed",
  );
}
