import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { spaceNotFound } from "@/lib/spaces/access";
import { readSpaceReviewBasis } from "@/lib/spaces/evidence";
import { spaceErrorResponse, spaceJson } from "@/lib/spaces/http";
import { validateResourceIds } from "@/lib/spaces/initiative-http";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string; initiativeId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId, initiativeId } = await params;
    const basisId = req.nextUrl.searchParams.get("reviewBasisId");

    validateResourceIds(
      spaceId,
      initiativeId,
      ...(basisId === null ? [] : [basisId]),
    );
    const basis = await readSpaceReviewBasis(
      getDb(),
      viewer,
      spaceId,
      initiativeId,
      basisId ?? undefined,
    );

    if (!basis) throw spaceNotFound();

    return spaceJson(basis);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "GET /api/spaces/[spaceId]/initiatives/[initiativeId]/review-basis",
    );
  }
}
