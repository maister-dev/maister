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
import { releaseActionSchema } from "@/lib/spaces/release-contract";
import { actOnReleaseSet } from "@/lib/spaces/release-steps";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ releaseSetId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { releaseSetId } = await params;

    validateResourceIds(releaseSetId);
    const key = requireSpaceIdempotencyKey(req);
    const body = parseProposalRouteBody(
      releaseActionSchema,
      await parseSpaceJson(req),
    );

    return spaceJson(
      await actOnReleaseSet(getDb(), viewer, releaseSetId, body.action, key),
      202,
    );
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/release-sets/[releaseSetId]/actions",
    );
  }
}
