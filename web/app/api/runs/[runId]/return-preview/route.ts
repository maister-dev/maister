import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  previewAgentTaskReturn,
  returnPreviewBodySchema,
} from "@/lib/tasks/return-for-corrections";

const log = pino({
  name: "api-run-return-preview",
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
    await requireActiveSession();
    const principal = await interactiveTaskLaunchPrincipal();
    let rawBody: unknown = {};

    try {
      const text = await req.text();

      rawBody = text.trim().length > 0 ? JSON.parse(text) : {};
    } catch {
      return NextResponse.json(
        { code: "CONFIG", message: "invalid JSON body" },
        { status: 422 },
      );
    }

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

    const preview = await previewAgentTaskReturn(getDb(), principal, {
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
    if (isMaisterError(err)) {
      const details = safePreviewErrorDetails(err.details);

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
      "return preview failed",
    );

    return NextResponse.json(
      { code: "CRASH", message: "internal error" },
      { status: 500 },
    );
  }
}
