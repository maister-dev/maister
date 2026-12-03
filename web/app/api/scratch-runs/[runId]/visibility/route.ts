import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { NextResponse } from "next/server";
import pino from "pino";

import { scratchRouteErrorResponse } from "@/app/api/scratch-runs/scratch-route-error";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { patchScratchVisibilitySchema } from "@/lib/scratch-runs/visibility-contract";
import { updateScratchRunVisibility } from "@/lib/scratch-runs/visibility-service";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

const log = pino({
  name: "api-scratch-visibility",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

export async function PATCH(
  req: Request,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const user = await requireActiveSession();

    assertInteractiveLaunchOrigin(req);
    log.debug(
      {
        route: "PATCH /api/scratch-runs/[runId]/visibility",
        runId,
        userId: user.id,
      },
      "scratch visibility request",
    );

    let rawBody: unknown;

    try {
      rawBody = await req.json();
    } catch {
      throw new MaisterError("CONFIG", "invalid JSON body");
    }

    const parsed = patchScratchVisibilitySchema.safeParse(rawBody);

    if (!parsed.success) {
      throw new MaisterError("CONFIG", "invalid visibility payload");
    }

    const result = await updateScratchRunVisibility({
      db: getDb() as unknown as Db,
      runId,
      viewerUserId: user.id,
      visibility: parsed.data.visibility,
    });

    return NextResponse.json(result);
  } catch (err) {
    return scratchRouteErrorResponse(err, {
      log,
      route: "PATCH /api/scratch-runs/[runId]/visibility",
      runId,
    });
  }
}
