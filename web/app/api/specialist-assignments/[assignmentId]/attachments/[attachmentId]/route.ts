import "server-only";

import type { NextRequest } from "next/server";

import pino from "pino";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import {
  readDialogueAttachmentContent,
  readDialogueAttachmentOwner,
  serveDialogueAttachmentResponse,
} from "@/lib/attachments/dialogue-attachments";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { getVisibleSpecialistAssignment } from "@/lib/specialist-assignments/store";

const log = pino({
  name: "specialist-assignments.attachment-preview",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = {
  params: Promise<{ assignmentId: string; attachmentId: string }>;
};

export async function GET(
  request: NextRequest,
  { params }: RouteParams,
): Promise<Response> {
  try {
    const user = await requireActiveSession();
    const { assignmentId, attachmentId } = await params;
    const db = getDb();

    const ownerMeta = await readDialogueAttachmentOwner(db, attachmentId);
    if (
      !ownerMeta ||
      ownerMeta.owner.ownerKind !== "specialist_input" ||
      ownerMeta.owner.specialistAssignmentId !== assignmentId ||
      !ownerMeta.hasContent
    ) {
      log.warn(
        { assignmentId, attachmentId, reason: "attachment_unavailable" },
        "specialist assignment attachment preview unavailable",
      );
      return privateJson(
        { code: "PRECONDITION", message: "Attachment not found" },
        404,
      );
    }

    try {
      await getVisibleSpecialistAssignment(db, user.id, assignmentId);
    } catch (authError) {
      if (
        isMaisterError(authError) &&
        (authError.code === "UNAUTHORIZED" ||
          authError.code === "PRECONDITION")
      ) {
        log.warn(
          { assignmentId, attachmentId, reason: "unauthorized" },
          "specialist assignment attachment preview refused",
        );
        return privateJson(
          { code: "PRECONDITION", message: "Attachment not found" },
          404,
        );
      }
      throw authError;
    }

    const attachment = await readDialogueAttachmentContent(db, attachmentId);
    if (!attachment || !attachment.contentBytes) {
      return privateJson(
        { code: "PRECONDITION", message: "Attachment not found" },
        404,
      );
    }

    return serveDialogueAttachmentResponse(attachment, request);
  } catch (error) {
    return privateErrorResponse(
      error,
      "GET /api/specialist-assignments/[assignmentId]/attachments/[attachmentId]",
    );
  }
}
