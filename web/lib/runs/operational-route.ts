import "server-only";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import type { NextRequest } from "next/server";

import { NextResponse } from "next/server";
import { z } from "zod";

import {
  requireActiveSession,
  requireProjectAction,
  requireProjectActionForUser,
} from "@/lib/authz";
import { rearmAgentContinuationSettlement } from "@/lib/agents/continuation-episode";
import { getDb } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { authorizeCompanyRunUserAction } from "@/lib/agents/company-run-read-access";
import { isMaisterError } from "@/lib/errors";
import {
  acknowledgeOperationalAttention,
  retryOperationalCleanup,
} from "@/lib/runs/operational-attention";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

const acknowledgement = z
  .object({
    reason: z.enum(["operation_failure", "cleanup_failure"]),
    revision: z.number().int().positive().max(2147483647),
  })
  .strict();
const retry = z
  .object({ expectedRevision: z.number().int().positive().max(2147483647) })
  .strict();
const continuationRetry = z
  .object({ observation: z.string().regex(/^[0-9a-f]{32}$/) })
  .strict();

export async function recheckOperationalContinuationRoute(
  req: NextRequest,
  runId: string,
): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    assertInteractiveLaunchOrigin(req);
    const db = getDb();
    const [run] = await db
      .select({ projectId: runs.projectId, runKind: runs.runKind })
      .from(runs)
      .where(sharedRunById(runId));

    if (!run?.projectId)
      return NextResponse.json(
        { code: "PRECONDITION", message: "Run not found" },
        { status: 404 },
      );
    if (run.runKind === "scratch") {
      await authorizeProjectScratchRun(db, runId, user.id, "recoverRun", {
        authMode: "session",
      });
    } else {
      await requireProjectActionForUser(user.id, run.projectId, "recoverRun");
    }

    const body = continuationRetry.safeParse(
      await req.json().catch(() => null),
    );

    if (!body.success)
      return NextResponse.json(
        { code: "CONFIG", message: "Invalid continuation observation" },
        { status: 400 },
      );

    await rearmAgentContinuationSettlement(db, {
      runId,
      projectId: run.projectId,
      userId: user.id,
      ...body.data,
    });

    return NextResponse.json({ scheduled: true }, { status: 202 });
  } catch (error) {
    return operationalRouteError(error);
  }
}

export async function acknowledgeOperationalRoute(
  req: NextRequest,
  runId: string,
): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    assertInteractiveLaunchOrigin(req);
    const db = getDb();
    const [run] = await db
      .select({
        projectId: runs.projectId,
        companyId: runs.companyId,
        runKind: runs.runKind,
      })
      .from(runs)
      .where(sharedRunById(runId));

    if (!run || (!run.projectId && !run.companyId))
      return NextResponse.json(
        { code: "PRECONDITION", message: "Run not found" },
        { status: 404 },
      );
    if (run.companyId)
      await authorizeCompanyRunUserAction(
        db,
        user.id,
        runId,
        "assignments:answer",
      );
    else if (run.runKind === "scratch")
      await authorizeProjectScratchRun(db, runId, user.id, "answerHitl", {
        authMode: "session",
      });
    else await requireProjectAction(run.projectId!, "answerHitl");


    const body = acknowledgement.safeParse(await req.json().catch(() => null));

    if (!body.success)
      return NextResponse.json(
        { code: "CONFIG", message: "invalid operational acknowledgement" },
        { status: 400 },
      );

    return NextResponse.json(
      await acknowledgeOperationalAttention(db, {
        runId,
        userId: user.id,
        ...body.data,
      }),
    );
  } catch (error) {
    return operationalRouteError(error);
  }
}

export async function retryOperationalRoute(
  req: NextRequest,
  runId: string,
): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    assertInteractiveLaunchOrigin(req);
    const db = getDb();
    const [run] = await db
      .select({
        projectId: runs.projectId,
        companyId: runs.companyId,
        runKind: runs.runKind,
      })
      .from(runs)
      .where(sharedRunById(runId));

    if (!run || (!run.projectId && !run.companyId))
      return NextResponse.json(
        { code: "PRECONDITION", message: "Run not found" },
        { status: 404 },
      );
    if (run.companyId)
      await authorizeCompanyRunUserAction(
        db,
        user.id,
        runId,
        "assignments:recover",
      );
    else if (run.runKind === "scratch")
      await authorizeProjectScratchRun(db, runId, user.id, "recoverRun", {
        authMode: "session",
      });
    else await requireProjectAction(run.projectId!, "recoverRun");

    const body = retry.safeParse(await req.json().catch(() => null));

    if (!body.success)
      return NextResponse.json(
        { code: "CONFIG", message: "invalid operational cleanup revision" },
        { status: 400 },
      );

    const cleanup = await retryOperationalCleanup(db, {
      runId,
      userId: user.id,
      ...body.data,
    });

    return NextResponse.json(
      {
        state: cleanup.state,
        revision: cleanup.revision,
        attempts: cleanup.attempts,
        dueAt: cleanup.dueAt,
        errorCode: cleanup.errorCode,
        evidenceIds: cleanup.evidenceIds,
      },
      { status: 202 },
    );
  } catch (error) {
    return operationalRouteError(error);
  }
}

function operationalRouteError(error: unknown): NextResponse {
  if (isMaisterError(error))
    return NextResponse.json(
      {
        code: error.code,
        message: error.message,
        ...(error.details?.reason === "agent_continuation_attention_stale" ||
          error.details?.reason === "operational_revision_stale"
          ? { details: { reason: error.details.reason } }
          : {}),
      },
      {
        status:
          error.code === "PRECONDITION" &&
          error.details?.reason === "run_unavailable"
            ? 404
            : error.code === "UNAUTHENTICATED"
              ? 401
              : [
                    "UNAUTHORIZED",
                    "ACCOUNT_INACTIVE",
                    "PASSWORD_CHANGE_REQUIRED",
                  ].includes(error.code)
                ? 403
                : error.code === "CONFLICT" || error.code === "PRECONDITION"
                  ? 409
                  : 500,
      },
    );
  throw error;
}
