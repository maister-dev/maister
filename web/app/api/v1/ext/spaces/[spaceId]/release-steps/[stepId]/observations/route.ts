import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveUserById } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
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
import { releaseObservationSchema } from "@/lib/spaces/release-step-contract";
import {
  observeSpaceReleaseStep,
  resolveExternalReleaseStep,
} from "@/lib/spaces/release-steps";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";

const endpoint =
  "/api/v1/ext/spaces/[spaceId]/release-steps/[stepId]/observations";

export function POST(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string; stepId: string }> },
): Promise<NextResponse> {
  return handleOwnedExt(
    req,
    {
      endpoint,
      method: "POST",
      scopeLabel: "spaces:release:observe",
      publicCredentials: ["P", "U"],
    },
    async ({ actor }) => {
      if (actor.tokenKind !== "user" || !actor.ownerUserId)
        throw new MaisterError(
          "UNAUTHORIZED",
          "Observer credentials must have an active human principal",
        );
      const { spaceId, stepId } = await params;

      validateResourceIds(spaceId, stepId);
      const db = getDb();
      const user = await requireActiveUserById(actor.ownerUserId);
      const releaseId = await resolveExternalReleaseStep(
        db,
        user,
        spaceId,
        stepId,
        actor.projectId,
      );
      const body = parseProposalRouteBody(
        releaseObservationSchema,
        await parseSpaceJson(req),
      );
      const result = await observeSpaceReleaseStep(
        db,
        user,
        releaseId,
        stepId,
        body,
        requireSpaceIdempotencyKey(req),
        actor.tokenId,
      );

      return spaceJson(result, result.replayed ? 200 : 201);
    },
    (error) => spaceErrorResponse(error, `POST ${endpoint}`),
  );
}
