import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { C2ClaimGuard } from "@/lib/scheduler/c2-eligibility";
import type { TaskLaunchReceipt } from "./launch-types";
import type { TaskLaunchV2Receipt } from "./launch-v2-receipt";

import { and, eq, inArray, not } from "drizzle-orm";
import pino from "pino";

import { automaticQualificationRequestKey, ownsAutomaticClaim } from "./launch-automatic";
import { acceptAutomaticTaskLaunch, requiresVersionedTaskLaunchPlacement } from "./launch-intent";
import { acceptVersionedSchedulerTaskLaunch } from "./launch-v2";
import { taskLaunchSettingsToken } from "./launch-resolution";
import { taskLaunchReceipt } from "./launch-receipt";
import { requestTaskRequalificationIfCurrent } from "./qualification-requalification";
import { cancelledAutomaticArmPredicate } from "./qualification-predicates";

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

export { automaticQualificationRequestKey };

/** Persists automatic intent after qualification commits; capacity is acquired by the common scheduler. */
export async function enqueueQualifiedAutomaticTaskLaunch(
  db: Db,
  taskId: string,
  claim?: C2ClaimGuard,
): Promise<AutomaticTaskLaunchEnqueueResult | null> {
  const [task] = await db.select().from(tasks)
    .where(and(eq(tasks.id, taskId), not(cancelledAutomaticArmPredicate())));

  if (task && claim && !ownsAutomaticClaim(task, claim)) {
    log.debug({ taskId, generation: claim.generation }, "[FIX:c2-claim] skipped superseded automatic claim");
    return null;
  }
  if (
    !task ||
    task.status === "Done" ||
    task.status === "Abandoned" ||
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
        eq(taskLaunchIntents.reservationLane, "ordinary"),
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
      launchArmedAt: task.launchArmedAt,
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
        claim,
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
      claim,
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
        targetRevision: task.targetRevision,
        attemptNumber: task.attemptNumber,
      });
    }
    throw error;
  }
}
