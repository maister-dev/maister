import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq } from "drizzle-orm";

import {
  lockTaskLaunchProject,
  lockTaskLaunchReservation,
} from "./launch-locks";
import { requireTaskRequalification } from "./qualification";

import { tasks } from "@/lib/db/schema";

export type TaskRequalificationWitness = Readonly<{
  projectId: string;
  taskId: string;
  qualificationId: string;
  inputRevision: number;
  targetRevision?: number;
  attemptNumber?: number;
}>;

/** A delayed refusal cannot invalidate a newer assessment or repeatedly advance the same input. */
export async function requestTaskRequalificationIfCurrent(
  db: Db,
  witness: TaskRequalificationWitness,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await lockTaskLaunchProject(tx, witness.projectId);
    await lockTaskLaunchReservation(tx, witness.taskId);
    const [current] = await tx
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.id, witness.taskId),
          eq(tasks.projectId, witness.projectId),
        ),
      )
      .for("update");

    if (
      !current ||
      current.currentQualificationId !== witness.qualificationId ||
      (witness.targetRevision !== undefined && current.targetRevision !== witness.targetRevision) ||
      (witness.attemptNumber !== undefined && current.attemptNumber !== witness.attemptNumber) ||
      current.qualificationInputRevision !== witness.inputRevision
    )
      return false;
    await requireTaskRequalification(tx, witness.projectId, witness.taskId);

    return true;
  });
}
