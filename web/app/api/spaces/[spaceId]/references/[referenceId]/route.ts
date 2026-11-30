import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  requireSpaceIfMatch,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import { spaceUuidSchema } from "@/lib/spaces/schemas";
import { unlinkSpaceReference } from "@/lib/spaces/store";

type RouteParams = {
  params: Promise<{ spaceId: string; referenceId: string }>;
};

export async function DELETE(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { spaceId, referenceId } = await params;

    if (
      !spaceUuidSchema.safeParse(spaceId).success ||
      !spaceUuidSchema.safeParse(referenceId).success
    ) {
      throw new MaisterError("CONFIG", "Invalid spaceId or referenceId");
    }

    const expectedRevision = requireSpaceIfMatch(req);
    const result = await unlinkSpaceReference(
      getDb(),
      actor,
      spaceId,
      referenceId,
      expectedRevision,
    );

    return spaceJson(result, 200);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "DELETE /api/spaces/[spaceId]/references/[referenceId]",
    );
  }
}
