import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  parseSpaceJson,
  requireSpaceIdempotencyKey,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import {
  parseProposalRouteBody,
  validateResourceIds,
} from "@/lib/spaces/initiative-http";
import { decideSpaceReview } from "@/lib/spaces/review";
import { reviewDecisionSchema } from "@/lib/spaces/review-contract";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string; initiativeId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId, initiativeId } = await params;

    validateResourceIds(spaceId, initiativeId);
    const input = parseProposalRouteBody(
      reviewDecisionSchema,
      await parseSpaceJson(req),
    );
    const decision = await decideSpaceReview(
      getDb(),
      viewer,
      spaceId,
      initiativeId,
      input,
      requireSpaceIdempotencyKey(req),
    );

    return spaceJson(decision, decision.replayed ? 200 : 201);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/spaces/[spaceId]/initiatives/[initiativeId]/review-decisions",
    );
  }
}
