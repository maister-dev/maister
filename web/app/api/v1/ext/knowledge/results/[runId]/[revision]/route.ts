import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import { handleKnowledgeExt } from "@/lib/brain/knowledge-ext";
import { knowledgeJson } from "@/lib/brain/knowledge-http";
import {
  knowledgeRecordSelector,
  requireKnowledgeQueryKeys,
} from "@/lib/brain/knowledge-url";
import { readWorkspaceRunResult } from "@/lib/brain/knowledge-workspace-sources";
import { MaisterError } from "@/lib/errors";
import { retainedResultRevision } from "@/lib/run-results/retained-result";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ runId: string; revision: string }> },
): Promise<NextResponse> {
  return handleKnowledgeExt(
    request,
    "knowledge:read",
    "GET /api/v1/ext/knowledge/results/[runId]/[revision]",
    async (principal, spaceRead) => {
      const query = request.nextUrl.searchParams;

      requireKnowledgeQueryKeys(query, ["recordId", "recordRevision"]);
      const record = knowledgeRecordSelector(
        query.get("recordId") ?? "",
        query.get("recordRevision"),
      );
      const result = await params;

      if (record.revision === undefined)
        throw new MaisterError(
          "CONFIG",
          "The referring knowledge revision is required",
        );
      const source = knowledgeRecordSelector(result.runId, result.revision);

      return knowledgeJson(
        await readWorkspaceRunResult(
          getDb(),
          principal,
          {
            recordId: record.recordId,
            recordRevision: record.revision,
            runId: source.recordId,
            revision: retainedResultRevision(result.revision),
          },
          spaceRead,
        ),
      );
    },
    {
      installation: true,
      librarian: "read",
      spaceLibrarian: "read",
      scratch: "read",
    },
  );
}
