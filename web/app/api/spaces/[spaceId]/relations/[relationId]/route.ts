import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { z } from "zod";

import { parseProposalRouteBody } from "@/lib/spaces/initiative-http";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { deleteSpaceRelation } from "@/lib/spaces/confirm";
import { spaceErrorResponse, spaceJson } from "@/lib/spaces/http";
import { validateResourceIds } from "@/lib/spaces/initiative-http";

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string; relationId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId, relationId } = await params;

    validateResourceIds(spaceId, relationId);
    const generation = parseProposalRouteBody(
      z.coerce.number().int().positive(),
      req.nextUrl.searchParams.get("expectedScopeGeneration"),
    );

    await deleteSpaceRelation(getDb(), viewer, spaceId, relationId, generation);

    return spaceJson({ ok: true });
  } catch (error) {
    return spaceErrorResponse(
      error,
      "DELETE /api/spaces/[spaceId]/relations/[relationId]",
    );
  }
}
