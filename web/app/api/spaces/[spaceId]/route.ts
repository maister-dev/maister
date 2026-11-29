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
import { spacePatchBodySchema, spaceUuidSchema } from "@/lib/spaces/schemas";
import { getSpace, updateSpace } from "@/lib/spaces/store";

type RouteParams = { params: Promise<{ spaceId: string }> };

export async function GET(
  _req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { spaceId } = await params;
    const detail = await getSpace(getDb(), actor, spaceId);

    return spaceJson(detail, 200);
  } catch (error) {
    return spaceErrorResponse(error, "GET /api/spaces/[spaceId]");
  }
}

export async function PATCH(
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
    const parsed = spacePatchBodySchema.safeParse(raw);

    if (!parsed.success) {
      throw new MaisterError("CONFIG", "Invalid Space update payload");
    }

    const updated = await updateSpace(
      getDb(),
      actor,
      spaceId,
      expectedRevision,
      parsed.data,
    );

    return spaceJson(updated, 200);
  } catch (error) {
    return spaceErrorResponse(error, "PATCH /api/spaces/[spaceId]");
  }
}
