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
  spaceMemberSetBodySchema,
  spaceUuidSchema,
} from "@/lib/spaces/schemas";
import { removeSpaceMember, setSpaceMember } from "@/lib/spaces/store";

type RouteParams = { params: Promise<{ spaceId: string; userId: string }> };

export async function PUT(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { spaceId, userId } = await params;

    if (
      !spaceUuidSchema.safeParse(spaceId).success ||
      !spaceUuidSchema.safeParse(userId).success
    ) {
      throw new MaisterError("CONFIG", "Invalid spaceId or userId");
    }

    const expectedRevision = requireSpaceIfMatch(req);
    const raw = await parseSpaceJson(req);
    const parsed = spaceMemberSetBodySchema.safeParse(raw);

    if (!parsed.success) {
      throw new MaisterError("CONFIG", "Invalid Space member payload");
    }

    const member = await setSpaceMember(
      getDb(),
      actor,
      spaceId,
      userId,
      expectedRevision,
      parsed.data,
    );

    return spaceJson(member, 200);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "PUT /api/spaces/[spaceId]/members/[userId]",
    );
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { spaceId, userId } = await params;

    if (
      !spaceUuidSchema.safeParse(spaceId).success ||
      !spaceUuidSchema.safeParse(userId).success
    ) {
      throw new MaisterError("CONFIG", "Invalid spaceId or userId");
    }

    const expectedRevision = requireSpaceIfMatch(req);
    const result = await removeSpaceMember(
      getDb(),
      actor,
      spaceId,
      userId,
      expectedRevision,
    );

    return spaceJson(result, 200);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "DELETE /api/spaces/[spaceId]/members/[userId]",
    );
  }
}
