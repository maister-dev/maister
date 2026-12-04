import "server-only";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import {
  authorizeRunBoundPublisher,
  RUN_ATTACHMENT_PUBLISH_SCOPE,
} from "@/lib/product-workspace/artifact-publisher";
import { readScopedRunMedia } from "@/lib/services/scoped-media-publication";
import { workspaceMediaReceipt } from "@/lib/services/workspace-media";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";

const endpoint = "/api/v1/ext/runs/[runId]/attachments/intents/[intentKey]";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ runId: string; intentKey: string }> },
): Promise<Response> {
  const { runId, intentKey } = await params;
  return handleOwnedExt(
    request,
    { endpoint, method: "GET", scopeLabel: RUN_ATTACHMENT_PUBLISH_SCOPE },
    async ({ actor }) => {
      const db = getDb();
      const publisher = await authorizeRunBoundPublisher(
        db,
        actor,
        runId,
        RUN_ATTACHMENT_PUBLISH_SCOPE,
      );
      const publication = await readScopedRunMedia(
        db,
        publisher,
        intentKey,
        request.signal,
      );

      return privateJson(workspaceMediaReceipt(publication));
    },
    (error) => {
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

      return privateErrorResponse(error, endpoint);
    },
  );
}
