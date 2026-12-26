import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type {
  TaskAdmissionV1Snapshot,
  TaskExecutionChildProof,
} from "./qualification-types";

import { createHash } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";

import { AGENT_EXECUTION_STATUS } from "@/lib/agents/activity-status";
import { retryDigest } from "@/lib/agents/retry-digest";
import { runs, tasks, taskQualifications } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

import { canonicalCommandJson } from "../../../runtime/command-json";

import { loadTaskQualificationMaterial } from "./launch-input";

export type TaskQualificationInput = {
  taskId: string;
  projectId: string;
  mode: "legacy" | "required" | "execution_child";
  inputRevision: number;
  inputDigest: string;
  currentQualificationId: string | null;
  currentQualificationRevision: number | null;
  target: string;
};

/** Caller owns the task lock when this snapshot participates in a write CAS. */
export async function loadTaskQualificationInput(
  tx: Db,
  projectId: string,
  taskId: string,
): Promise<TaskQualificationInput> {
  const { task, snapshot } = await loadTaskQualificationMaterial(
    tx,
    projectId,
    taskId,
  );
  const { number: _number, ...semanticInput } = snapshot;
  const inputDigest = createHash("sha256")
    .update(
      canonicalCommandJson({
        ...semanticInput,
        inputRevision: task.qualificationInputRevision,
      }),
    )
    .digest("hex");

  return {
    taskId,
    projectId,
    mode: task.qualificationMode,
    inputRevision: task.qualificationInputRevision,
    inputDigest,
    currentQualificationId: task.currentQualificationId,
    currentQualificationRevision: task.currentQualificationRevision,
    target: snapshot.target,
  };
}

export function qualificationRefusal(
  reason: string,
  code: "PRECONDITION" | "CONFLICT" = "PRECONDITION",
): MaisterError {
  return new MaisterError(
    code,
    `Task delivery requires current qualification: ${reason}`,
    { details: { reason } },
  );
}

export async function parentAdmissionEvidence(
  db: Db,
  parent: typeof runs.$inferSelect,
): Promise<{ evidenceTarget: string | null; evidenceSha: string | null }> {
  const snapshot = parent.taskAdmissionSnapshot;

  if (snapshot?.version !== 3)
    return {
      evidenceTarget: snapshot?.evidenceTarget ?? null,
      evidenceSha: snapshot?.evidenceSha ?? null,
    };
  if (!parent.projectId)
    throw qualificationRefusal("qualification_parent_unavailable");
  const [owner] = await db
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.id, snapshot.parent.parentRunId),
        eq(runs.projectId, parent.projectId),
      ),
    );

  if (
    !owner ||
    owner.id === parent.id ||
    owner.taskAdmissionSnapshot?.version === 3
  )
    throw qualificationRefusal("qualification_parent_unavailable");

  return {
    evidenceTarget: owner.taskAdmissionSnapshot?.evidenceTarget ?? null,
    evidenceSha: owner.taskAdmissionSnapshot?.evidenceSha ?? null,
  };
}

export async function readAdmission(
  db: Db,
  projectId: string,
  taskId: string,
): Promise<TaskAdmissionV1Snapshot> {
  const input = await loadTaskQualificationInput(db, projectId, taskId);
  const [task] = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));
  const base: TaskAdmissionV1Snapshot = {
    version: 1,
    mode: input.mode,
    policyVersion: 1,
    inputRevision: input.inputRevision,
    qualificationId: null,
    qualificationRevision: null,
    evidenceTarget: null,
    evidenceSha: null,
    parent: null,
  };

  if (input.mode === "legacy") return base;
  if (input.mode === "execution_child") {
    if (
      !task.qualificationChildProof ||
      task.qualificationChildProof.childInputDigest !== input.inputDigest
    )
      throw qualificationRefusal("qualification_child_stale");
    const parent = await assertExecutionChildParent(
      db,
      projectId,
      taskId,
      task.qualificationChildProof,
    );

    return {
      ...base,
      parent: task.qualificationChildProof,
      ...(await parentAdmissionEvidence(db, parent)),
    };
  }

  return readQualifiedRootAdmission(db, input, base);
}

