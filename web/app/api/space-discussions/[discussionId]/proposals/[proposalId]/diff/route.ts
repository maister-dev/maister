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
import { previewProposalEdit } from "@/lib/spaces/proposals";
import {
  parseProposalRouteBody,
  validateResourceIds,
} from "@/lib/spaces/initiative-http";

export async function POST(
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
        previewProposalEdit(tx, viewer, discussionId, proposalId, body),
      ),
    );
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/space-discussions/[discussionId]/proposals/[proposalId]/diff",
    );
  }
}
