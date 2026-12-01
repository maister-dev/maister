import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { answerSpaceDiscussionQuestion } from "@/lib/spaces/conversations";
import { spaceErrorResponse, spaceJson } from "@/lib/spaces/http";
import { dispatchSpaceDiscussionTurn } from "@/lib/spaces/scoped-turns";
import { spaceUuidSchema } from "@/lib/spaces/schemas";
import { spaceQuestionAnswerInput } from "@/lib/spaces/structured-ask-contract";

const endpoint =
  "POST /api/space-discussions/[discussionId]/messages/[messageId]/question/answer";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ discussionId: string; messageId: string }> },
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { discussionId, messageId } = await params;

    if (!spaceUuidSchema.safeParse(messageId).success)
      throw new MaisterError("PRECONDITION", "Space question is unavailable", {
        details: { reason: "discussion_not_found" },
      });
    const parsed = spaceQuestionAnswerInput.safeParse(
      await readBoundedJson(request, 32768),
    );

    if (!parsed.success)
      throw new MaisterError("CONFIG", "Invalid Space answer");
    const db = getDb();

    await answerSpaceDiscussionQuestion(
      db,
      actor,
      discussionId,
      messageId,
      parsed.data,
      (turnId) => {
        void dispatchSpaceDiscussionTurn(db, turnId);
      },
    );

    return spaceJson({ questionId: messageId, state: "accepted" }, 202);
  } catch (error) {
    if (isMaisterError(error) && error.code === "NEEDS_INPUT")
      return spaceJson({ code: error.code, message: error.message }, 422);

    return spaceErrorResponse(error, endpoint);
  }
}
