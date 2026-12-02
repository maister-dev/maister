import "server-only";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import {
  mediaIntentKey,
  recoverUserWorkspaceMedia,
  workspaceMediaReceipt,
} from "@/lib/services/workspace-media";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ runId: string; intentKey: string }> },
) {
  try {
    const { runId, intentKey } = await params;
    const user = await requireActiveSession();
    if (!mediaIntentKey.safeParse(intentKey).success)
      return privateJson({ message: "not found" }, 404);
    const publication = await recoverUserWorkspaceMedia(getDb(), {
      runId,
      userId: user.id,
      intentKey,
      signal: request.signal,
    });
    return privateJson(workspaceMediaReceipt(publication));
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.details?.reason === "resource_unavailable"
    )
      return privateJson({ message: "not found" }, 404);
    if (isMaisterError(error) && error.details?.reason === "invalid_media")
      return privateJson(
        {
          code: error.code,
          message: error.message,
          details: { reason: "invalid_media" },
        },
        422,
      );

    return privateErrorResponse(
      error,
      "GET /api/runs/[runId]/attachments/intents/[intentKey]",
    );
  }
}
