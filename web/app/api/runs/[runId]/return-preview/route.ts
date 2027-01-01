import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { runUnavailableTo404 } from "../workbench-lifecycle/route-utils";

import { taskMutationStatus } from "@/lib/api/task-mutation-status";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { readOptionalBoundedJson } from "@/lib/http/bounded-json";
import {
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import {
  previewAgentTaskReturn,
  returnPreviewBodySchema,
} from "@/lib/tasks/return-for-corrections";

const log = pino({
  name: "api-run-return-preview",
  level: process.env.LOG_LEVEL ?? "info",
});

function safePreviewErrorDetails(
  details: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!details) return undefined;
  const out: Record<string, unknown> = {};

  if (typeof details.reason === "string") out.reason = details.reason;
  if (Array.isArray(details.blockers)) {
    out.blockers = details.blockers.filter(
      (item): item is string => typeof item === "string",
    );
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ runId: string }> },
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const user = await requireActiveSession();
    assertInteractiveLaunchOrigin(req);
    const db = getDb();
    const authorized = await authorizeProjectScratchRun(
      db,
      runId,
      user.id,
      "editTask",
      { allowMissingScratchRowForNonScratch: true, authMode: "session" },
    );

    if (!authorized.projectId) {
      throw unavailableScratchRun();
    }
    await requireProjectAction(authorized.projectId, "launchRun");
    await requireProjectAction(authorized.projectId, "readRepoFiles");

    const principal = await interactiveTaskLaunchPrincipal();
    const rawBody = await readOptionalBoundedJson(req, 128 * 1024);
    const parsed = returnPreviewBodySchema.safeParse(rawBody);

    if (!parsed.success) {
      return NextResponse.json(
        {
          code: "CONFIG",
          message: `invalid body: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        },
        { status: 422 },
      );
    }

    const preview = await previewAgentTaskReturn(db, principal, {
      runId,
      feedbackCommentIds: parsed.data.feedbackCommentIds,
      instructions: parsed.data.instructions,
      continueExistingBranch: parsed.data.continueExistingBranch,
    });

    return NextResponse.json(preview, {
      status: 200,
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (err) {
    const unavailable = runUnavailableTo404(err);

    if (unavailable) return unavailable;
    if (isMaisterError(err)) {
      const details = safePreviewErrorDetails(err.details);

      return NextResponse.json(
        {
          code: err.code,
          message: err.message,
          ...(details ? { details } : {}),
        },
        { status: taskMutationStatus(err) },
      );
    }

    log.error(
      { runId, error: err instanceof Error ? err.name : "unknown" },
      "return preview failed",
    );

    return NextResponse.json(
      { code: "CRASH", message: "internal error" },
      { status: 500 },
    );
  }
}
