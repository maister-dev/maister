import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { readSpaceQuestionOptions } from "@/lib/spaces/conversations";
import { spaceErrorResponse, spaceJson } from "@/lib/spaces/http";

const endpoint =
  "GET /api/space-discussions/[discussionId]/messages/[messageId]/question/lookup/[questionId]";

export async function GET(
  request: NextRequest,
  {
    params,
  }: {
    params: Promise<{
      discussionId: string;
      messageId: string;
      questionId: string;
    }>;
  },
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { discussionId, messageId, questionId } = await params;

    return spaceJson(
      await readSpaceQuestionOptions(
        getDb(),
        actor,
        discussionId,
        messageId,
        questionId,
        request.nextUrl.searchParams,
      ),
    );
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.details?.reason === "structured_ask_lookup_unavailable"
    )
      return spaceJson(
        { code: "NOT_FOUND", message: "Lookup question is unavailable" },
        404,
      );

    return spaceErrorResponse(error, endpoint);
  }
}
