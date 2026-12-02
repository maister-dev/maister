import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import { getKnowledgeStatus } from "@/lib/brain/knowledge-direct";
import {
  knowledgeErrorResponse,
  knowledgeJson,
  knowledgeSessionPrincipal,
} from "@/lib/brain/knowledge-http";
import { requireKnowledgeQueryKeys } from "@/lib/brain/knowledge-url";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const principal = await knowledgeSessionPrincipal();

    requireKnowledgeQueryKeys(request.nextUrl.searchParams, ["projectId"]);
    const projectId =
      request.nextUrl.searchParams.get("projectId") ?? undefined;

    return knowledgeJson(
      await getKnowledgeStatus(getDb(), principal, { projectId }),
    );
  } catch (error) {
    return knowledgeErrorResponse(error, "GET /api/knowledge/status");
  }
}
