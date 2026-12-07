import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { NextRequest } from "next/server";

import pino from "pino";

import {
  readDialogueAttachmentContent,
  readDialogueAttachmentOwner,
  serveDialogueAttachmentResponse,
} from "@/lib/attachments/dialogue-attachments";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { authorizeSpaceDiscussionAttachmentInTx } from "@/lib/spaces/conversations";
import { spaceErrorResponse, spaceJson } from "@/lib/spaces/http";

const log = pino({
  name: "spaces.attachment-preview",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = {
  params: Promise<{ discussionId: string; attachmentId: string }>;
};

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<Response> {
  try {
    const actor = await requireActiveSession();
    const { discussionId, attachmentId } = await params;
    const db = getDb();

    const attachment = await db.transaction(async (tx) => {
      const ownerMeta = await readDialogueAttachmentOwner(
        tx as unknown as Db,
        attachmentId,
      );
      if (
        !ownerMeta ||
        ownerMeta.owner.ownerKind !== "space_message" ||
        ownerMeta.owner.spaceDiscussionId !== discussionId ||
        !ownerMeta.hasContent
      ) {
        log.warn(
          { discussionId, attachmentId, reason: "attachment_unavailable" },
          "space discussion attachment preview unavailable",
        );
        return null;
      }

      const auth = await authorizeSpaceDiscussionAttachmentInTx(
        tx,
        actor,
        discussionId,
        ownerMeta.owner.spaceMessageId,
      );
      if (!auth.allowed) {
        log.warn(
          { discussionId, attachmentId, reason: auth.reason ?? "access_denied" },
          "space discussion attachment preview refused",
        );
        return null;
      }

      const record = await readDialogueAttachmentContent(
        tx as unknown as Db,
        attachmentId,
      );
      return record?.contentBytes ? record : null;
    });

    if (!attachment) {
      return spaceJson({ code: "PRECONDITION", message: "Attachment not found" }, 404);
    }

    return serveDialogueAttachmentResponse(attachment, req);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "GET /api/space-discussions/[discussionId]/attachments/[attachmentId]",
    );
  }
}
