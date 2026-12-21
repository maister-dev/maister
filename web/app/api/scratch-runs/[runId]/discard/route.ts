import "server-only";

import { NextResponse } from "next/server";
import pino from "pino";

import { scratchRouteErrorResponse } from "@/app/api/scratch-runs/scratch-route-error";
import { requireActiveSession } from "@/lib/authz";
import { discardScratchRun } from "@/lib/scratch-runs/discard";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

const log = pino({
  name: "api-scratch-discard",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

export async function POST(
  req: Request,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const sessionUser = await requireActiveSession();

    assertInteractiveLaunchOrigin(req);

    log.debug(
      {
        route: "POST /api/scratch-runs/[runId]/discard",
        runId,
        userId: sessionUser.id,
      },
      "scratch discard request",
    );

    const response = await discardScratchRun({
      runId,
      userId: sessionUser.id,
      authMode: "session",
    });

    return NextResponse.json(response.body, { status: response.status });
  } catch (err) {
    return scratchRouteErrorResponse(err, {
      log,
      route: "POST /api/scratch-runs/[runId]/discard",
      runId,
    });
  }
}
