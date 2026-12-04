import "server-only";

import { z } from "zod";

import {
  privateErrorResponse,
  privateJson,
  readPrivateJson,
} from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import {
  galleryFeedbackInput,
  listGalleryFeedback,
  sendGalleryFeedback,
} from "@/lib/product-workspace/gallery-feedback";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ runId: string; attachmentId: string }> },
) {
  try {
    const user = await requireActiveSession();
    const { runId, attachmentId } = await params;
    const target = z
      .uuid()
      .optional()
      .safeParse(
        new URL(request.url).searchParams.get("targetRunId") ?? undefined,
      );
    if (!target.success || !z.uuid().safeParse(attachmentId).success)
      return privateJson({ message: "Invalid visual feedback selection" }, 400);

    return privateJson(
      await listGalleryFeedback(getDb(), {
        runId,
        userId: user.id,
        attachmentId,
        targetRunId: target.data,
      }),
    );
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.details?.reason === "resource_unavailable"
    )
      return privateJson({ message: "not found" }, 404);
    return privateErrorResponse(
      error,
      "GET /api/runs/[runId]/attachments/[attachmentId]/feedback",
    );
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ runId: string; attachmentId: string }> },
) {
  try {
    const user = await requireActiveSession();
    assertInteractiveLaunchOrigin(request);
    const { runId, attachmentId } = await params;
    const parsed = galleryFeedbackInput.safeParse(
      await readPrivateJson(request),
    );
    if (!parsed.success || parsed.data.anchor.attachmentId !== attachmentId)
      return privateJson({ message: "Invalid visual feedback" }, 400);

    return privateJson(
      await sendGalleryFeedback(
        getDb(),
        runId,
        user.id,
        parsed.data,
        request.signal,
      ),
    );
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.details?.reason === "resource_unavailable"
    )
      return privateJson({ message: "not found" }, 404);
    return privateErrorResponse(
      error,
      "POST /api/runs/[runId]/attachments/[attachmentId]/feedback",
    );
  }
}
