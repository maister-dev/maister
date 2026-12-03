import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import {
  createDirectKnowledgeRecord,
  directKnowledgeCreateSchema,
} from "@/lib/brain/knowledge-direct";
import {
  knowledgeErrorResponse,
  knowledgeJson,
  knowledgeSessionPrincipal,
  readKnowledgeJson,
} from "@/lib/brain/knowledge-http";
import { MaisterError } from "@/lib/errors";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const principal = await knowledgeSessionPrincipal();
    const parsed = directKnowledgeCreateSchema.safeParse(
      await readKnowledgeJson(request),
    );

    if (!parsed.success)
      throw new MaisterError(
        "CONFIG",
        "Invalid direct knowledge creation input",
      );

    const result = await createDirectKnowledgeRecord(
      getDb(),
      principal,
      parsed.data,
    );

    return knowledgeJson(result.record, result.duplicate ? 200 : 201);
  } catch (error) {
    return knowledgeErrorResponse(error, "POST /api/knowledge/records");
  }
}
