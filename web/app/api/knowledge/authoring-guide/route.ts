import "server-only";

import type { NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import {
  knowledgeErrorResponse,
  knowledgeJson,
} from "@/lib/brain/knowledge-http";
import { getDb } from "@/lib/db/client";
import { readMemoryAuthoringSettings } from "@/lib/memory-authoring/settings";

export async function GET(): Promise<NextResponse> {
  try {
    // Every active owner can open the guide from their private editor.
    await requireActiveSession();
    const settings = await readMemoryAuthoringSettings(getDb());

    return knowledgeJson(settings.authoringGuide);
  } catch (error) {
    return knowledgeErrorResponse(error, "GET /api/knowledge/authoring-guide");
  }
}
