import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { taskMutationStatus, unavailableReturnResponse } from "@/lib/api/task-mutation-status";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";
import {
  authorizeAgentTaskReturnAccess,
  returnSubmitBodySchema,
  submitAgentTaskReturn,
} from "@/lib/tasks/return-for-corrections";

const log = pino({
  name: "api-run-return",
  level: process.env.LOG_LEVEL ?? "info",
});

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" } as const;

function safeReturnErrorDetails(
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
  if (typeof details.runId === "string") out.runId = details.runId;
  if (typeof details.taskId === "string") out.taskId = details.taskId;

  return Object.keys(out).length > 0 ? out : undefined;
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ runId: string }> },
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    await requireActiveSession();
    assertInteractiveLaunchOrigin(req);
    const principal = await interactiveTaskLaunchPrincipal();
    const db = getDb();

    await authorizeAgentTaskReturnAccess(db, principal, runId);

    const requestKey = req.headers.get("idempotency-key")?.trim() ?? "";

    if (!requestKey || requestKey.length > 256) {
      return NextResponse.json(
        {
          code: "CONFIG",
          message: "Idempotency-Key header (1..256 chars) is required",
        },
        { status: 422, headers: NO_STORE_HEADERS },
      );
    }

    const rawBody = await readBoundedJson(req, 128 * 1024);
    const parsed = returnSubmitBodySchema.safeParse(rawBody);

    if (!parsed.success) {
      return NextResponse.json(
        {
          code: "CONFIG",
          message: `invalid body: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        },
        { status: 422, headers: NO_STORE_HEADERS },
      );
    }

    const result = await submitAgentTaskReturn(
      db,
      principal,
      {
        runId,
        expectedPreviewDigest: parsed.data.expectedPreviewDigest,
        expectedTaskRevision: parsed.data.expectedTaskRevision,
        expectedTargetRevision: parsed.data.expectedTargetRevision,
        feedbackCommentIds: parsed.data.feedbackCommentIds,
        instructions: parsed.data.instructions,
        reopenCompletedTask: parsed.data.reopenCompletedTask,
        continueExistingBranch: parsed.data.continueExistingBranch,
      },
      requestKey,
    );

    wakeAcceptedTaskLaunch(db, result.receipt);

    return NextResponse.json(result, {
      status: result.kind === "replayed" ? 200 : 201,
      headers: NO_STORE_HEADERS,
    });
  } catch (err) {
    if (isMaisterError(err)) {
      const unavailable = unavailableReturnResponse(err);

      if (unavailable) return unavailable;
      const details = safeReturnErrorDetails(err.details);

      return NextResponse.json(
        {
          code: err.code,
          message: err.message,
          ...(details ? { details } : {}),
        },
        { status: taskMutationStatus(err), headers: NO_STORE_HEADERS },
      );
    }

    log.error(
      { error: err instanceof Error ? err.name : "unknown" },
      "return submission failed",
    );

    return NextResponse.json(
      { code: "CRASH", message: "internal error" },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}
