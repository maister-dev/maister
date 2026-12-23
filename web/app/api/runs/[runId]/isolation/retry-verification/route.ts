import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

import { authorizeCompanyRunUserAction } from "@/lib/agents/company-run-read-access";
import { requireProjectActionForUser } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { retryRunIsolationVerification } from "@/lib/execution-isolation/retry-verification";
import { parsePeekRunId, peekFailure } from "@/lib/runs/peek-http";
import {
  authorizePeekRun,
  unavailablePeekRun,
} from "@/lib/runs/peek-read-model";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ runId: string }> },
): Promise<NextResponse> {
  try {
    const principal = await interactiveTaskLaunchPrincipal();

    assertInteractiveLaunchOrigin(request);
    const runId = parsePeekRunId((await params).runId);
    const db = getDb() as Db;

    await authorizePeekRun(principal.userId, runId);

    const [run] = await db
      .select({
        id: runs.id,
        projectId: runs.projectId,
        companyId: runs.companyId,
        runKind: runs.runKind,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);

    if (!run) throw unavailablePeekRun();

    if (run.companyId !== null) {
      await authorizeCompanyRunUserAction(
        db,
        principal.userId,
        runId,
        "assignments:recover",
      );
    } else if (run.runKind === "scratch" && run.projectId !== null) {
      await authorizeProjectScratchRun(
        db,
        runId,
        principal.userId,
        "recoverRun",
        { authMode: "session" },
      );
    } else if (run.projectId !== null) {
      await requireProjectActionForUser(
        principal.userId,
        run.projectId,
        "recoverRun",
      );
    }

    const result = await retryRunIsolationVerification(db, runId);

    await authorizePeekRun(principal.userId, runId);

    return NextResponse.json(
      { isolation: result.isolation },
      {
        status: result.status,
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.code === "UNAUTHORIZED" &&
      error.details?.reason === "launch_interactive_origin_required"
    ) {
      return NextResponse.json(
        {
          code: "UNAUTHORIZED",
          reason: "launch_interactive_origin_required",
          message: "An interactive request must use the same origin",
        },
        { status: 403, headers: { "Cache-Control": "private, no-store" } },
      );
    }

    return peekFailure(error, {
      requestId: "retry-verification",
      operation: "retry_verification",
    });
  }
}
