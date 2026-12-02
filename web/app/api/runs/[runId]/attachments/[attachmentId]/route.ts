import "server-only";

import { z } from "zod";

import { isPdfReviewCandidate } from "../../../../../../../runtime/passive-media-profile";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { readPublishedRunMedia } from "@/lib/services/workspace-media";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ runId: string; attachmentId: string }> },
) {
  try {
    const { runId, attachmentId } = await params;
    const user = await requireActiveSession();
    if (!z.uuid().safeParse(attachmentId).success)
      return privateJson({ message: "not found" }, 404);
    const { name, sha256, mediaType, byteSize, generation } = await readPublishedRunMedia(
      getDb(),
      { runId, attachmentId, userId: user.id },
    );

    return privateJson({
      attachmentId,
      name,
      generation,
      ...(isPdfReviewCandidate(name) && { previewMediaType: "application/pdf" }),
      representations: [{ kind: "original", mediaType, byteSize, sha256 }],
    });
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.details?.reason === "resource_unavailable"
    )
      return privateJson({ message: "not found" }, 404);

    return privateErrorResponse(
      error,
      "GET /api/runs/[runId]/attachments/[attachmentId]",
    );
  }
}
