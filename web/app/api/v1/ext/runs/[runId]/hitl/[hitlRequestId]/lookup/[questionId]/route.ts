import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import {
  extRunUnavailableTo404,
  visibleRunProjectResolver,
} from "@/app/api/v1/ext/runs/[runId]/ext-run-visibility";
import { privateJson, privateErrorResponse } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { admitCompanyHitlRun } from "@/lib/runs/personal-hitl-reader";
import { readRunStructuredAskOptions } from "@/lib/services/structured-ask-options";
import { handleExt } from "@/lib/tokens/ext-handler";

type RouteParams = {
  params: Promise<{ runId: string; hitlRequestId: string; questionId: string }>;
};
const endpoint =
  "GET /api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/lookup/[questionId]";

export async function GET(
  request: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const selectors = await params;
  const db = getDb();

  return handleExt(
    request,
    {
      scopeLabel: "hitl:read",
      requireScope: true,
      allowGlobalActorWithoutProject: true,
      admitProjectlessResource: admitCompanyHitlRun(selectors.runId),
      resolveProjectId: visibleRunProjectResolver(selectors.runId),
      endpoint,
      method: "GET",
      db,
    },
    async ({ actor }) => {
      try {
        const page = await readRunStructuredAskOptions(
          db,
          { kind: "token", actor },
          selectors,
          request.nextUrl.searchParams,
        );

        return privateJson(page);
      } catch (error) {
        const hidden = extRunUnavailableTo404(error);

        if (hidden) return hidden;
        if (
          isMaisterError(error) &&
          error.details?.reason === "structured_ask_lookup_unavailable"
        )
          return privateJson(
            { code: "NOT_FOUND", message: "Lookup question is unavailable" },
            404,
          );

        return privateErrorResponse(error, endpoint);
      }
    },
  );
}
