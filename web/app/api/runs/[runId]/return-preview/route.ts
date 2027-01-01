import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { taskMutationStatus, unavailableReturnResponse } from "@/lib/api/task-mutation-status";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { readOptionalBoundedJson } from "@/lib/http/bounded-json";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import {
  authorizeAgentTaskReturnAccess,
  previewAgentTaskReturn,
  returnPreviewBodySchema,
} from "@/lib/tasks/return-for-corrections";

const log = pino({
  name: "api-run-return-preview",
  level: process.env.LOG_LEVEL ?? "info",
});

const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" } as const;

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
    assertInteractiveLaunchOrigin(req);
    const principal = await interactiveTaskLaunchPrincipal();
    const db = getDb();

    await authorizeAgentTaskReturnAccess(db, principal, runId);

    const rawBody = await readOptionalBoundedJson(req, 128 * 1024);
    const parsed = returnPreviewBodySchema.safeParse(rawBody);

    if (!parsed.success) {
      return NextResponse.json(
        {
          code: "CONFIG",
          message: `invalid body: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        },
        { status: 422, headers: NO_STORE_HEADERS },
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
      headers: NO_STORE_HEADERS,
    });
  } catch (err) {
    if (isMaisterError(err)) {
      const unavailable = unavailableReturnResponse(err);

      if (unavailable) return unavailable;
      const details = safePreviewErrorDetails(err.details);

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
      "return preview failed",
    );

    return NextResponse.json(
      { code: "CRASH", message: "internal error" },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}
