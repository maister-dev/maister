import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  spaceErrorResponse,
  spaceJson,
  parseSpaceJson,
} from "@/lib/spaces/http";
import { previewSpaceProposal } from "@/lib/spaces/confirm";
import {
  validateResourceIds,
  parseProposalRouteBody,
} from "@/lib/spaces/initiative-http";
import { proposalSelectionSchema } from "@/lib/spaces/proposal-contract";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ discussionId: string; proposalId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { discussionId, proposalId } = await params;

    validateResourceIds(discussionId, proposalId);
    const body = parseProposalRouteBody(
      proposalSelectionSchema,
      await parseSpaceJson(req),
    );
    const receipt = await previewSpaceProposal(
      getDb(),
      viewer,
      discussionId,
      proposalId,
      body,
    );

    return spaceJson(receipt);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/space-discussions/[discussionId]/proposals/[proposalId]/preview",
    );
  }
}
