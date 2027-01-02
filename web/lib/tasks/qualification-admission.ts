import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type {
  TaskAdmissionSnapshot,
  TaskAdmissionV1Snapshot,
  TaskExecutionChildProof,
} from "@/lib/tasks/qualification-types";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { assertConsensusDraftAdmission } from "@/lib/flows/graph/consensus/admission";
import { projects, runs, tasks } from "@/lib/db/schema";
import { requireTaskRequalification } from "@/lib/tasks/qualification";
import { MaisterError } from "@/lib/errors";
import { retryDigest } from "@/lib/agents/retry-digest";
import { AGENT_EXECUTION_STATUS } from "@/lib/agents/activity-status";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { lockDelegationParent } from "@/lib/orchestrator/admission";

import {
  loadTaskQualificationInput,
  parentAdmissionDigest,
  parentAdmissionEvidence,
  qualificationRefusal,
  readAdmission,
  readNewDeliveryAdmission,
} from "./qualification-snapshot";
import { prepareTaskLaunchFirstDispatch } from "./launch-first-dispatch";
import { agentTargetMetadataTokens } from "./launch-agent-resolution";
import { loadTaskSemanticInput } from "./launch-input";
import { qualificationSource } from "./qualification-source";

const log = pino({
  name: "task-qualification-admission",
  level: process.env.LOG_LEVEL ?? "info",
});

export {
  parentAdmissionDigest,
  taskExecutionChildAdmissionProof,
} from "./qualification-snapshot";

export type PreparedTaskDeliveryAdmission = {
  snapshot: TaskAdmissionSnapshot;
  baseCommit: string | null;
  apply: (tx: Db) => Promise<TaskAdmissionSnapshot>;
};

type DeliveryAdmissionRequest = Readonly<{
  projectId: string;
  taskId: string;
  baseBranch?: string;
  baseCommit?: string;
  targetBranch?: string;
}>;
type AdmissionReader = (
  db: Db,
  projectId: string,
  taskId: string,
) => Promise<TaskAdmissionV1Snapshot>;

export async function prepareTaskDeliveryAdmission(
  db: Db,
  args: DeliveryAdmissionRequest,
): Promise<PreparedTaskDeliveryAdmission> {
  return prepareDeliveryAdmissionWithReader(db, args, readNewDeliveryAdmission);
}

async function prepareDeliveryAdmissionWithReader(
  db: Db,
  args: DeliveryAdmissionRequest,
  read: AdmissionReader,
): Promise<PreparedTaskDeliveryAdmission> {
  const snapshot = await read(db, args.projectId, args.taskId);
  let proof: Awaited<ReturnType<typeof qualificationSource>> | undefined;

  if (snapshot.mode === "required") {
    const [project] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, args.projectId));
    const [task] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, args.taskId));

    if (!project || !task)
      throw qualificationRefusal("qualification_task_missing");
    if (
      (args.baseBranch !== undefined &&
        args.baseBranch !== snapshot.evidenceTarget) ||
      (args.targetBranch !== undefined &&
        args.targetBranch !== (task.targetBranch ?? snapshot.evidenceTarget))
    )
      throw qualificationRefusal("qualification_target_changed");
    proof = await qualificationSource(db, {
      projectId: args.projectId,
      repoPath: project.repoPath,
      branch: snapshot.evidenceTarget!,
    });
    if (proof.commit !== snapshot.evidenceSha) {
      await db.transaction(async (tx) => {
        const [current] = await tx
          .select()
          .from(tasks)
          .where(eq(tasks.id, args.taskId))
          .for("update");

        if (
          current?.currentQualificationId === snapshot.qualificationId &&
          current.qualificationInputRevision === snapshot.inputRevision
        )
          await requireTaskRequalification(tx, args.projectId, args.taskId);
      });
      throw qualificationRefusal("qualification_evidence_stale");
    }
    if (
      args.baseCommit !== undefined &&
      args.baseCommit !== snapshot.evidenceSha
    )
      throw qualificationRefusal("qualification_evidence_stale");
  }

  return {
    snapshot,
    baseCommit: snapshot.evidenceSha,
    apply: async (tx) => {
      if (snapshot.parent)
        await tx
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.id, snapshot.parent.parentRunId))
          .for("update");
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, args.taskId))
        .for("update");
      let current: TaskAdmissionSnapshot;

      try {
        current = await read(tx, args.projectId, args.taskId);
      } catch (error) {
        if (error instanceof MaisterError && error.code === "PRECONDITION")
          throw qualificationRefusal("qualification_stale", "CONFLICT");
        throw error;
      }

      await proof?.verify?.(tx);
      if (retryDigest(current) !== retryDigest(snapshot))
        throw qualificationRefusal("qualification_stale", "CONFLICT");
      log.debug(
        {
          taskId: args.taskId,
          mode: snapshot.mode,
          inputRevision: snapshot.inputRevision,
          qualificationId: snapshot.qualificationId,
        },
        "task delivery admitted",
      );

      return snapshot;
    },
  };
}

