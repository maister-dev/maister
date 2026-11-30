import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { deleteSpaceRelation } from "@/lib/spaces/confirm";
import { spaceErrorResponse, spaceJson } from "@/lib/spaces/http";
import { validateResourceIds } from "@/lib/spaces/initiative-http";

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ spaceId: string; relationId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId, relationId } = await params;

    validateResourceIds(spaceId, relationId);
    await deleteSpaceRelation(getDb(), viewer, spaceId, relationId);

    return spaceJson({ ok: true });
  } catch (error) {
    return spaceErrorResponse(
      error,
      "DELETE /api/spaces/[spaceId]/relations/[relationId]",
    );
  }
}
