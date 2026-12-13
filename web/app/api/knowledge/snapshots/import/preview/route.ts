import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import {
  knowledgeJson,
  knowledgeErrorResponse,
} from "@/lib/brain/knowledge-http";
import { previewWorkspaceSnapshot } from "@/lib/brain/knowledge-snapshot";
import { readSnapshotUpload } from "@/lib/brain/knowledge-snapshot-http";
import { getDb } from "@/lib/db/client";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const actor = {
      kind: "user" as const,
      userId: (await requireActiveSession()).id,
    };
    const { form: _form, ...input } = await readSnapshotUpload(request);

    return knowledgeJson(await previewWorkspaceSnapshot(getDb(), actor, input));
  } catch (error) {
    return knowledgeErrorResponse(
      error,
      "POST /api/knowledge/snapshots/import/preview",
    );
  }
}
