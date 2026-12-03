import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { NextResponse } from "next/server";
import pino from "pino";

import { scratchRouteErrorResponse } from "@/app/api/scratch-runs/scratch-route-error";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { readScratchAvailableCommands } from "@/lib/scratch-runs/available-commands";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

const log = pino({
  name: "api-scratch-commands",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

// GET /api/scratch-runs/[runId]/commands — Designed (FR-A2): latest ACP
// availableCommands snapshot for the running-scratch composer autocomplete.
// `runId` url-param; the session/log are resolved from server state.
export async function GET(
  _req: Request,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const user = await requireActiveSession();

    log.debug(
      {
        route: "GET /api/scratch-runs/[runId]/commands",
        runId,
        userId: user.id,
      },
      "scratch commands request",
    );

    const db = getDb();

    await authorizeProjectScratchRun(
      db as unknown as Db,
      runId,
      user.id,
      "readScratchRun",
      { authMode: "session" },
    );

    const commands = await readScratchAvailableCommands(runId, db);

    return NextResponse.json({ commands });
  } catch (err) {
    return scratchRouteErrorResponse(err, {
      log,
      route: "GET /api/scratch-runs/[runId]/commands",
      runId,
    });
  }
}
