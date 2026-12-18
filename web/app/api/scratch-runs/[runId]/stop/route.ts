import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import pino from "pino";

import { scratchRouteErrorResponse } from "@/app/api/scratch-runs/scratch-route-error";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import {
  assertLocalPackageAssistantActor,
  stopScratchWorkbench,
} from "@/lib/scratch-runs/service";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { runs } = schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "api-scratch-stop",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };
// FIXME(any): route tests use a minimal drizzle-like fake DB.
type Db = { select: any };

export async function POST(
  req: Request,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const user = await requireActiveSession();

    assertInteractiveLaunchOrigin(req);

    log.debug(
      { route: "POST /api/scratch-runs/[runId]/stop", runId, userId: user.id },
      "scratch stop request",
    );

    const db = getDb() as unknown as Db;
    const runRows = await db.select().from(runs).where(eq(runs.id, runId));
    const run = runRows[0];

    if (!run || run.runKind !== "scratch") {
      throw unavailableScratchRun();
    }

    if (run.projectId) {
      await authorizeProjectScratchRun(
        db as unknown as ExecutionDb,
        runId,
        user.id,
        "operateScratchRun",
        { authMode: "session" },
      );
    } else {
      await assertLocalPackageAssistantActor(run, user.id, {
        requireLock: false,
      });
    }

    const result = await stopScratchWorkbench(runId, { requestedBy: user.id });

    return NextResponse.json({
      runId: result.runId,
      dialogStatus: result.dialogStatus,
      runStatus: result.runStatus,
      supervisorStopped: result.supervisorStopped,
      workspaceActive: result.workspaceActive,
    });
  } catch (err) {
    return scratchRouteErrorResponse(err, {
      log,
      route: "POST /api/scratch-runs/[runId]/stop",
      runId,
    });
  }
}
