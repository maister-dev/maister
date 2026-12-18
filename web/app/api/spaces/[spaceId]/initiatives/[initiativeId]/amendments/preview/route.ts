import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  spaceErrorResponse,
  spaceJson,
  parseSpaceJson,
} from "@/lib/spaces/http";
import { previewSpaceAmendment } from "@/lib/spaces/confirm";
import {
  validateResourceIds,
  parseProposalRouteBody,
} from "@/lib/spaces/initiative-http";
import { amendmentSelectionSchema } from "@/lib/spaces/proposal-contract";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string; initiativeId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId, initiativeId } = await params;

    validateResourceIds(spaceId, initiativeId);
    const body = parseProposalRouteBody(
      amendmentSelectionSchema,
      await parseSpaceJson(req),
    );
    const receipt = await previewSpaceAmendment(
      getDb(),
      viewer,
      spaceId,
      initiativeId,
      body,
    );

    return spaceJson(receipt);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/spaces/[spaceId]/initiatives/[initiativeId]/amendments/preview",
    );
  }
}
