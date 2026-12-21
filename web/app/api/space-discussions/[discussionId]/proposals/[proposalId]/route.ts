import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { directProposalSchema } from "@/lib/spaces/proposal-contract";
import {
  parseSpaceJson,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import { editProposalInTx, getSpaceProposal } from "@/lib/spaces/proposals";
import {
  parseProposalRouteBody,
  validateResourceIds,
  parsePositiveRevision,
} from "@/lib/spaces/initiative-http";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ discussionId: string; proposalId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { discussionId, proposalId } = await params;

    validateResourceIds(discussionId, proposalId);
    const rawRevision = req.nextUrl.searchParams.get("revision");
    const revision =
      rawRevision === null ? undefined : parsePositiveRevision(rawRevision);

    return spaceJson(
      await getSpaceProposal(
        getDb(),
        viewer,
        discussionId,
        proposalId,
        revision,
      ),
    );
  } catch (error) {
    return spaceErrorResponse(
      error,
      "GET /api/space-discussions/[discussionId]/proposals/[proposalId]",
    );
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ discussionId: string; proposalId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { discussionId, proposalId } = await params;

    validateResourceIds(discussionId, proposalId);
    const body = parseProposalRouteBody(
      directProposalSchema,
      await parseSpaceJson(req),
    );

    return spaceJson(
      await getDb().transaction((tx) =>
        editProposalInTx(tx, viewer, discussionId, proposalId, body),
      ),
    );
  } catch (error) {
    return spaceErrorResponse(
      error,
      "PATCH /api/space-discussions/[discussionId]/proposals/[proposalId]",
    );
  }
}
