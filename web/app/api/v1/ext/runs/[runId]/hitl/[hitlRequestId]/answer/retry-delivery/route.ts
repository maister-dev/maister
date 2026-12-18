import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { extRunUnavailableTo404, visibleRunProjectResolver } from "@/app/api/v1/ext/runs/[runId]/ext-run-visibility";
import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { hitlRequests } from "@/lib/db/schema";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { personalHitlReader } from "@/lib/runs/personal-hitl-reader";
import { respondToHitl } from "@/lib/services/hitl";
import { readHitlAnswer } from "@/lib/services/read-hitl-answer";
import { handleExt } from "@/lib/tokens/ext-handler";
import { tokenHasScope } from "@/lib/tokens/scopes";

type Params = { params: Promise<{ runId: string; hitlRequestId: string }> };
const endpoint = "POST /api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/answer/retry-delivery";
const input = z.object({ acceptedId: z.string().min(1).max(256) }).strict();

export async function POST(request: NextRequest, { params }: Params): Promise<NextResponse> {
  const { runId, hitlRequestId } = await params;
  const db = getDb();
  return handleExt(request, {
    scopeLabel: "hitl:respond:human", requireScope: true, publicCredentials: ["P"],
    resolveProjectId: visibleRunProjectResolver(runId), endpoint, method: "POST", db,
  }, async ({ actor, projectId }) => {
    if (!personalHitlReader(actor) || !tokenHasScope(actor.scopes, "hitl:read") ||
        !actor.scopes.includes("hitl:respond:human"))
      return privateJson({ code: "UNAUTHORIZED", message: "Personal Human and status grants required" }, 403);
    try {
      if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
        return privateJson({ code: "CONFIG", message: "Use application/json" }, 415);
      const parsed = input.safeParse(await readBoundedJson(request, 2048));
      if (!parsed.success) return privateJson({ code: "CONFIG", message: "Supply only acceptedId" }, 422);
      const { acceptedId } = parsed.data;
      const read = () => readHitlAnswer(db, actor, projectId, runId, hitlRequestId);
      const receipt = await read();
      if (!("acceptedId" in receipt) || receipt.acceptedId !== acceptedId || receipt.state !== "accepted")
        return privateJson({ code: "CONFLICT", message: "This acceptance is unavailable for delivery" }, 409);
      if (!receipt.sameCredential)
        return privateJson({ code: "UNAUTHORIZED", message: "Use the winning personal credential" }, 403);
      if (receipt.delivery === "delivered") return privateJson(receipt);
      if (!receipt.retryAllowed)
        return privateJson({ code: "UNAUTHORIZED", message: "Delivery requires its native owner" }, 403);
      const [original] = await db.select().from(hitlRequests).where(and(
        eq(hitlRequests.id, hitlRequestId), eq(hitlRequests.runId, runId), eq(hitlRequests.acceptedId, acceptedId),
      ));
      if (!original) return privateJson({ code: "CONFLICT", message: "Acceptance is unavailable" }, 409);
      const permission = original.kind === "permission";
      const option = z.object({ optionId: z.string().min(1) }).safeParse(original.response);
      if (permission && !option.success)
        return privateJson({ code: "CONFLICT", message: "Stored permission choice unavailable" }, 409);
      const result = await respondToHitl({
        runId, hitlRequestId,
        body: permission && option.success ? option.data : { retryDelivery: true },
      }, permission ? {
        kind: "api_token", tokenId: actor.tokenId, ownerUserId: actor.ownerUserId,
        publicCredential: "P", label: actor.actorLabel, projectId,
      } : {
        kind: "user", userId: actor.ownerUserId, personalTokenId: actor.tokenId,
        label: actor.actorLabel, preauthorizedProjectId: projectId,
      }, { db, recovery: { acceptedId, tokenId: actor.tokenId, ownerUserId: actor.ownerUserId, original } });
      if (!result.ok) return privateJson({
        code: result.status === 503 ? "EXECUTOR_UNAVAILABLE" : "CONFLICT",
        message: "Read the current answer receipt before retrying delivery",
      }, result.status);
      return privateJson(await read(), result.status);
    } catch (error) {
      return extRunUnavailableTo404(error) ?? privateErrorResponse(error, endpoint);
    }
  });
}
