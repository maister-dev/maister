import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { spaceErrorResponse, spaceJson } from "@/lib/spaces/http";
import { validateResourceIds } from "@/lib/spaces/initiative-http";
import { getSpaceReleaseSet } from "@/lib/spaces/release-set";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ releaseSetId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { releaseSetId } = await params;

    validateResourceIds(releaseSetId);

    return spaceJson(await getSpaceReleaseSet(getDb(), viewer, releaseSetId));
  } catch (error) {
    return spaceErrorResponse(error, "GET /api/release-sets/[releaseSetId]");
  }
}
