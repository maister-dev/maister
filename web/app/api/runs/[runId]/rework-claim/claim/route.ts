import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { runUnavailableTo404 } from "../../workbench-lifecycle/route-utils";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";
import {
  loadRepositoryRun as loadRun,
  loadRunProjectId,
} from "@/lib/flows/graph/runner-core";
import { reworkClaimErrorResponse } from "@/lib/runs/rework-claim-http";
import {
  assertReworkRouteRunAndWorkspace,
  claimRunForRework,
} from "@/lib/runs/rework-claim-service";
import { maxConcurrentRunsCap } from "@/lib/scheduler";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { interactiveTaskLaunchRecoveryAuthority } from "@/lib/tasks/launch-continuation";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

// FIXME(any): dual drizzle-orm peer-dep variants — Db handle.
type Db = any;

const log = pino({
  name: "api-rework-claim-claim",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    // Auth-first: authenticate and clear the forced-password-change gate before
    // any resource lookup, so a must-change account cannot probe run existence.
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

    // Authorize BEFORE `loadRun` parses the pinned manifest, so a malformed
    // stored revision stays invisible to non-members.
    if (auth.runKind !== "scratch") {
      await requireProjectAction(projectId, "answerHitl");
    }

    // Pre-check run & workspace eligibility BEFORE `loadProjectRun` so
    // removed/missing workspaces and non-flow runs surface the
    // documented 409 PRECONDITION rather than 503 or a false 404.
    const preCheck = await assertReworkRouteRunAndWorkspace(db, runId, "claim");

    if (!preCheck) {
      return NextResponse.json(
        { code: "PRECONDITION", message: `run not found: ${runId}` },
        { status: 404 },
      );
    }

    let recoveryAuthority;

    if (preCheck.status === "Failed" || preCheck.status === "Crashed") {
      assertInteractiveLaunchOrigin(req);
      await requireProjectAction(projectId, "recoverRun");
      const principal = await interactiveTaskLaunchPrincipal();

      recoveryAuthority = interactiveTaskLaunchRecoveryAuthority(principal);
    }

    let loaded;

    try {
      loaded = await loadRun(db, runId);
    } catch (err) {
      if (
        isMaisterError(err) &&
        err.code === "PRECONDITION" &&
        !err.details?.reason
      ) {
        return NextResponse.json(
          { code: "PRECONDITION", message: `run not found: ${runId}` },
          { status: 404 },
        );
      }
      throw err;
    }

    // ADR-183 D9: keep the raw cap read in this route file (exempt list).
    const cap = maxConcurrentRunsCap();
    if (loaded.workspace.ownershipKind === "host_owned")
      await requireProjectAction(projectId, "readRepoFiles");
    const result = await claimRunForRework({
      db,
      runId,
      loaded,
      user,
      cap,
      recoveryAuthority,
    });

    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    const unavailable = runUnavailableTo404(err);

    if (unavailable) return unavailable;

    return reworkClaimErrorResponse(err, { runId, operation: "claim" }, log);
  }
}
