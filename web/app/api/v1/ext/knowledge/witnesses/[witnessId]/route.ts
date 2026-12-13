import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import { handleKnowledgeExt } from "@/lib/brain/knowledge-ext";
import { knowledgeJson } from "@/lib/brain/knowledge-http";
import {
  knowledgeRecordSelector,
  requireKnowledgeQueryKeys,
} from "@/lib/brain/knowledge-url";
import { readWorkspaceKnowledgeWitness } from "@/lib/brain/knowledge-workspace-sources";
import { getKnowledgeWitness } from "@/lib/brain/knowledge-witnesses";
import { MaisterError } from "@/lib/errors";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ witnessId: string }> },
): Promise<NextResponse> {
  return handleKnowledgeExt(
    request,
    "knowledge:read",
    "GET /api/v1/ext/knowledge/witnesses/[witnessId]",
    async (principal, spaceRead) => {
      const query = request.nextUrl.searchParams;

      requireKnowledgeQueryKeys(query, ["recordId", "recordRevision"]);
      const { recordId: witnessId } = knowledgeRecordSelector(
        (await params).witnessId,
        null,
      );

      if (spaceRead || query.has("recordId") || query.has("recordRevision")) {
        const record = knowledgeRecordSelector(
          query.get("recordId") ?? "",
          query.get("recordRevision"),
        );

        if (record.revision === undefined)
          throw new MaisterError(
            "CONFIG",
            "The referring knowledge revision is required",
          );

        return knowledgeJson(
          await readWorkspaceKnowledgeWitness(
            getDb(),
            principal,
            {
              witnessId,
              recordId: record.recordId,
              recordRevision: record.revision,
            },
            spaceRead,
          ),
        );
      }

      return knowledgeJson(
        await getKnowledgeWitness(getDb(), principal, witnessId),
      );
    },
    { librarian: "read", spaceLibrarian: "read" },
  );
}
