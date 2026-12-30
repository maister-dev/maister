import "server-only";

import { NextResponse } from "next/server";
import pino from "pino";

import { runUnavailableTo404 } from "../../workbench-lifecycle/route-utils";

import {
  httpStatusForCode,
  notFoundResponse,
} from "@/lib/api/project-route-helpers";
import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  loadRetainedResultForUser,
  retainedResultRevision,
} from "@/lib/run-results/retained-result";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";

const log = pino({
  name: "api-retained-result",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ runId: string; revision: string }> },
): Promise<NextResponse> {
  const { runId, revision } = await params;

  try {
    const user = await requireActiveSession();
    const db = getDb();
    const [runRow] = await db
      .select({
        runKind: runs.runKind,
        projectId: runs.projectId,
        companyId: runs.companyId,
      })
      .from(runs)
      .where(sharedRunById(runId));

    if (!runRow || (runRow.projectId === null && runRow.companyId === null)) {
      throw unavailableScratchRun();
    }

    if (runRow.runKind === "scratch") {
      await authorizeProjectScratchRun(db, runId, user.id, "readBoard", {
        authMode: "session",
      });
    }

    const result = await loadRetainedResultForUser(db, user.id, {
      runId,
      revision: retainedResultRevision(revision),
    });

    if (!result) return notFoundResponse("Retained result not found");

    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    const unavailable = runUnavailableTo404(error);

    if (unavailable) return unavailable;
    if (isMaisterError(error)) {
      const status = httpStatusForCode(error.code);

      log.warn(
        { code: error.code, status },
        "retained result inspection refused",
      );

      return NextResponse.json(
        { code: error.code, message: error.message },
        { status },
      );
    }
    log.error(
      { errorType: error instanceof Error ? error.name : typeof error },
      "retained result inspection failed",
    );

    return NextResponse.json(
      { code: "CRASH", message: "internal error" },
      { status: 500 },
    );
  }
}
