import "server-only";

import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { runUnavailableTo404 } from "../../../workbench-lifecycle/route-utils";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { hitlRequests, runs } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { publicHitlRespondError } from "@/lib/hitl-response-error";
import { readBoundedJson } from "@/lib/http/bounded-json";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import {
  confirmAssignedQuestionSuccessorTransfer,
  endPausedAssignedQuestion,
  resumePausedAssignedQuestion,
} from "@/lib/services/hitl/assigned-question-actions";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";

const log = pino({
  name: "api-hitl-assigned-action",
  level: process.env.LOG_LEVEL ?? "info",
});

const bodySchema = z
  .object({
    action: z.enum(["resume", "end", "new_attempt"]),
    requestKey: z.string().trim().min(1).max(128).optional(),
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

    const db = getDb();
    // R06: Resolve run ownership, private scratch visibility, and project
    // membership BEFORE parsing the body or disclosing hitlRequestId state.
    const authorized = await authorizeProjectScratchRun(
      db,
      runId,
      sessionUser.id,
      "readBoard",
      { allowMissingScratchRowForNonScratch: true, authMode: "session" },
    );

    if (!authorized.projectId) {
      throw unavailableScratchRun();
    }

    let body: z.infer<typeof bodySchema>;

    try {
      body = bodySchema.parse(await readBoundedJson(req, 4096));
    } catch (err) {
      if (isMaisterError(err)) throw err;
      return NextResponse.json(
        {
          code: "CONFIG",
          message: "Invalid assigned-question action payload",
        },
        { status: 400 },
      );
    }

    if (body.action === "resume") {
      await requireProjectAction(authorized.projectId, "answerHitl");
      await requireProjectAction(authorized.projectId, "recoverRun");
    } else if (body.action === "end") {
      await requireProjectAction(authorized.projectId, "recoverRun");
    } else {
      await requireProjectAction(authorized.projectId, "answerHitl");
      await requireProjectAction(authorized.projectId, "launchRun");
    }

    const [runRow] = await db
      .select({
        projectId: runs.projectId,
        taskId: runs.taskId,
      })
      .from(runs)
      .where(sharedRunById(runId))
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
      .where(and(eq(hitlRequests.id, hitlRequestId), eq(hitlRequests.runId, runId)))
      .limit(1);

    if (!runRow.taskId || !owner?.assignedQuestionVersion) {
      throw new MaisterError(
        "PRECONDITION",
        "Assigned primary question checkpoint not found",
      );
    }

    if (body.action === "resume") {
      const result = await resumePausedAssignedQuestion(db, {
        projectId: runRow.projectId,
        runId,
        hitlRequestId,
        actorUserId: sessionUser.id,
      });

      return NextResponse.json(result, { status: 202 });
    }

    if (body.action === "end") {
      const result = await endPausedAssignedQuestion(db, {
        projectId: runRow.projectId,
        runId,
        hitlRequestId,
        actorUserId: sessionUser.id,
      });

      return NextResponse.json(result, { status: 200 });
    }

    // action === "new_attempt"
    const principal = await interactiveTaskLaunchPrincipal();
    const result = await confirmAssignedQuestionSuccessorTransfer(db, {
      projectId: runRow.projectId,
      runId,
      hitlRequestId,
      principal,
      requestKey: body.requestKey ?? `question-new-attempt:${hitlRequestId}`,
    });

    wakeAcceptedTaskLaunch(db, result.receipt);
    return NextResponse.json(result, { status: result.kind === "replayed" ? 200 : 201 });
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

      return NextResponse.json(body, {
        status: err.details?.reason === "json_body_too_large" ? 413 : httpStatusForCode(err.code),
      });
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
