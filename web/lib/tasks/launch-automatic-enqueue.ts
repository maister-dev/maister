import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchReceipt } from "./launch-types";
import type { TaskLaunchV2Receipt } from "./launch-v2-receipt";

import { and, eq, inArray } from "drizzle-orm";
import pino from "pino";

import { acceptAutomaticTaskLaunch, requiresVersionedTaskLaunchPlacement } from "./launch-intent";
import { acceptVersionedSchedulerTaskLaunch } from "./launch-v2";
import { taskLaunchSettingsToken } from "./launch-resolution";
import { taskLaunchReceipt } from "./launch-receipt";
import { requestTaskRequalificationIfCurrent } from "./qualification-requalification";

import { projects, tasks, taskLaunchIntents, taskQualifications } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";

const log = pino({ name: "tasks.auto-enqueue", level: process.env.LOG_LEVEL ?? "info" });

export type AutomaticTaskLaunchEnqueueResult =
  | TaskLaunchReceipt
  | Readonly<{
      version: 2;
      basis: "automatic";
      requestId: string;
      state: TaskLaunchV2Receipt["kind"];
      intentId: string;
      runId: string | null;
      receipt: TaskLaunchV2Receipt;
    }>;

/**
 * ADR-255 (P5/DAR-07): target-revision-versioned idempotency key for automatic
 * qualification launch admission. Reassigning a task bumps `targetRevision`,
 * yielding a distinct key without colliding with prior attempts or breaking
 * replay of historical unversioned keys.
 */
export function automaticQualificationRequestKey(
  input: Readonly<{
    qualificationId: string;
    targetRevision: number;
    attemptNumber: number;
  }>,
): string {
  return `qualification:${input.qualificationId}:target:${input.targetRevision}:attempt:${input.attemptNumber}`;
}

/** Persists automatic intent after qualification commits; capacity is acquired by the common scheduler. */
export async function enqueueQualifiedAutomaticTaskLaunch(
  db: Db,
  taskId: string,
): Promise<AutomaticTaskLaunchEnqueueResult | null> {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));

  if (
    !task ||
    task.qualificationMode !== "required" ||
    !task.currentQualificationId ||
    task.launchMode !== "auto" ||
    task.triageStatus !== "triaged" ||
    task.queuePaused ||
    (task.assignedAgentLinkId !== null && task.launchArmedAt === null) ||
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

  const targetKind = task.assignedAgentLinkId !== null ? "agent" : "flow";

  try {
    const requestKey = automaticQualificationRequestKey({
      qualificationId: qualification.id,
      targetRevision: task.targetRevision,
      attemptNumber: task.attemptNumber,
    });
    const [project] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, task.projectId));

    if (project && (await requiresVersionedTaskLaunchPlacement(db, project))) {
      const v2 = await acceptVersionedSchedulerTaskLaunch(
        db,
        task.id,
        requestKey,
      );
      const intentId = v2.requestId;
      const runId = null;

      log.info(
        {
          taskId: task.id,
          qualificationId: qualification.id,
          targetKind,
          targetRevision: task.targetRevision,
          requestKey,
          requestId: v2.requestId,
          state: v2.kind,
          intentId,
          runId,
        },
        "automatic-task-launch-accepted",
      );

      return {
        version: 2,
        basis: "automatic",
        requestId: v2.requestId,
        state: v2.kind,
        intentId,
        runId,
        receipt: v2,
      };
    }

    const receipt = await acceptAutomaticTaskLaunch(
      db,
      {
        taskId: task.id,
        expectedTaskRevision: task.revision,
        expectedTargetRevision: task.targetRevision,
        expectedSettingsToken: await taskLaunchSettingsToken(db, task.id),
      },
      requestKey,
    );

    log.info(
      {
        taskId: task.id,
        qualificationId: qualification.id,
        targetKind,
        targetRevision: task.targetRevision,
        requestKey,
        intentId: receipt.intentId,
        state: receipt.state,
      },
      "automatic-task-launch-accepted",
    );

    return receipt;
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.details?.reason === "qualification_evidence_stale"
    ) {
      log.warn(
        {
          taskId: task.id,
          projectId: task.projectId,
          qualificationId: qualification.id,
          targetKind,
          targetRevision: task.targetRevision,
        },
        "automatic-task-launch-evidence-stale",
      );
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
