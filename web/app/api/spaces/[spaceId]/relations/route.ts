import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { createSpaceRelation } from "@/lib/spaces/confirm";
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
import { spaceNativeRelationSchema } from "@/lib/spaces/proposal-contract";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId } = await params;

    validateResourceIds(spaceId);
    const body = parseProposalRouteBody(
      spaceNativeRelationSchema,
      await parseSpaceJson(req),
    );

    return spaceJson(
      await createSpaceRelation(
        getDb(),
        viewer,
        spaceId,
        body,
        requireSpaceIdempotencyKey(req),
      ),
      201,
    );
  } catch (error) {
    return spaceErrorResponse(error, "POST /api/spaces/[spaceId]/relations");
  }
}
