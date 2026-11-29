import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { bindArtifactCriterionEvidence } from "@/lib/spaces/evidence";
import {
  parseSpaceJson,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import {
  parseProposalRouteBody,
  validateResourceIds,
} from "@/lib/spaces/initiative-http";
import { criterionEvidenceSchema } from "@/lib/spaces/review-contract";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string; initiativeId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId, initiativeId } = await params;

    validateResourceIds(spaceId, initiativeId);
    const input = parseProposalRouteBody(
      criterionEvidenceSchema,
      await parseSpaceJson(req),
    );
    const reviewBasisId = await bindArtifactCriterionEvidence(
      getDb(),
      viewer,
      spaceId,
      initiativeId,
      input,
    );

    return spaceJson({ reviewBasisId });
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/spaces/[spaceId]/initiatives/[initiativeId]/evidence",
    );
  }
}
