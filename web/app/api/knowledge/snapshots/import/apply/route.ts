import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import {
  knowledgeJson,
  knowledgeErrorResponse,
} from "@/lib/brain/knowledge-http";
import { applyWorkspaceSnapshot } from "@/lib/brain/knowledge-snapshot";
import { readSnapshotApply } from "@/lib/brain/knowledge-snapshot-http";
import { getDb } from "@/lib/db/client";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const actor = {
      kind: "user" as const,
      userId: (await requireActiveSession()).id,
    };

    return knowledgeJson(
      await applyWorkspaceSnapshot(
        getDb(),
        actor,
        await readSnapshotApply(request),
      ),
    );
  } catch (error) {
    return knowledgeErrorResponse(
      error,
      "POST /api/knowledge/snapshots/import/apply",
    );
  }
}
