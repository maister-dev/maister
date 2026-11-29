import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { and, eq } from "drizzle-orm";

import { requireActiveUserById } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { spaceReleaseSteps } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { spaceNotFound } from "@/lib/spaces/access";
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
import { observeSpaceReleaseStep } from "@/lib/spaces/release-steps";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";

const endpoint =
  "/api/v1/ext/spaces/[spaceId]/release-steps/[stepId]/observations";

export function POST(
  req: NextRequest,
  { params }: { params: Promise<{ spaceId: string; stepId: string }> },
): Promise<NextResponse> {
  return handleOwnedExt(
    req,
    { endpoint, method: "POST", scopeLabel: "spaces:release:observe" },
    async ({ actor }) => {
      if (actor.tokenKind !== "user" || !actor.ownerUserId)
        throw new MaisterError(
          "UNAUTHORIZED",
          "Observer credentials must have an active human principal",
        );
      const { spaceId, stepId } = await params;

      validateResourceIds(spaceId, stepId);
      const db = getDb();
      const [step] = await db
        .select({
          releaseId: spaceReleaseSteps.releaseSetId,
          projectId: spaceReleaseSteps.projectId,
        })
        .from(spaceReleaseSteps)
        .where(
          and(
            eq(spaceReleaseSteps.spaceId, spaceId),
            eq(spaceReleaseSteps.id, stepId),
          ),
        );

      if (!step || (actor.projectId && actor.projectId !== step.projectId))
        throw spaceNotFound();
      const user = await requireActiveUserById(actor.ownerUserId);
      const body = parseProposalRouteBody(
        releaseObservationSchema,
        await parseSpaceJson(req),
      );
      const result = await observeSpaceReleaseStep(
        db,
        user,
        step.releaseId,
        stepId,
        body,
        requireSpaceIdempotencyKey(req),
        actor.tokenId,
      );

      return spaceJson(result, 202);
    },
    (error) => spaceErrorResponse(error, `POST ${endpoint}`),
  );
}
