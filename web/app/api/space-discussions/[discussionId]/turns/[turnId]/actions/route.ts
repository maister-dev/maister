import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  parseSpaceJson,
  requireSpaceIdempotencyKey,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import { spaceDiscussionTurnActionBodySchema } from "@/lib/spaces/schemas";
import { actOnSpaceDiscussionTurn } from "@/lib/spaces/scoped-turns";

type RouteParams = {
  params: Promise<{ discussionId: string; turnId: string }>;
};

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const idempotencyKey = requireSpaceIdempotencyKey(req);
    const { discussionId, turnId } = await params;
    const raw = await parseSpaceJson(req);
    const parsed = spaceDiscussionTurnActionBodySchema.safeParse(raw);

    if (!parsed.success) {
      throw new MaisterError("CONFIG", "Invalid turn action request body");
    }

    const turn = await actOnSpaceDiscussionTurn(
      getDb(),
      actor,
      discussionId,
      turnId,
      idempotencyKey,
      parsed.data,
    );

    return spaceJson(turn, 200);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/space-discussions/[discussionId]/turns/[turnId]/actions",
    );
  }
}
