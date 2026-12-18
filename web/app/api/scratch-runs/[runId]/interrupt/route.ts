import "server-only";

import { NextResponse } from "next/server";
import pino from "pino";

import { scratchRouteErrorResponse } from "@/app/api/scratch-runs/scratch-route-error";
import { requireActiveSession } from "@/lib/authz";
import { interruptScratchRun } from "@/lib/scratch-runs/service";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

const log = pino({
  name: "api-scratch-interrupt",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

export async function POST(
  req: Request,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const user = await requireActiveSession();

    assertInteractiveLaunchOrigin(req);

    log.debug(
      {
        route: "POST /api/scratch-runs/[runId]/interrupt",
        runId,
        userId: user.id,
      },
      "scratch interrupt request",
    );

    return NextResponse.json(
      await interruptScratchRun(runId, { userId: user.id }),
    );
  } catch (err) {
    return scratchRouteErrorResponse(err, {
      log,
      route: "POST /api/scratch-runs/[runId]/interrupt",
      runId,
    });
  }
}
