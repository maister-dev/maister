import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import { knowledgeJson } from "@/lib/brain/knowledge-http";
import { handleKnowledgeExt } from "@/lib/brain/knowledge-ext";
import { browseKnowledgeFolders } from "@/lib/brain/knowledge-navigation";
import { knowledgeFolderFromUrl } from "@/lib/brain/knowledge-url";

export async function GET(request: NextRequest): Promise<NextResponse> {
  return handleKnowledgeExt(
    request,
    "knowledge:read",
    "GET /api/v1/ext/knowledge/folders",
    async (principal, spaceRead) =>
      knowledgeJson(
        await browseKnowledgeFolders(
          getDb(),
          principal,
          knowledgeFolderFromUrl(request.nextUrl.searchParams),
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
