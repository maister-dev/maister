import "server-only";

import type { NextRequest } from "next/server";

import pino from "pino";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import {
  readDialogueAttachmentContent,
  serveDialogueAttachmentResponse,
} from "@/lib/attachments/dialogue-attachments";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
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

    const attachment = await readDialogueAttachmentContent(db, attachmentId);
    if (
      !attachment ||
      attachment.owner.ownerKind !== "specialist_input" ||
      attachment.owner.specialistAssignmentId !== assignmentId ||
      !attachment.contentBytes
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
    } catch {
      log.warn(
        { assignmentId, attachmentId, reason: "unauthorized" },
        "specialist assignment attachment preview refused",
      );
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
