import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import { wakeAcceptedTaskLaunch } from "@/lib/tasks/launch-wake";
import {
  returnSubmitBodySchema,
  submitAgentTaskReturn,
} from "@/lib/tasks/return-for-corrections";

const log = pino({
  name: "api-run-return",
  level: process.env.LOG_LEVEL ?? "info",
});

function httpStatus(code: string): number {
  if (code === "UNAUTHENTICATED") return 401;
  if (
    code === "UNAUTHORIZED" ||
    code === "PASSWORD_CHANGE_REQUIRED" ||
    code === "ACCOUNT_INACTIVE"
  ) {
    return 403;
  }
  if (code === "NOT_FOUND") return 404;
  if (code === "CONFIG") return 422;
  if (code === "PRECONDITION" || code === "CONFLICT") return 409;
  if (code === "EXECUTOR_UNAVAILABLE") return 503;

  return 500;
}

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
    const requestKey = req.headers.get("idempotency-key")?.trim() ?? "";

    if (!requestKey || requestKey.length > 256) {
      return NextResponse.json(
        {
          code: "CONFIG",
          message: "Idempotency-Key header (1..256 chars) is required",
        },
        { status: 422 },
      );
    }

    let rawBody: unknown;

    try {
      rawBody = await req.json();
    } catch {
      return NextResponse.json(
        { code: "CONFIG", message: "invalid JSON body" },
        { status: 422 },
      );
    }

    const parsed = returnSubmitBodySchema.safeParse(rawBody);

    if (!parsed.success) {
      return NextResponse.json(
        {
          code: "CONFIG",
          message: `invalid body: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        },
        { status: 422 },
      );
    }

    const db = getDb();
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

    if (result.kind === "transferred") {
      wakeAcceptedTaskLaunch(db, result.receipt);
    }

    return NextResponse.json(result, {
      status: result.kind === "replayed" ? 200 : 201,
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (err) {
    if (isMaisterError(err)) {
      const details = safeReturnErrorDetails(err.details);

      return NextResponse.json(
        {
          code: err.code,
          message: err.message,
          ...(details ? { details } : {}),
        },
        { status: httpStatus(err.code) },
      );
    }

    log.error(
      { runId, error: err instanceof Error ? err.message : String(err) },
      "return submission failed",
    );

    return NextResponse.json(
      { code: "CRASH", message: "internal error" },
      { status: 500 },
    );
  }
}
