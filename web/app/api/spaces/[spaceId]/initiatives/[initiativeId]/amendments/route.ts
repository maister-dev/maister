import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  spaceErrorResponse,
  spaceJson,
  parseSpaceJson,
  requireSpaceIdempotencyKey,
} from "@/lib/spaces/http";
import { amendSpaceInitiative } from "@/lib/spaces/confirm";
import {
  validateResourceIds,
  parseProposalRouteBody,
} from "@/lib/spaces/initiative-http";
import { spaceInitiativeAmendmentSchema } from "@/lib/spaces/proposal-contract";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string; initiativeId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId, initiativeId } = await params;

    validateResourceIds(spaceId, initiativeId);
    const body = parseProposalRouteBody(
      spaceInitiativeAmendmentSchema,
      await parseSpaceJson(req),
    );
    const receipt = await amendSpaceInitiative(
      getDb(),
      viewer,
      spaceId,
      initiativeId,
      body,
      requireSpaceIdempotencyKey(req),
    );

    return spaceJson(receipt, receipt.created ? 201 : 200);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/spaces/[spaceId]/initiatives/[initiativeId]/amendments",
    );
  }
}