export async function assertLegacyTriageOrCurrentQualification(
  db: Db,
  projectId: string,
  taskId: string,
): Promise<void> {
  await readAdmission(db, projectId, taskId);
}

async function assertTasklessCarrierFirstDispatch(
  db: Db,
  run: typeof runs.$inferSelect,
): Promise<void> {
  if (
    run.taskAdmissionSnapshot?.version !== 1 ||
    !run.taskAdmissionSnapshot.carrier ||
    !run.projectId ||
    !run.taskId
  )
    throw qualificationRefusal("agent_carrier_scope_changed");
  if (run.taskAdmissionCheckedAt) return;
  const witness = run.taskAdmissionSnapshot.carrier;
  const { task, snapshot } = await loadTaskSemanticInput(
    db,
    run.projectId,
    run.taskId,
  );
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, run.projectId));

  if (
    !project ||
    project.archivedAt ||
    run.agentId !== witness.agentId ||
    task.agentId !== witness.agentId ||
    task.revision !== 0 ||
    snapshot.version !== 2 ||
    retryDigest(snapshot) !== witness.inputDigest ||
    retryDigest(witness.inputSnapshot) !== witness.inputDigest
  )
    throw qualificationRefusal("agent_carrier_scope_changed");
  const metadata = await agentTargetMetadataTokens(db, project, { agentId: witness.agentId });

  if (metadata.current !== witness.metadataDigest &&
      (metadata.legacy === null || metadata.legacy !== witness.metadataDigest))
    throw qualificationRefusal("agent_carrier_scope_changed");
  await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, run.id))
      .for("update");
    const [currentTask] = await tx
      .select()
      .from(tasks)
      .where(eq(tasks.id, task.id))
      .for("update");

    if (
      !current ||
      !currentTask ||
      currentTask.revision !== task.revision ||
      currentTask.qualificationInputRevision !==
        task.qualificationInputRevision ||
      retryDigest(current.taskAdmissionSnapshot) !==
        retryDigest(run.taskAdmissionSnapshot)
    )
      throw qualificationRefusal("agent_carrier_scope_changed");
    await tx
      .update(runs)
      .set({ taskAdmissionCheckedAt: new Date() })
      .where(eq(runs.id, run.id));
  });
}

