import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { runUnavailableTo404 } from "../../workbench-lifecycle/route-utils";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { loadRunProjectId } from "@/lib/flows/graph/runner-core";
import { reworkClaimErrorResponse } from "@/lib/runs/rework-claim-http";
import { releaseRunReworkClaim } from "@/lib/runs/rework-claim-service";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

// FIXME(any): dual drizzle-orm peer-dep variants — Db handle.
type Db = any;

const log = pino({
  name: "api-rework-claim-release",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

export async function POST(
  _req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    // Auth-first. Body is EMPTY — the owner and the target status are
    // server-state.
    const user = await requireActiveSession();
    const db = getDb() as Db;
    const auth = await authorizeProjectScratchRun(
      db,
      runId,
      user.id,
      "answerHitl",
      { allowMissingScratchRowForNonScratch: true, authMode: "session" },
    );
    const projectId = auth.projectId ?? (await loadRunProjectId(db, runId));

    if (!projectId) {
      return NextResponse.json(
        { code: "PRECONDITION", message: `run not found: ${runId}` },
        { status: 404 },
      );
    }

    if (auth.runKind !== "scratch") {
      await requireProjectAction(projectId, "answerHitl");
    }

    const result = await releaseRunReworkClaim({ db, runId, user });

    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    const unavailable = runUnavailableTo404(err);

    if (unavailable) return unavailable;

    return reworkClaimErrorResponse(err, { runId, operation: "release" }, log);
  }
}
