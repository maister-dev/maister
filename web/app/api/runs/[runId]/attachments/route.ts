import "server-only";

import {
  privateErrorResponse,
  privateJson,
  readPrivateJson,
} from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { readRunMediaGallery } from "@/lib/queries/run-media-gallery";
import {
  publishUserWorkspaceMedia,
  workspaceMediaPublicationInput,
  workspaceMediaReceipt,
} from "@/lib/services/workspace-media";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ runId: string }> },
) {
  try {
    const { runId } = await params;
    const user = await requireActiveSession();
    const cursors = new URL(request.url).searchParams.getAll("cursor");
    if (cursors.length > 1 || cursors[0] === "")
      return privateJson({ message: "Invalid pagination cursor" }, 400);

    return privateJson(await readRunMediaGallery(getDb(), runId, user.id, cursors[0]));
  } catch (error) {
    if (isMaisterError(error) && error.details?.reason === "resource_unavailable")
      return privateJson({ message: "not found" }, 404);

    return privateErrorResponse(error, "GET /api/runs/[runId]/attachments");
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ runId: string }> },
) {
  try {
    const { runId } = await params;
    const user = await requireActiveSession();
    assertInteractiveLaunchOrigin(request);
    const parsed = workspaceMediaPublicationInput.safeParse(
      await readPrivateJson(request),
    );
    if (!parsed.success)
      return privateJson(
        {
          code: "CONFIG",
          message: "Invalid attachment declaration",
          details: { reason: "invalid_request" },
        },
        400,
      );
    const { publication, replayed } = await publishUserWorkspaceMedia(getDb(), {
      runId,
      userId: user.id,
      declaration: parsed.data,
      signal: request.signal,
    });
    const receipt = workspaceMediaReceipt(publication);
    const response = privateJson(
      receipt,
      receipt.state === "pending" ? 202 : replayed ? 200 : 201,
    );
    response.headers.set(
      "location",
      `/api/runs/${encodeURIComponent(runId)}/attachments/intents/${encodeURIComponent(parsed.data.intentKey)}`,
    );

    return response;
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

    return privateErrorResponse(error, "POST /api/runs/[runId]/attachments");
  }
}