async function readQualifiedRootAdmission(
  db: Db,
  input: Awaited<ReturnType<typeof loadTaskQualificationInput>>,
  base: TaskAdmissionV1Snapshot,
): Promise<TaskAdmissionV1Snapshot> {
  const { taskId, projectId } = input;

  if (!input.currentQualificationId)
    throw qualificationRefusal("qualification_required");
  const [assessment] = await db
    .select()
    .from(taskQualifications)
    .where(
      and(
        eq(taskQualifications.id, input.currentQualificationId),
        eq(taskQualifications.taskId, taskId),
        eq(taskQualifications.projectId, projectId),
      ),
    );

  if (
    !assessment ||
    assessment.publicationState !== "accepted" ||
    assessment.value.decision !== "ready" ||
    assessment.inputRevision !== input.inputRevision ||
    assessment.inputDigest !== input.inputDigest ||
    assessment.revision !== input.currentQualificationRevision ||
    assessment.evidenceTarget !== input.target ||
    !assessment.evidenceSha
  )
    throw qualificationRefusal("qualification_stale");

  return {
    ...base,
    qualificationId: assessment.id,
    qualificationRevision: assessment.revision,
    evidenceTarget: assessment.evidenceTarget,
    evidenceSha: assessment.evidenceSha,
  };
}

/** A child proof is an independent admission basis and never becomes root manual permission. */
export async function taskExecutionChildAdmissionProof(
  db: Db,
  projectId: string,
  taskId: string,
): Promise<TaskExecutionChildProof> {
  const admission = await readAdmission(db, projectId, taskId);

  if (admission.mode !== "execution_child" || !admission.parent)
    throw qualificationRefusal("qualification_child_stale");

  return admission.parent;
}

/** New roots never inherit the historical legacy exemption. */
export async function readNewDeliveryAdmission(
  db: Db,
  projectId: string,
  taskId: string,
): Promise<TaskAdmissionV1Snapshot> {
  const input = await loadTaskQualificationInput(db, projectId, taskId);

  if (input.mode !== "legacy") return readAdmission(db, projectId, taskId);

  return readQualifiedRootAdmission(db, input, {
    version: 1,
    mode: "required",
    policyVersion: 1,
    inputRevision: input.inputRevision,
    qualificationId: null,
    qualificationRevision: null,
    evidenceTarget: null,
    evidenceSha: null,
    parent: null,
  });
}

export function parentAdmissionDigest(
  parent: typeof runs.$inferSelect,
): string {
  return retryDigest(
    parent.taskAdmissionSnapshot ?? {
      version: 1,
      mode: "legacy",
      runId: parent.id,
      taskId: parent.taskId,
    },
  );
}

async function assertExecutionChildParent(
  db: Db,
  projectId: string,
  childTaskId: string,
  proof: TaskExecutionChildProof,
): Promise<typeof runs.$inferSelect> {
  const [parent] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.id, proof.parentRunId), eq(runs.projectId, projectId)));

  if (
    !parent ||
    parent.agentKind === "operational" ||
    AGENT_EXECUTION_STATUS[parent.status] !== "active" ||
    parentAdmissionDigest(parent) !== proof.parentAdmissionDigest ||
    parent.taskId !== proof.parentTaskId
  )
    throw qualificationRefusal("qualification_parent_unavailable");
  if (!parent.taskAdmissionSnapshot && parent.taskId) {
    const [task] = await db
      .select({ mode: tasks.qualificationMode })
      .from(tasks)
      .where(eq(tasks.id, parent.taskId));

    if (task?.mode !== "legacy" || !proof.parentLegacy)
      throw qualificationRefusal("qualification_parent_required");
  }
  if (proof.relationId) {
    const relation = await db.execute(
      sql`SELECT id FROM task_relations WHERE id=${proof.relationId} AND from_task_id=${proof.parentTaskId} AND to_task_id=${childTaskId} AND kind='parent_of'`,
    );

    if (!relation.rows.length)
      throw qualificationRefusal("qualification_child_relation_missing");
  } else if (proof.parentTaskId)
    throw qualificationRefusal("qualification_child_relation_missing");

  return parent;
}
