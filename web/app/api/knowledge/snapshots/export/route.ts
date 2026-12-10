import type { NextRequest } from "next/server";

import { resolveRequestPublicOrigin } from "@/lib/auth/safe-redirect";
import { requireActiveSession } from "@/lib/authz";
import {
  knowledgeErrorResponse,
  knowledgeJson,
  readKnowledgeJson,
} from "@/lib/brain/knowledge-http";
import {
  exportWorkspaceSnapshot,
  previewWorkspaceExport,
  snapshotSelectionSchema,
} from "@/lib/brain/knowledge-snapshot";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";

export async function POST(request: NextRequest): Promise<Response> {
  try {
    const actor = {
      kind: "user" as const,
      userId: (await requireActiveSession()).id,
    };
    const selection = snapshotSelectionSchema.safeParse(
      await readKnowledgeJson(request),
    );

    if (!selection.success)
      throw new MaisterError(
        "CONFIG",
        "Select pages or folders in one project",
      );
    if (request.headers.get("accept") === "application/json")
      return knowledgeJson(
        await previewWorkspaceExport(getDb(), actor, selection.data),
      );
    const archive = await exportWorkspaceSnapshot(
      getDb(),
      actor,
      selection.data,
      resolveRequestPublicOrigin(request),
    );

    return new Response(new Uint8Array(archive), {
      headers: {
        "Cache-Control": "private, no-store",
        Vary: "Cookie, Authorization",
        "Content-Type": "application/zip",
        "Content-Disposition": 'attachment; filename="knowledge.zip"',
      },
    });
  } catch (error) {
    return knowledgeErrorResponse(
      error,
      "POST /api/knowledge/snapshots/export",
    );
  }
}
