import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { readPrivateQuestionOptions } from "@/lib/librarian/questions";

const endpoint = "GET /api/librarian/cards/[cardId]/lookup/[questionId]";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ cardId: string; questionId: string }> },
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { cardId, questionId } = await params;

    return privateJson(
      await readPrivateQuestionOptions(
        getDb(),
        actor,
        cardId,
        questionId,
        request.nextUrl.searchParams,
      ),
    );
  } catch (error) {
    if (
      isMaisterError(error) &&
      [
        "not_found",
        "structured_ask_lookup_unavailable",
        "question_closed",
      ].includes(String(error.details?.reason))
    )
      return privateJson(
        { code: "NOT_FOUND", message: "Lookup question is unavailable" },
        404,
      );

    return privateErrorResponse(error, endpoint);
  }
}
