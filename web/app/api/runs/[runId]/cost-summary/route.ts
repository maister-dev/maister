import "server-only";

import { NextResponse } from "next/server";
import pino from "pino";

import { runUnavailableTo404 } from "@/app/api/runs/[runId]/workbench-lifecycle/route-utils";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import { getRunCostSummary, getRunTreeCostSummary } from "@/lib/queries/run";
import { loadRunChangeSummaryAccess } from "@/lib/runs/change-summary";
import { unavailableScratchRun } from "@/lib/scratch-runs/visibility";

const log = pino({
  name: "api-run-cost-summary",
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

  log.error({ runId, err: message }, "GET /api/runs/[runId]/cost-summary");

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

    const access = await loadRunChangeSummaryAccess(runId, user.id);

    // A project-less local-package assistant run (ADR-097) is not addressable
    // through this project-scoped route — the Studio assistant surfaces its own
    // live token-budget meter in the docked panel header.
    if (!access || !access.projectId) {
      throw unavailableScratchRun();
    }

    await requireProjectAction(
      access.projectId,
      access.runKind === "scratch" ? "readScratchRun" : "readBoard",
    );

    if (new URL(req.url).searchParams.get("scope") === "run") {
      return NextResponse.json(await getRunCostSummary(runId));
    }

    // ADR-165 (T8.3): the tree roll-up rides the SAME response, and is present
    // ONLY for a tree root that has children — a non-root run yields no tree
    // facts at all rather than a total that merely equals its own.
    const [summary, tree] = await Promise.all([
      getRunCostSummary(runId),
      getRunTreeCostSummary(runId),
    ]);

    return NextResponse.json(tree ? { ...summary, tree } : summary);
  } catch (err) {
    return errorResponse(err, runId);
  }
}
