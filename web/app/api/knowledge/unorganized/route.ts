import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import {
  knowledgeErrorResponse,
  knowledgeJson,
} from "@/lib/brain/knowledge-http";
import {
  listUnorganizedKnowledge,
  unorganizedQuerySchema,
} from "@/lib/brain/knowledge-unorganized";
import { requireKnowledgeQueryKeys } from "@/lib/brain/knowledge-url";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const owner = await requireActiveSession();
    const query = request.nextUrl.searchParams;

    requireKnowledgeQueryKeys(query, [
      "projectId",
      "q",
      "kind",
      "offset",
      "includeOrganized",
    ]);
    const parsed = unorganizedQuerySchema.safeParse(Object.fromEntries(query));

    if (!parsed.success)
      throw new MaisterError("CONFIG", "Invalid unorganized knowledge search");

    return knowledgeJson(
      await listUnorganizedKnowledge(getDb(), owner.id, parsed.data),
    );
  } catch (error) {
    return knowledgeErrorResponse(error, "GET /api/knowledge/unorganized");
  }
}
