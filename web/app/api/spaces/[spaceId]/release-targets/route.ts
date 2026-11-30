import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  parseSpaceJson,
  requireSpaceIdempotencyKey,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import {
  parseProposalRouteBody,
  validateResourceIds,
} from "@/lib/spaces/initiative-http";
import {
  listSpaceReleaseTargets,
  createSpaceReleaseTarget,
} from "@/lib/spaces/release-set";
import { releaseTargetSchema } from "@/lib/spaces/release-contract";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId } = await params;

    validateResourceIds(spaceId);
    const projectId = req.nextUrl.searchParams.get("projectId");

    if (projectId !== null) validateResourceIds(projectId);

    return spaceJson(
      await listSpaceReleaseTargets(
        getDb(),
        viewer,
        spaceId,
        projectId ?? undefined,
      ),
    );
  } catch (error) {
    return spaceErrorResponse(
      error,
      "GET /api/spaces/[spaceId]/release-targets",
    );
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId } = await params;

    validateResourceIds(spaceId);
    const body = parseProposalRouteBody(
      releaseTargetSchema,
      await parseSpaceJson(req),
    );
    const receipt = await createSpaceReleaseTarget(
      getDb(),
      viewer,
      spaceId,
      body,
      requireSpaceIdempotencyKey(req),
    );

    return spaceJson(receipt.result, receipt.replayed ? 200 : 201);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/spaces/[spaceId]/release-targets",
    );
  }
}
