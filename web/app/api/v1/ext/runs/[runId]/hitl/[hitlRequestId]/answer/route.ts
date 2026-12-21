import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { extRunUnavailableTo404, visibleRunProjectResolver } from "@/app/api/v1/ext/runs/[runId]/ext-run-visibility";
import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { admitCompanyHitlRun, personalHitlReader } from "@/lib/runs/personal-hitl-reader";
import { readHitlAnswer } from "@/lib/services/read-hitl-answer";
import { handleExt } from "@/lib/tokens/ext-handler";

type Params = { params: Promise<{ runId: string; hitlRequestId: string }> };
const endpoint = "GET /api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/answer";

export async function GET(request: NextRequest, { params }: Params): Promise<NextResponse> {
  const { runId, hitlRequestId } = await params;
  const db = getDb();
  return handleExt(request, {
    scopeLabel: "hitl:read", requireScope: true, publicCredentials: ["P"],
    allowGlobalActorWithoutProject: true, admitProjectlessResource: admitCompanyHitlRun(runId),
    resolveProjectId: visibleRunProjectResolver(runId), endpoint, method: "GET", db,
  }, async ({ actor, projectId }) => {
    if (!personalHitlReader(actor)) return privateJson({ code: "UNAUTHORIZED", message: "Personal token required" }, 403);
    try {
      return privateJson(await readHitlAnswer(db, actor, projectId || null, runId, hitlRequestId));
    } catch (error) {
      return extRunUnavailableTo404(error) ?? privateErrorResponse(error, endpoint);
    }
  });
}
