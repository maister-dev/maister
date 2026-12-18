import "server-only";

import {
  privateErrorResponse,
  privateJson,
  readPrivateJson,
} from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import {
  authorizeRunBoundPublisher,
  RUN_ATTACHMENT_PUBLISH_SCOPE,
} from "@/lib/product-workspace/artifact-publisher";
import { publishScopedRunMedia } from "@/lib/services/scoped-media-publication";
import {
  scopedMediaPublicationInput,
  workspaceMediaReceipt,
} from "@/lib/services/workspace-media";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";
import { listPersonalRunMedia } from "@/lib/services/personal-run-media";
import { PERSONAL_MEDIA_READ_SCOPE } from "@/lib/services/human-hitl-authority";

const endpoint = "/api/v1/ext/runs/[runId]/attachments";

export async function GET(request: Request, { params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  return handleOwnedExt(request, { endpoint, method: "GET", scopeLabel: PERSONAL_MEDIA_READ_SCOPE, publicCredentials: ["P"] },
    ({ actor }) => listPersonalRunMedia(getDb(), request, actor, runId),
    (error) => isMaisterError(error) && error.details?.reason === "resource_unavailable"
      ? privateJson({ message: "not found" }, 404) : privateErrorResponse(error, endpoint));
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ runId: string }> },
): Promise<Response> {
  const { runId } = await params;
  return handleOwnedExt(
    request,
    { endpoint, method: "POST", scopeLabel: RUN_ATTACHMENT_PUBLISH_SCOPE },
    async ({ actor }) => {
      const db = getDb();
      const publisher = await authorizeRunBoundPublisher(
        db,
        actor,
        runId,
        RUN_ATTACHMENT_PUBLISH_SCOPE,
      );
      const parsed = scopedMediaPublicationInput.safeParse(
        await readPrivateJson(request),
      );
      if (!parsed.success)
        return privateJson(
          {
            message: "Invalid attachment declaration",
            details: { reason: "invalid_request" },
          },
          400,
        );
      const { publication, replayed } = await publishScopedRunMedia(
        db,
        publisher,
        parsed.data,
        request.signal,
      );
      const receipt = workspaceMediaReceipt(publication);
      const response = privateJson(
        receipt,
        receipt.state === "pending" ? 202 : replayed ? 200 : 201,
      );
      response.headers.set(
        "location",
        `/api/v1/ext/runs/${encodeURIComponent(runId)}/attachments/intents/${encodeURIComponent(parsed.data.intentKey)}`,
      );

      return response;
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
