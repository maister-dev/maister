import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { getSpaceDiscussion } from "@/lib/spaces/conversations";
import { spaceErrorResponse, spaceJson } from "@/lib/spaces/http";

type RouteParams = { params: Promise<{ discussionId: string }> };

export async function GET(
  _req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { discussionId } = await params;
    const detail = await getSpaceDiscussion(getDb(), actor, discussionId);

    return spaceJson(detail, 200);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "GET /api/space-discussions/[discussionId]",
    );
  }
}
