import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { spaceErrorResponse, spaceJson } from "@/lib/spaces/http";
import { listSpaceInitiatives } from "@/lib/spaces/initiatives";
import {
  validateResourceIds,
  parsePositiveRevision,
} from "@/lib/spaces/initiative-http";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId } = await params;

    validateResourceIds(spaceId);
    const limit = req.nextUrl.searchParams.get("limit");
    const cursor = req.nextUrl.searchParams.get("cursor") ?? undefined;

    return spaceJson(
      await listSpaceInitiatives(getDb(), viewer, spaceId, {
        limit: limit === null ? undefined : parsePositiveRevision(limit),
        cursor,
      }),
    );
  } catch (error) {
    return spaceErrorResponse(error, "GET /api/spaces/[spaceId]/initiatives");
  }
}
