import "server-only";

import { NextResponse } from "next/server";
import pino from "pino";

import { runUnavailableTo404 } from "@/app/api/runs/[runId]/workbench-lifecycle/route-utils";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import {
  getRunChangeSummary,
  loadRunChangeSummaryAccess,
  parseRunChangeSummaryScope,
} from "@/lib/runs/change-summary";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";

const log = pino({
  name: "api-run-change-summary",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

function httpStatusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "CONFIG":
      return 400;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    default:
      return 500;
  }
}

function errorResponse(err: unknown, runId: string): NextResponse {
  const unavailable = runUnavailableTo404(err);

  if (unavailable) return unavailable;
  if (isMaisterError(err)) {
    return NextResponse.json(
      { code: err.code, message: err.message },
      { status: httpStatusForCode(err.code) },
    );
  }

  const message = err instanceof Error ? err.message : String(err);

  log.error({ runId, err: message }, "GET /api/runs/[runId]/change-summary");

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

export async function GET(
  req: Request,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const user = await requireActiveSession();

    const scope = parseRunChangeSummaryScope(
      new URL(req.url).searchParams.get("scope"),
    );
    const access = await loadRunChangeSummaryAccess(runId, user.id);

    // A project-less local-package assistant run (ADR-097) is not addressable
    // through this project-scoped summary route — its diff is the Studio
    // editor's git-working-tree view, not a project workspace diff.
    if (!access || !access.projectId) {
      throw unavailableScratchRun();
    }

    await requireProjectAction(
      access.projectId,
      access.runKind === "scratch" ? "readScratchRun" : "readBoard",
    );
    const recipient = { kind: "user" as const, userId: user.id };

    await assertRunKnowledgeDisclosure(getDb(), recipient, runId);

    const summary = await getRunChangeSummary({
      runId,
      scope,
      signal: req.signal,
    });

    if (!summary) {
      throw unavailableScratchRun();
    }

    await assertRunKnowledgeDisclosure(getDb(), recipient, runId);
    if (access.runKind === "scratch")
      await authorizeProjectScratchRun(
        getDb(),
        runId,
        user.id,
        "readScratchRun",
        {
          authMode: "session",
        },
      );

    return NextResponse.json(summary);
  } catch (err) {
    return errorResponse(err, runId);
  }
}
