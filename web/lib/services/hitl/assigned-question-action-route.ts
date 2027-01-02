import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";

import { and, eq } from "drizzle-orm";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { hitlRequests, runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { unavailableScratchRun } from "@/lib/scratch-runs/visibility";
import {
  confirmAssignedQuestionSuccessorTransfer,
  endPausedAssignedQuestion,
  resumePausedAssignedQuestion,
} from "@/lib/services/hitl/assigned-question-actions";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";

export type AssignedQuestionRouteAction = "resume" | "end" | "new_attempt";

export type ExecuteAssignedQuestionActionInput = Readonly<{
  runId: string;
  hitlRequestId: string;
  actorUserId: string;
  action: AssignedQuestionRouteAction;
  requestKey?: string;
}>;

export type ExecuteAssignedQuestionActionResult = Readonly<{
  status: 200 | 201 | 202;
  body: unknown;
  wakeReceipt?: TaskLaunchReceipt;
}>;

export async function executeAssignedQuestionAction(
  db: Db,
  input: ExecuteAssignedQuestionActionInput,
): Promise<ExecuteAssignedQuestionActionResult> {
  const [runRow] = await db
    .select({
      projectId: runs.projectId,
      taskId: runs.taskId,
    })
    .from(runs)
    .where(sharedRunById(input.runId))
    .limit(1);

  if (!runRow?.projectId) {
    throw unavailableScratchRun();
  }

  const [owner] = await db
    .select({
      hitlId: hitlRequests.id,
      assignedQuestionVersion: hitlRequests.assignedQuestionVersion,
    })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.id, input.hitlRequestId),
        eq(hitlRequests.runId, input.runId),
      ),
    )
    .limit(1);

  if (!runRow.taskId || !owner?.assignedQuestionVersion) {
    throw new MaisterError(
      "PRECONDITION",
      "Assigned primary question checkpoint not found",
    );
  }

  if (input.action === "resume") {
    const result = await resumePausedAssignedQuestion(db, {
      projectId: runRow.projectId,
      runId: input.runId,
      hitlRequestId: input.hitlRequestId,
      actorUserId: input.actorUserId,
    });

    return { status: 202, body: result };
  }

  if (input.action === "end") {
    const result = await endPausedAssignedQuestion(db, {
      projectId: runRow.projectId,
      runId: input.runId,
      hitlRequestId: input.hitlRequestId,
      actorUserId: input.actorUserId,
    });

    return { status: 200, body: result };
  }

  const principal = await interactiveTaskLaunchPrincipal();
  const result = await confirmAssignedQuestionSuccessorTransfer(db, {
    projectId: runRow.projectId,
    runId: input.runId,
    hitlRequestId: input.hitlRequestId,
    principal,
    requestKey:
      input.requestKey ?? `question-new-attempt:${input.hitlRequestId}`,
  });

  return {
    status: result.kind === "replayed" ? 200 : 201,
    body: result,
    wakeReceipt: result.receipt,
  };
}
