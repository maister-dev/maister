import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { z } from "zod";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { spaceErrorResponse, spaceJson } from "@/lib/spaces/http";
import { listSpaceInitiatives } from "@/lib/spaces/initiatives";
import {
  validateResourceIds,
  parsePositiveRevision,
} from "@/lib/spaces/initiative-http";
import { SPACE_INITIATIVE_STATUSES } from "@/lib/spaces/types";
import { MaisterError } from "@/lib/errors";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId } = await params;

    validateResourceIds(spaceId);
    const limit = req.nextUrl.searchParams.get("limit");
    const status = z
      .enum(SPACE_INITIATIVE_STATUSES)
      .optional()
      .safeParse(req.nextUrl.searchParams.get("status") ?? undefined);

    if (!status.success)
      throw new MaisterError("CONFIG", "Invalid initiative status");
    const cursor = req.nextUrl.searchParams.get("cursor") ?? undefined;

    return spaceJson(
      await listSpaceInitiatives(getDb(), viewer, spaceId, {
        limit: limit === null ? undefined : parsePositiveRevision(limit),
        cursor,
        status: status.data,
      }),
    );
  } catch (error) {
    return spaceErrorResponse(error, "GET /api/spaces/[spaceId]/initiatives");
  }
}
