import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  parseSpaceJson,
  requireSpaceIfMatch,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import {
  spaceReferenceLinkBodySchema,
  spaceUuidSchema,
} from "@/lib/spaces/schemas";
import { linkSpaceReference } from "@/lib/spaces/store";

type RouteParams = { params: Promise<{ spaceId: string }> };

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { spaceId } = await params;

    if (!spaceUuidSchema.safeParse(spaceId).success) {
      throw new MaisterError("CONFIG", "Invalid spaceId");
    }

    const expectedRevision = requireSpaceIfMatch(req);
    const raw = await parseSpaceJson(req);
    const parsed = spaceReferenceLinkBodySchema.safeParse(raw);

    if (!parsed.success) {
      throw new MaisterError("CONFIG", "Invalid Space reference payload");
    }

    const reference = await linkSpaceReference(
      getDb(),
      actor,
      spaceId,
      expectedRevision,
      parsed.data,
    );

    return spaceJson(reference, 201);
  } catch (error) {
    return spaceErrorResponse(error, "POST /api/spaces/[spaceId]/references");
  }
}
