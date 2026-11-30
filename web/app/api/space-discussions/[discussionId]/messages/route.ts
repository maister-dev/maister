import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  appendSpaceDiscussionMessage,
  listSpaceDiscussionMessages,
} from "@/lib/spaces/conversations";
import {
  parseSpaceJson,
  requireSpaceIdempotencyKey,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import {
  listSpaceDiscussionMessagesQuerySchema,
  spaceDiscussionMessageCreateBodySchema,
} from "@/lib/spaces/schemas";
import { dispatchSpaceDiscussionTurn } from "@/lib/spaces/scoped-turns";

type RouteParams = { params: Promise<{ discussionId: string }> };

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { discussionId } = await params;
    const { searchParams } = new URL(req.url);
    const parsed = listSpaceDiscussionMessagesQuerySchema.safeParse({
      afterSeq: searchParams.get("afterSeq") ?? undefined,
      beforeSeq: searchParams.get("beforeSeq") ?? undefined,
      anchorMessageId: searchParams.get("anchorMessageId") ?? undefined,
      limit: searchParams.get("limit") ?? undefined,
    });

    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        "Invalid discussion messages query parameters",
        { details: { reason: "invalid_cursor" } },
      );
    }

    const page = await listSpaceDiscussionMessages(
      getDb(),
      actor,
      discussionId,
      parsed.data,
    );

    return spaceJson(page, 200);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "GET /api/space-discussions/[discussionId]/messages",
    );
  }
}

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { discussionId } = await params;
    const idempotencyKey = requireSpaceIdempotencyKey(req);
    const raw = await parseSpaceJson(req);
    const parsed = spaceDiscussionMessageCreateBodySchema.safeParse(raw);

    if (!parsed.success) {
      throw new MaisterError("CONFIG", "Invalid discussion message payload");
    }

    const db = getDb();
    const result = await appendSpaceDiscussionMessage(
      db,
      actor,
      discussionId,
      idempotencyKey,
      parsed.data,
      {
        onTurnQueued: (turnId) => {
          void dispatchSpaceDiscussionTurn(db, turnId);
        },
      },
    );

    return spaceJson(result, 202);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/space-discussions/[discussionId]/messages",
    );
  }
}
