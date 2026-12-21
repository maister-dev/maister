import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { hitlRequests, runs } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  assertReviewDecision,
  isReviewSchema,
} from "@/lib/flows/hitl-validate";
import { readBoundedJson } from "@/lib/http/bounded-json";
import {
  assertReviewFeedbackPresent,
  buildReviewFeedbackPreview,
} from "@/lib/review-comments/feedback-packet";
import { assertNoActiveGateChatTurn } from "@/lib/services/gate-chat";
import { authorizeReviewFeedback, HUMAN_HITL_SCOPE, lockPersonalHumanAnswer } from "@/lib/services/human-hitl-authority";
import {
  assertPersonalReviewWorkspaceReady,
  isSpecialPlanReview,
} from "@/lib/services/personal-hitl-review";
import { handleExt } from "@/lib/tokens/ext-handler";
import { runProjectResolver } from "@/lib/tokens/run-project";

const endpoint =
  "POST /api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/review-feedback-preview";
const body = z.strictObject({ response: z.record(z.string(), z.unknown()) });

type RouteParams = {
  params: Promise<{ runId: string; hitlRequestId: string }>;
};

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId, hitlRequestId } = await params;
  const db = getDb();

  return handleExt(
    req,
    {
      scopeLabel: HUMAN_HITL_SCOPE,
      requireScope: true,
      resolveProjectId: runProjectResolver(runId),
      method: "POST",
      endpoint,
      db,
    },
    async ({ actor, projectId }) => {
      try {
        if (
          actor.tokenKind !== "user" ||
          actor.projectId !== null ||
          actor.ownerUserId === null
        )
          throw new MaisterError(
            "UNAUTHORIZED",
            "Preview requires a global personal token",
          );
        const [row] = await db
          .select({
            schema: hitlRequests.schema,
            status: runs.status,
            dirtyResolution: hitlRequests.dirtyResolution,
          })
          .from(hitlRequests)
          .innerJoin(runs, eq(runs.id, hitlRequests.runId))
          .where(
            and(
              eq(runs.id, runId),
              eq(runs.projectId, projectId),
              eq(hitlRequests.id, hitlRequestId),
              eq(hitlRequests.kind, "human"),
              isNull(hitlRequests.response),
              isNull(hitlRequests.respondedAt),
            ),
          );

        if (!row)
          return privateJson(
            { code: "NOT_FOUND", message: "Review gate is unavailable" },
            404,
          );
        if (
          !isReviewSchema(row.schema) ||
          isSpecialPlanReview(row.schema) ||
          !["NeedsInput", "NeedsInputIdle"].includes(row.status)
        )
          throw new MaisterError(
            "PRECONDITION",
            "Ordinary open review gate required",
          );
        const parsed = body.safeParse(await readBoundedJson(req, 32768));

        if (!parsed.success)
          throw new MaisterError("CONFIG", "Invalid review candidate");
        const authorize = () => db.transaction(async (tx) => {
          const responder = await lockPersonalHumanAnswer(tx, actor.tokenId);
          if (responder.ownerUserId !== actor.ownerUserId)
            throw new MaisterError("UNAUTHORIZED", "Review preview credential owner changed");
          await authorizeReviewFeedback(tx, runId, projectId, responder);
        });

        await authorize();
        const decision = assertReviewDecision(parsed.data.response, row.schema);

        if (!decision.reworkTarget)
          throw new MaisterError(
            "NEEDS_INPUT",
            "Preview requires a rework decision",
          );
        await assertNoActiveGateChatTurn(db, hitlRequestId);
        await assertPersonalReviewWorkspaceReady(
          db,
          runId,
          row.dirtyResolution,
        );
        const preview = await buildReviewFeedbackPreview({
          db,
          runId,
          hitlRequestId,
          response: parsed.data.response,
        });

        assertReviewFeedbackPresent({
          packet: preview.feedback,
          schema: row.schema,
          response: parsed.data.response,
        });
        await authorize();

        return privateJson({
          reviewSourceFingerprint: preview.reviewSource.fingerprint,
          reviewFeedbackFingerprint: preview.feedback.fingerprint,
          ...(preview.reworkTargets ? { reworkTargets: preview.reworkTargets } : {}),
          ...(preview.confirmationFingerprint
            ? { confirmationFingerprint: preview.confirmationFingerprint }
            : {}),
        });
      } catch (error) {
        if (isMaisterError(error) && error.code === "NEEDS_INPUT")
          return privateJson({ code: error.code, message: error.message }, 422);

        return privateErrorResponse(error, endpoint);
      }
    },
  );
}
