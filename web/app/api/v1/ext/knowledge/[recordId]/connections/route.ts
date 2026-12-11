import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import { knowledgeJson } from "@/lib/brain/knowledge-http";
import { handleKnowledgeExt } from "@/lib/brain/knowledge-ext";
import { traverseKnowledgeConnections } from "@/lib/brain/knowledge-navigation";
import { knowledgeConnectionsFromUrl } from "@/lib/brain/knowledge-url";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ recordId: string }> },
): Promise<NextResponse> {
  return handleKnowledgeExt(
    request,
    "knowledge:read",
    "GET /api/v1/ext/knowledge/[recordId]/connections",
    async (principal, spaceRead) =>
      knowledgeJson(
        await traverseKnowledgeConnections(
          getDb(),
          principal,
          knowledgeConnectionsFromUrl(
            (await params).recordId,
            request.nextUrl.searchParams,
          ),
          spaceRead,
        ),
      ),
    {
      installation: true,
      librarian: "read",
      spaceLibrarian: "read",
      scratch: "read",
    },
  );
}
