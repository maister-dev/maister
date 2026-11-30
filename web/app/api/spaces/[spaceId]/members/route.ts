import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  parseSpaceJson,
  requireSpaceIfMatch,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import {
  parseProposalRouteBody,
  validateResourceIds,
} from "@/lib/spaces/initiative-http";
import { spaceMemberInviteBodySchema } from "@/lib/spaces/schemas";
import { inviteSpaceMember } from "@/lib/spaces/store";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string }> },
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { spaceId } = await params;

    validateResourceIds(spaceId);
    const revision = requireSpaceIfMatch(req);
    const body = parseProposalRouteBody(
      spaceMemberInviteBodySchema,
      await parseSpaceJson(req),
    );

    return spaceJson(
      await inviteSpaceMember(getDb(), actor, spaceId, revision, body),
    );
  } catch (error) {
    return spaceErrorResponse(error, "POST /api/spaces/[spaceId]/members");
  }
}
