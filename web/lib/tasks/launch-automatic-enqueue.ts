import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchReceipt } from "./launch-types";

import { and, eq, inArray } from "drizzle-orm";

import { acceptAutomaticTaskLaunch, requiresVersionedTaskLaunchPlacement } from "./launch-intent";
import { acceptVersionedSchedulerTaskLaunch } from "./launch-v2";
import { taskLaunchSettingsToken } from "./launch-resolution";
import { taskLaunchReceipt } from "./launch-receipt";
import { requestTaskRequalificationIfCurrent } from "./qualification-requalification";

import { projects, tasks, taskLaunchIntents, taskQualifications } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";

/** Persists automatic intent after qualification commits; capacity is acquired by the common scheduler. */
export async function enqueueQualifiedAutomaticTaskLaunch(
  db: Db,
  taskId: string,
): Promise<TaskLaunchReceipt | null> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));

  if (
    !task ||
    task.qualificationMode !== "required" ||
    !task.currentQualificationId ||
    task.launchMode !== "auto" ||
    task.triageStatus !== "triaged" ||
    (task.launchIntent !== null && task.launchIntent !== "triage_then_launch")
  )
    return null;
  const [qualification] = await db
    .select()
    .from(taskQualifications)
    .where(
      and(
        eq(taskQualifications.id, task.currentQualificationId),
        eq(taskQualifications.taskId, task.id),
      ),
    );

  if (
    !qualification ||
    qualification.publicationState !== "accepted" ||
    qualification.value.decision !== "ready"
  )
    return null;
  const [existing] = await db
    .select()
    .from(taskLaunchIntents)
    .where(
      and(
        eq(taskLaunchIntents.taskId, task.id),
        inArray(taskLaunchIntents.state, [
          "queued",
          "preparing",
          "run_bound",
          "held",
        ]),
      ),
    );

  if (existing) return taskLaunchReceipt(existing);

  try {
    const requestKey = `qualification:${qualification.id}:attempt:${task.attemptNumber}`;
    const [project] = await db.select().from(projects).where(eq(projects.id, task.projectId));
    if (project && await requiresVersionedTaskLaunchPlacement(db, project)) {
      await acceptVersionedSchedulerTaskLaunch(db, task.id, requestKey);
      return null;
    }
    return await acceptAutomaticTaskLaunch(
      db,
      {
        taskId: task.id,
        expectedTaskRevision: task.revision,
        expectedSettingsToken: await taskLaunchSettingsToken(db, task.id),
      },
      requestKey,
    );
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.details?.reason === "qualification_evidence_stale"
    ) {
      await requestTaskRequalificationIfCurrent(db, {
        projectId: task.projectId,
        taskId: task.id,
        qualificationId: qualification.id,
        inputRevision: qualification.inputRevision,
      });
    }
    throw error;
  }
}