/** First dispatch only; a running execution retains its immutable admission after later task edits. */
export async function assertTaskAdmissionForDispatch(
  db: Db,
  runId: string,
): Promise<void> {
  const [run] = await db.select().from(runs).where(eq(runs.id, runId));

  if (
    run?.taskAdmissionSnapshot?.version === 1 &&
    run.taskAdmissionSnapshot.carrier
  ) {
    await assertTasklessCarrierFirstDispatch(db, run);

    return;
  }

  if (run?.taskAdmissionSnapshot?.version === 3) {
    await assertConsensusDraftAdmission(db, run.taskAdmissionSnapshot, run);

    return;
  }

  if (run?.taskAdmissionSnapshot?.version === 2) {
    const dispatch = await prepareTaskLaunchFirstDispatch(db, runId);

    if (dispatch)
      await db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        await dispatch.apply(tx);
      });

    return;
  }

  if (
    !run?.taskAdmissionSnapshot ||
    run.taskAdmissionCheckedAt ||
    !run.taskId ||
    !run.projectId
  )
    return;
  let prepared: PreparedTaskDeliveryAdmission;

  try {
    prepared = await prepareDeliveryAdmissionWithReader(
      db,
      {
        projectId: run.projectId,
        taskId: run.taskId,
      },
      readAdmission,
    );
  } catch (error) {
    if (
      error instanceof MaisterError &&
      [
        "qualification_required",
        "qualification_stale",
        "qualification_evidence_stale",
      ].includes(String(error.details?.reason))
    )
      throw qualificationRefusal("qualification_stale");
    throw error;
  }
  if (retryDigest(prepared.snapshot) !== retryDigest(run.taskAdmissionSnapshot))
    throw qualificationRefusal("qualification_stale");
  await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");

    if (!current || current.taskAdmissionCheckedAt) return;
    await prepared.apply(tx);
    await tx
      .update(runs)
      .set({ taskAdmissionCheckedAt: new Date() })
      .where(eq(runs.id, runId));
  });
}

/** Bound-parent callers invoke this before creating any carrier task. */
export async function assertExecutionParentAdmission(
  db: Db,
  projectId: string,
  parentRunId: string,
): Promise<typeof runs.$inferSelect> {
  await lockDelegationParent(db, parentRunId);
  const [parent] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.id, parentRunId), eq(runs.projectId, projectId)))
    .for("no key update");

  if (
    !parent ||
    parent.agentKind === "operational" ||
    AGENT_EXECUTION_STATUS[parent.status] !== "active"
  )
    throw qualificationRefusal("qualification_parent_unavailable");
  if (parent.taskId) {
    const [task] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, parent.taskId))
      .for("update");

    if (
      !task ||
      (task.qualificationMode !== "legacy" && !parent.taskAdmissionSnapshot)
    )
      throw qualificationRefusal("qualification_parent_required");
  }

  return parent;
}

export async function establishExecutionChildAdmission(
  db: Db,
  input: {
    projectId: string;
    parentRunId: string;
    childTaskId: string;
    planRevision: string;
  },
): Promise<void> {
  const parent = await assertExecutionParentAdmission(
    db,
    input.projectId,
    input.parentRunId,
  );

  const inheritedEvidence = await parentAdmissionEvidence(db, parent);

  if (inheritedEvidence.evidenceTarget) {
    const delivery = await db.execute<{ target_branch: string }>(
      sql`SELECT target_branch FROM workspaces WHERE run_id=${parent.id} LIMIT 1`,
    );

    await db
      .update(tasks)
      .set({
        baseBranch: inheritedEvidence.evidenceTarget,
        targetBranch:
          delivery.rows[0]?.target_branch ?? inheritedEvidence.evidenceTarget,
      })
      .where(eq(tasks.id, input.childTaskId));
  }
  const current = await loadTaskQualificationInput(
    db,
    input.projectId,
    input.childTaskId,
  );
  const relation = parent.taskId
    ? await db.execute<{ id: string }>(
        sql`SELECT id FROM task_relations WHERE from_task_id=${parent.taskId} AND to_task_id=${input.childTaskId} AND kind='parent_of' LIMIT 1`,
      )
    : null;

  if (parent.taskId && !relation?.rows[0])
    throw qualificationRefusal("qualification_child_relation_missing");
  const proof: TaskExecutionChildProof = {
    version: 1,
    parentRunId: parent.id,
    parentTaskId: parent.taskId,
    parentAdmissionDigest: parentAdmissionDigest(parent),
    parentLegacy:
      parent.taskAdmissionSnapshot?.mode === "legacy" ||
      !parent.taskAdmissionSnapshot,
    planRevision: input.planRevision,
    childInputDigest: current.inputDigest,
    relationId: relation?.rows[0]?.id ?? null,
  };

  await db
    .update(tasks)
    .set({
      qualificationMode: "execution_child",
      qualificationChildProof: proof,
    })
    .where(
      and(
        eq(tasks.id, input.childTaskId),
        eq(tasks.projectId, input.projectId),
      ),
    );
}
