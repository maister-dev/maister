import "server-only";

import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { runUnavailableTo404 } from "../../../workbench-lifecycle/route-utils";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { hitlRequests, runs, tasks } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { publicHitlRespondError } from "@/lib/hitl-response-error";
import {
  confirmAssignedQuestionSuccessorTransfer,
  endPausedAssignedQuestion,
  resumePausedAssignedQuestion,
} from "@/lib/services/hitl/assigned-question-actions";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import { taskLaunchSettingsToken } from "@/lib/tasks/launch-resolution";

const log = pino({
  name: "api-hitl-assigned-action",
  level: process.env.LOG_LEVEL ?? "info",
});

const bodySchema = z
  .object({
    action: z.enum(["resume", "end", "new_attempt"]),
    requestKey: z.string().min(1).max(128).optional(),
  })
  .strict();

function httpStatusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    case "CONFIG":
      return 400;
    default:
      return 500;
  }
}

type RouteParams = {
  params: Promise<{ runId: string; hitlRequestId: string }>;
};

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId, hitlRequestId } = await params;

  try {
    const sessionUser = await requireActiveSession();
    assertInteractiveLaunchOrigin(req);

    let body: z.infer<typeof bodySchema>;

    try {
      body = bodySchema.parse(await req.json());
    } catch (err) {
      return NextResponse.json(
        {
          code: "CONFIG",
          message: `Invalid assigned-question action payload: ${(err as Error).message}`,
        },
        { status: 400 },
      );
    }

    const db = getDb();
    const [owner] = await db
      .select({
        projectId: runs.projectId,
        taskId: runs.taskId,
        hitlId: hitlRequests.id,
        assignedQuestionVersion: hitlRequests.assignedQuestionVersion,
      })
      .from(hitlRequests)
      .innerJoin(runs, eq(runs.id, hitlRequests.runId))
      .where(and(eq(hitlRequests.id, hitlRequestId), eq(runs.id, runId)))
      .limit(1);

    if (!owner?.projectId || !owner.taskId || !owner.assignedQuestionVersion) {
      throw new MaisterError(
        "PRECONDITION",
        "Assigned primary question checkpoint not found",
      );
    }

    if (body.action === "resume") {
      await requireProjectAction(owner.projectId, "answerHitl");
      await requireProjectAction(owner.projectId, "recoverRun");
      const result = await resumePausedAssignedQuestion(db, {
        projectId: owner.projectId,
        runId,
        hitlRequestId,
        actorUserId: sessionUser.id,
      });

      return NextResponse.json(result, { status: 202 });
    }

    if (body.action === "end") {
      await requireProjectAction(owner.projectId, "recoverRun");
      const result = await endPausedAssignedQuestion(db, {
        projectId: owner.projectId,
        runId,
        hitlRequestId,
        actorUserId: sessionUser.id,
      });

      return NextResponse.json(result, { status: 200 });
    }

    // action === "new_attempt"
    await requireProjectAction(owner.projectId, "answerHitl");
    await requireProjectAction(owner.projectId, "launchRun");

    const principal = await interactiveTaskLaunchPrincipal();
    const [taskRow] = await db
      .select({
        id: tasks.id,
        revision: tasks.revision,
        targetRevision: tasks.targetRevision,
      })
      .from(tasks)
      .where(
        and(eq(tasks.id, owner.taskId), eq(tasks.projectId, owner.projectId)),
      )
      .limit(1);

    if (!taskRow) {
      throw new MaisterError("PRECONDITION", "Task not found for new attempt");
    }

    const expectedSettingsToken = await taskLaunchSettingsToken(
      db,
      taskRow.id,
      { relaunchOfRunId: runId },
    );

    const result = await confirmAssignedQuestionSuccessorTransfer(db, {
      projectId: owner.projectId,
      runId,
      hitlRequestId,
      principal,
      requestKey:
        body.requestKey ?? `question-new-attempt:${hitlRequestId}:${randomUUID()}`,
      request: {
        taskId: taskRow.id,
        expectedTaskRevision: taskRow.revision,
        expectedTargetRevision: taskRow.targetRevision,
        expectedSettingsToken,
        relaunchOfRunId: runId,
      },
    });

    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    const unavailable = runUnavailableTo404(err);

    if (unavailable) return unavailable;
    if (isMaisterError(err)) {
      const body = publicHitlRespondError(err);

      log.warn(
        {
          runId,
          hitlRequestId,
          code: err.code,
          reason: body.details?.reason,
        },
        "assigned-question-action-refused",
      );

      return NextResponse.json(body, { status: httpStatusForCode(err.code) });
    }
    log.error(
      { runId, hitlRequestId, ...queryErrorDiagnostics(err) },
      "assigned-question-action-error",
    );

    return NextResponse.json(
      { code: "CRASH", message: "internal error" },
      { status: 500 },
    );
  }
}
