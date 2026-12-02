import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import {
  knowledgeFreshnessInputSchema,
  updateKnowledgeFreshness,
} from "@/lib/brain/knowledge-direct";
import {
  knowledgeErrorResponse,
  knowledgeJson,
  knowledgeSessionPrincipal,
  readKnowledgeJson,
} from "@/lib/brain/knowledge-http";
import { MaisterError } from "@/lib/errors";
import { postgresTextSchema } from "@/lib/text-schema";

type RouteParams = { params: Promise<{ recordId: string }> };

export async function POST(
  request: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const principal = await knowledgeSessionPrincipal();
    const { recordId } = await params;
    const parsed = knowledgeFreshnessInputSchema.safeParse(
      await readKnowledgeJson(request),
    );

    if (
      !parsed.success ||
      !postgresTextSchema.min(1).max(128).safeParse(recordId).success
    )
      throw new MaisterError(
        "CONFIG",
        "Invalid knowledge freshness override input",
      );

    return knowledgeJson(
      await updateKnowledgeFreshness(getDb(), principal, recordId, parsed.data),
    );
  } catch (error) {
    return knowledgeErrorResponse(
      error,
      "POST /api/knowledge/[recordId]/freshness",
    );
  }
}
