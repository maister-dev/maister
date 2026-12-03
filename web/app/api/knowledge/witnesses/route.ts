import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import { knowledgeOwnerSelection } from "@/lib/brain/knowledge-owner-selection";
import { listKnowledgeWitnesses } from "@/lib/brain/knowledge-witnesses";
import {
  knowledgeErrorResponse,
  knowledgeJson,
  knowledgeSessionPrincipal,
} from "@/lib/brain/knowledge-http";
import { requireKnowledgeQueryKeys } from "@/lib/brain/knowledge-url";
import { MaisterError } from "@/lib/errors";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const principal = await knowledgeSessionPrincipal();
    const params = request.nextUrl.searchParams;

    requireKnowledgeQueryKeys(params, ["owner", "q", "limit"]);

    const rawOwner = params.get("owner") ?? undefined;
    const owner = rawOwner ? knowledgeOwnerSelection(rawOwner) : undefined;
    const q = params.get("q") ?? undefined;
    const rawLimit = params.get("limit");
    let limit: number | undefined;

    if (rawLimit !== null && rawLimit !== "") {
      const parsed = Number(rawLimit);

      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
        throw new MaisterError("CONFIG", "Invalid witness list limit");
      }
      limit = parsed;
    }

    const items = await listKnowledgeWitnesses(getDb(), principal, {
      owner,
      q,
      limit,
    });

    return knowledgeJson({ items });
  } catch (error) {
    return knowledgeErrorResponse(error, "GET /api/knowledge/witnesses");
  }
}
