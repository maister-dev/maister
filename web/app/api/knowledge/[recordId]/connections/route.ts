import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import {
  knowledgeErrorResponse,
  knowledgeJson,
  knowledgeSessionPrincipal,
} from "@/lib/brain/knowledge-http";
import { traverseKnowledgeConnections } from "@/lib/brain/knowledge-navigation";
import { knowledgeConnectionsFromUrl } from "@/lib/brain/knowledge-url";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ recordId: string }> },
): Promise<NextResponse> {
  try {
    const principal = await knowledgeSessionPrincipal();

    return knowledgeJson(
      await traverseKnowledgeConnections(
        getDb(),
        principal,
        knowledgeConnectionsFromUrl(
          (await params).recordId,
          request.nextUrl.searchParams,
        ),
      ),
    );
  } catch (error) {
    return knowledgeErrorResponse(
      error,
      "GET /api/knowledge/[recordId]/connections",
    );
  }
}
