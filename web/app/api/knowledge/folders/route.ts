import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import {
  knowledgeErrorResponse,
  knowledgeJson,
  knowledgeSessionPrincipal,
} from "@/lib/brain/knowledge-http";
import { browseKnowledgeFolders } from "@/lib/brain/knowledge-navigation";
import { knowledgeFolderFromUrl } from "@/lib/brain/knowledge-url";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const principal = await knowledgeSessionPrincipal();

    return knowledgeJson(
      await browseKnowledgeFolders(
        getDb(),
        principal,
        knowledgeFolderFromUrl(request.nextUrl.searchParams),
      ),
    );
  } catch (error) {
    return knowledgeErrorResponse(error, "GET /api/knowledge/folders");
  }
}
