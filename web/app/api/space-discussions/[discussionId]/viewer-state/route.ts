import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { updateSpaceDiscussionViewerState } from "@/lib/spaces/conversations";
import {
  parseSpaceJson,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import { spaceDiscussionViewerStateBodySchema } from "@/lib/spaces/schemas";

type RouteParams = { params: Promise<{ discussionId: string }> };

export async function PUT(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { discussionId } = await params;
    const raw = await parseSpaceJson(req);
    const parsed = spaceDiscussionViewerStateBodySchema.safeParse(raw);

    if (!parsed.success) {
      throw new MaisterError("CONFIG", "Invalid viewer state update payload");
    }

    const updated = await updateSpaceDiscussionViewerState(
      getDb(),
      actor,
      discussionId,
      parsed.data,
    );

    return spaceJson(updated, 200);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "PUT /api/space-discussions/[discussionId]/viewer-state",
    );
  }
}
