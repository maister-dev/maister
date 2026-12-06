import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";
import { NextResponse, type NextRequest } from "next/server";
import pino from "pino";

import {
  readDialogueAttachmentContent,
  readDialogueAttachmentOwner,
  serveDialogueAttachmentResponse,
} from "@/lib/attachments/dialogue-attachments";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { librarianConversations, librarianMessages } from "@/lib/db/schema";
import { librarianErrorResponse } from "@/lib/librarian/http";

const log = pino({
  name: "librarian.attachment-preview",
  level: process.env.LOG_LEVEL ?? "info",
});

function notFound(): NextResponse {
  return NextResponse.json(
    { code: "NOT_FOUND", message: "Attachment not found" },
    {
      status: 404,
      headers: {
        "Cache-Control": "private, no-store",
        Vary: "Cookie, Authorization",
      },
    },
  );
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ attachmentId: string }> },
): Promise<Response> {
  try {
    const user = await requireActiveSession();
    const { attachmentId } = await context.params;
    const db = getDb() as unknown as Db;

    const ownerMeta = await readDialogueAttachmentOwner(db, attachmentId);
    if (
      !ownerMeta ||
      ownerMeta.owner.ownerKind !== "librarian_message" ||
      !ownerMeta.hasContent
    ) {
      log.warn(
        { attachmentId, actorUserId: user.id, reason: "attachment_unavailable" },
        "librarian attachment preview unavailable",
      );
      return notFound();
    }

    const [row] = await db
      .select({
        ownerUserId: librarianConversations.userId,
        deliveryState: librarianMessages.deliveryState,
      })
      .from(librarianMessages)
      .innerJoin(
        librarianConversations,
        eq(librarianConversations.id, librarianMessages.conversationId),
      )
      .where(eq(librarianMessages.id, ownerMeta.owner.librarianMessageId))
      .limit(1);

    // Strictly owner-only: even global admins cannot read another user's private Librarian attachments.
    if (
      !row ||
      row.ownerUserId !== user.id ||
      row.deliveryState === "withdrawn" ||
      row.deliveryState === "withdrawn_by_reset"
    ) {
      log.warn(
        { attachmentId, actorUserId: user.id, reason: "owner_mismatch_or_withdrawn" },
        "librarian attachment preview refused",
      );
      return notFound();
    }

    const attachment = await readDialogueAttachmentContent(db, attachmentId);
    if (!attachment || !attachment.contentBytes) {
      return notFound();
    }

    return serveDialogueAttachmentResponse(attachment, request);
  } catch (err) {
    return librarianErrorResponse(err, "GET /api/librarian/attachments/[attachmentId]");
  }
}
