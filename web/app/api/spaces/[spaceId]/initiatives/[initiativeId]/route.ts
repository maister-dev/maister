import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { spaceErrorResponse, spaceJson } from "@/lib/spaces/http";
import { getSpaceInitiative } from "@/lib/spaces/initiatives";
import { validateResourceIds } from "@/lib/spaces/initiative-http";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ spaceId: string; initiativeId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId, initiativeId } = await params;

    validateResourceIds(spaceId, initiativeId);

    return spaceJson(
      await getSpaceInitiative(getDb(), viewer, spaceId, initiativeId),
    );
  } catch (error) {
    return spaceErrorResponse(
      error,
      "GET /api/spaces/[spaceId]/initiatives/[initiativeId]",
    );
  }
}
