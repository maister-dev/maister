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
  listSpaceReleaseSets,
  createSpaceReleaseSet,
} from "@/lib/spaces/release-set";
import { releaseSetSchema } from "@/lib/spaces/release-contract";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ spaceId: string; initiativeId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId, initiativeId } = await params;

    validateResourceIds(spaceId, initiativeId);

    return spaceJson(
      await listSpaceReleaseSets(getDb(), viewer, spaceId, initiativeId),
    );
  } catch (error) {
    return spaceErrorResponse(
      error,
      "GET /api/spaces/[spaceId]/initiatives/[initiativeId]/release-sets",
    );
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string; initiativeId: string }> },
): Promise<NextResponse> {
  try {
    const viewer = await requireActiveSession();
    const { spaceId, initiativeId } = await params;

    validateResourceIds(spaceId, initiativeId);
    const body = parseProposalRouteBody(
      releaseSetSchema,
      await parseSpaceJson(req),
    );
    const receipt = await createSpaceReleaseSet(
      getDb(),
      viewer,
      spaceId,
      initiativeId,
      body,
      requireSpaceIdempotencyKey(req),
    );

    return spaceJson(receipt.result, receipt.replayed ? 200 : 201);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/spaces/[spaceId]/initiatives/[initiativeId]/release-sets",
    );
  }
}
