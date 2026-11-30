import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { confirmSpaceDiscussionBind } from "@/lib/spaces/conversations";
import {
  parseSpaceJson,
  requireSpaceIdempotencyKey,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import { spaceDiscussionBindConfirmBodySchema } from "@/lib/spaces/schemas";

type RouteParams = { params: Promise<{ discussionId: string }> };

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { discussionId } = await params;
    const idempotencyKey = requireSpaceIdempotencyKey(req);
    const raw = await parseSpaceJson(req);
    const parsed = spaceDiscussionBindConfirmBodySchema.safeParse(raw);

    if (!parsed.success) {
      throw new MaisterError("CONFIG", "Invalid bind confirm payload");
    }

    const receipt = await confirmSpaceDiscussionBind(
      getDb(),
      actor,
      discussionId,
      idempotencyKey,
      parsed.data,
    );

    return spaceJson(receipt, 200);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/space-discussions/[discussionId]/binding/confirm",
    );
  }
}
