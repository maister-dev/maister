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
import { confirmSpaceProposal } from "@/lib/spaces/confirm";
import {
  validateResourceIds,
  parseProposalRouteBody,
} from "@/lib/spaces/initiative-http";
import { spaceProposalConfirmSchema } from "@/lib/spaces/proposal-contract";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ discussionId: string; proposalId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { discussionId, proposalId } = await params;

    validateResourceIds(discussionId, proposalId);
    const body = parseProposalRouteBody(
      spaceProposalConfirmSchema,
      await parseSpaceJson(req),
    );
    const receipt = await confirmSpaceProposal(
      getDb(),
      viewer,
      discussionId,
      proposalId,
      body,
      requireSpaceIdempotencyKey(req),
    );

    return spaceJson(receipt, receipt.created ? 201 : 200);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/space-discussions/[discussionId]/proposals/[proposalId]/confirm",
    );
  }
}
