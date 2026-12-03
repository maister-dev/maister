import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import { getKnowledgeRecord } from "@/lib/brain/knowledge-records";
import {
  directKnowledgeUpdateSchema,
  updateDirectKnowledgeRecord,
} from "@/lib/brain/knowledge-direct";
import {
  knowledgeRecordSelector,
  requireKnowledgeQueryKeys,
} from "@/lib/brain/knowledge-url";
import {
  knowledgeSessionPrincipal,
  knowledgeJson,
  knowledgeErrorResponse,
  readKnowledgeJson,
} from "@/lib/brain/knowledge-http";
import { MaisterError } from "@/lib/errors";
import { postgresTextSchema } from "@/lib/text-schema";

type RouteParams = { params: Promise<{ recordId: string }> };

export async function GET(
  request: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const principal = await knowledgeSessionPrincipal();
    const { recordId } = await params;

    requireKnowledgeQueryKeys(request.nextUrl.searchParams, ["revision"]);
    const selector = knowledgeRecordSelector(
      recordId,
      request.nextUrl.searchParams.get("revision"),
    );

    return knowledgeJson(
      await getKnowledgeRecord(getDb(), principal, selector),
    );
  } catch (error) {
    return knowledgeErrorResponse(error, "GET /api/knowledge/[recordId]");
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const principal = await knowledgeSessionPrincipal();
    const { recordId } = await params;
    const parsed = directKnowledgeUpdateSchema.safeParse(
      await readKnowledgeJson(request),
    );

    if (
      !parsed.success ||
      !postgresTextSchema.min(1).max(128).safeParse(recordId).success
    )
      throw new MaisterError("CONFIG", "Invalid direct knowledge update input");

    const result = await updateDirectKnowledgeRecord(
      getDb(),
      principal,
      recordId,
      parsed.data,
    );

    return knowledgeJson(result.record);
  } catch (error) {
    return knowledgeErrorResponse(error, "PATCH /api/knowledge/[recordId]");
  }
}
