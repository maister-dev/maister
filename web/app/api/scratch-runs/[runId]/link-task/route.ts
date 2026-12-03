import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { NextResponse } from "next/server";
import pino from "pino";

import { scratchRouteErrorResponse } from "@/app/api/scratch-runs/scratch-route-error";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { linkScratchTaskSchema } from "@/lib/scratch-runs/visibility-contract";
import { linkScratchRunToTask } from "@/lib/scratch-runs/visibility-service";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

const log = pino({
  name: "api-scratch-link-task",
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
        route: "POST /api/scratch-runs/[runId]/link-task",
        runId,
        userId: user.id,
      },
      "scratch link-task request",
    );

    let rawBody: unknown;

    try {
      rawBody = await req.json();
    } catch {
      throw new MaisterError("CONFIG", "invalid JSON body");
    }

    const parsed = linkScratchTaskSchema.safeParse(rawBody);

    if (!parsed.success) {
      throw new MaisterError("CONFIG", "invalid link-task payload");
    }

    const result = await linkScratchRunToTask({
      db: getDb() as unknown as Db,
      runId,
      viewerUserId: user.id,
      taskId: parsed.data.taskId,
      confirmShare: parsed.data.confirmShare,
    });

    return NextResponse.json(result);
  } catch (err) {
    return scratchRouteErrorResponse(err, {
      log,
      route: "POST /api/scratch-runs/[runId]/link-task",
      runId,
    });
  }
}
