import "server-only";

import { NextResponse } from "next/server";

import {
  errorResponse,
  type RouteParams,
} from "../workbench-lifecycle/route-utils";

import { stopRun } from "@/lib/runs/stop";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

export async function POST(
  req: Request,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    assertInteractiveLaunchOrigin(req);

    return NextResponse.json(await stopRun(runId));
  } catch (err) {
    return errorResponse(err, { route: "POST /api/runs/[runId]/stop" });
  }
}
