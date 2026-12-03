import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { privateJson, privateErrorResponse } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { isRunUnavailableError } from "@/lib/scratch-runs/visibility";
import { readRunStructuredAskOptions } from "@/lib/services/structured-ask-options";

type RouteParams = {
  params: Promise<{ runId: string; hitlRequestId: string; questionId: string }>;
};
const endpoint =
  "GET /api/runs/[runId]/hitl/[hitlRequestId]/lookup/[questionId]";

export async function GET(
  request: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    const page = await readRunStructuredAskOptions(
      getDb(),
      { kind: "session", id: user.id },
      await params,
      request.nextUrl.searchParams,
    );

    return privateJson(page);
  } catch (error) {
    if (
      isRunUnavailableError(error) ||
      (isMaisterError(error) &&
        error.details?.reason === "structured_ask_lookup_unavailable")
    )
      return privateJson(
        { code: "NOT_FOUND", message: "Lookup question is unavailable" },
        404,
      );

    return privateErrorResponse(error, endpoint);
  }
}
