import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { spaceErrorResponse, spaceJson } from "@/lib/spaces/http";
import { getSpaceProposal } from "@/lib/spaces/proposals";
import {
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
