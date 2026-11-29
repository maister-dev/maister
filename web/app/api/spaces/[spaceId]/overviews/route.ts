import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { spaceErrorResponse, spaceJson } from "@/lib/spaces/http";
import { getSpaceOverview } from "@/lib/spaces/overview";
import { spaceOverviewQuerySchema } from "@/lib/spaces/schemas";

type RouteParams = { params: Promise<{ spaceId: string }> };

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { spaceId } = await params;
    const { searchParams } = new URL(req.url);
    const parsed = spaceOverviewQuerySchema.safeParse({
      groupBy: searchParams.get("groupBy") ?? undefined,
      limit: searchParams.get("limit") ?? undefined,
      cursor: searchParams.get("cursor") ?? undefined,
    });

    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        "Invalid Space overview query parameters",
        { details: { reason: "invalid_cursor" } },
      );
    }

    const overview = await getSpaceOverview(
      getDb(),
      actor,
      spaceId,
      parsed.data,
    );

    return spaceJson(overview, 200);
  } catch (error) {
    return spaceErrorResponse(error, "GET /api/spaces/[spaceId]/overviews");
  }
}
