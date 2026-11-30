import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  parseSpaceJson,
  requireSpaceIdempotencyKey,
  spaceErrorResponse,
  spaceJson,
  requireSpaceIfMatch,
} from "@/lib/spaces/http";
import {
  parseProposalRouteBody,
  validateResourceIds,
} from "@/lib/spaces/initiative-http";
import { claimReleaseStepSchema } from "@/lib/spaces/release-step-contract";
import { claimSpaceReleaseStep } from "@/lib/spaces/release-steps";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ releaseSetId: string; stepId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { releaseSetId, stepId } = await params;

    validateResourceIds(releaseSetId, stepId);
    const key = requireSpaceIdempotencyKey(req);
    const body = parseProposalRouteBody(
      claimReleaseStepSchema,
      await parseSpaceJson(req),
    );

    return spaceJson(
      await claimSpaceReleaseStep(getDb(), viewer, releaseSetId, stepId, {
        ...body,
        revision: requireSpaceIfMatch(req),
        key,
      }),
      200,
    );
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/release-sets/[releaseSetId]/steps/[stepId]/claim",
    );
  }
}
