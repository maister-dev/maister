import { requireLocalProjectPath } from "@/lib/project-source";
import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { runUnavailableTo404 } from "@/app/api/runs/[runId]/workbench-lifecycle/route-utils";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { getRunDetail } from "@/lib/queries/run";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { listTree, repoRelPathSchema } from "@/lib/worktree";

const log = pino({
  name: "api-run-files",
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

  log.error({ runId, err: message }, "GET /api/runs/[runId]/files");

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const user = await requireActiveSession();

    const detail = await getRunDetail(runId);

    if (!detail) {
      throw unavailableScratchRun();
    }

    const authorizeScratchRead =
      detail.runKind === "scratch"
        ? () =>
            authorizeProjectScratchRun(
              getDb(),
              runId,
              user.id,
              "readRepoFiles",
              { authMode: "session" },
            )
        : undefined;

    if (authorizeScratchRead) {
      await authorizeScratchRead();
    } else {
      await requireProjectAction(detail.projectId, "readRepoFiles");
    }
    const recipient = { kind: "user" as const, userId: user.id };

    await assertRunKnowledgeDisclosure(getDb(), recipient, runId);

    const path = new URL(req.url).searchParams.get("path") ?? "";

    if (path !== "" && !repoRelPathSchema.safeParse(path).success) {
      throw new MaisterError("CONFIG", "invalid path");
    }

    if (detail.addressedCheckout || detail.worktreePath === null)
      return NextResponse.json(
        {
          code: "PRECONDITION",
          message: "File browsing requires a local worktree",
          details: { reason: "workspace_protocol_unsupported" },
        },
        { status: 409, headers: { "cache-control": "private, no-store" } },
      );
    const tree = await listTree({
      repo: requireLocalProjectPath(detail.worktreePath, "runs/[runId]/files/route"),
      ref: detail.branch,
      dir: path,
    });

    await assertRunKnowledgeDisclosure(getDb(), recipient, runId);
    await authorizeScratchRead?.();

    if (tree === null) {
      return NextResponse.json({ message: "not found" }, { status: 404 });
    }

    return NextResponse.json(tree);
  } catch (err) {
    return errorResponse(err, runId);
  }
}
