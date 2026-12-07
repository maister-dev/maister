import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";

import {
  listDialogueAttachmentsByOwners,
  parseDialogueMultipartRequest,
  toDialogueAttachmentSummaries,
  validateDialogueImages,
} from "@/lib/attachments/dialogue-attachments";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { submitOwnerMessage } from "@/lib/librarian/admission";
import {
  readHistoryOwner,
  readReceiptAttachments,
} from "@/lib/librarian/action-history";
import { listMessages } from "@/lib/librarian/conversation";
import { MaisterError } from "@/lib/errors";
import {
  invalidBody,
  librarianErrorResponse,
  librarianWorkRequested,
  parseSeq,
} from "@/lib/librarian/http";
import {
  assertSubjectVisible,
  librarianMessageDto,
  librarianMessageDtos,
} from "@/lib/librarian/view";

// ADR-185 (LCV-02, LCV-03, LUI-04): page back through, and send to, the
// caller's own conversation.

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    const params = request.nextUrl.searchParams;
    const beforeRaw = params.get("beforeSeq");
    const beforeSeq = beforeRaw === null ? null : parseSeq(beforeRaw);
    const limitRaw = params.get("limit");
    const limit = limitRaw === null ? 50 : Number(limitRaw);

    if (beforeRaw !== null && beforeSeq === null)
      return invalidBody("beforeSeq must be a canonical decimal");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      return invalidBody("limit must be an integer between 1 and 100");
    const work = librarianWorkRequested(params);
    const result = await getDb().transaction(
      async (tx) => {
        const conversation = await readHistoryOwner(tx, user.id);
        const page = await listMessages(user.id, { beforeSeq, limit }, tx);
        const messages = await librarianMessageDtos(page.messages, user.id, tx);

        return {
          historyGeneration: conversation?.historyGeneration ?? null,
          messages,
          hasMore: page.hasMore,
          ...(work
            ? {
                currentSegmentId: conversation?.currentSegmentId ?? null,
                receiptAttachments: conversation
                  ? await readReceiptAttachments(
                      tx,
                      user.id,
                      conversation,
                      messages,
                    )
                  : {},
              }
            : {}),
        };
      },
      // Source authorization takes share locks within this read projection.
      { isolationLevel: "repeatable read" },
    );

    return NextResponse.json(
      result,
      work ? { headers: { "Cache-Control": "no-store" } } : undefined,
    );
  } catch (err) {
    return librarianErrorResponse(err, "GET /api/librarian/messages");
  }
}

const subjectSchema = z
  .object({
    projectSlug: z.string().min(1).optional(),
    taskIds: z.array(z.string().guid()).max(20).optional(),
    runId: z.string().guid().optional(),
    includeWorkspaceKnowledge: z.boolean().optional(),
  })
  .strict();

// No `userId`, `conversationId` or owner field exists: `.strict()` refuses one.
const postSchema = z
  .object({
    clientMessageId: z.string().guid(),
    body: z.string().max(20_000).default(""),
    subject: subjectSchema.optional(),
  })
  .strict();

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    const { payload, files } = await parseDialogueMultipartRequest(
      request,
      (raw) => {
        const parsed = postSchema.safeParse(raw);
        if (!parsed.success) {
          throw new MaisterError(
            "CONFIG",
            parsed.error.issues[0]?.message ?? "invalid message body",
          );
        }
        return parsed.data;
      },
    );

    if (payload.body.trim().length === 0 && files.length === 0) {
      return invalidBody("body or image attachments required");
    }

    const db = getDb() as unknown as Db;
    const subject = payload.subject ?? null;

    // Authorize subject visibility before decoding uploaded images so unauthorized
    // callers receive 404 and cannot occupy the process-wide sharp decode queue.
    await assertSubjectVisible(user.id, subject, db);
    const validated = await validateDialogueImages(files, request.signal);
    const result = await submitOwnerMessage(
      user.id,
      {
        clientMessageId: payload.clientMessageId,
        body: payload.body,
        subject,
        attachments: validated.images,
        attachmentDigest: validated.attachmentDigest,
      },
      { db },
    );
    const attachmentMap = await listDialogueAttachmentsByOwners(db, {
      ownerKind: "librarian_message",
      librarianMessageIds: [result.message.id],
    });
    const attachments = toDialogueAttachmentSummaries(
      attachmentMap.get(result.message.id),
      (id) => ({
        previewUrl: `/api/librarian/attachments/${id}`,
        downloadUrl: `/api/librarian/attachments/${id}?view=original`,
      }),
    );

    return NextResponse.json(
      {
        message: librarianMessageDto(result.message, { attachments }),
        turn: result.turn,
      },
      { status: result.deduped ? 200 : 202 },
    );
  } catch (err) {
    return librarianErrorResponse(err, "POST /api/librarian/messages");
  }
}
