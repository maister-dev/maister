import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import {
  parseDialogueMultipartRequest,
  validateDialogueImages,
} from "@/lib/attachments/dialogue-attachments";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { isMultipartContentType } from "@/lib/http/bounded-multipart";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import {
  appendSpaceDiscussionMessage,
  assertSpaceDiscussionWritePrecheck,
  listSpaceDiscussionMessages,
} from "@/lib/spaces/conversations";
import {
  parseSpaceJson,
  requireSpaceIdempotencyKey,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import {
  listSpaceDiscussionMessagesQuerySchema,
  spaceDiscussionMessageCreateBodySchema,
  spaceDiscussionMessageCreateBodyWithAttachmentsSchema,
} from "@/lib/spaces/schemas";
import { dispatchSpaceDiscussionTurn } from "@/lib/spaces/scoped-turns";

type RouteParams = { params: Promise<{ discussionId: string }> };

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { discussionId } = await params;
    const { searchParams } = new URL(req.url);
    const parsed = listSpaceDiscussionMessagesQuerySchema.safeParse({
      afterSeq: searchParams.get("afterSeq") ?? undefined,
      beforeSeq: searchParams.get("beforeSeq") ?? undefined,
      anchorMessageId: searchParams.get("anchorMessageId") ?? undefined,
      limit: searchParams.get("limit") ?? undefined,
    });

    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        "Invalid discussion messages query parameters",
        { details: { reason: "invalid_cursor" } },
      );
    }

    const page = await listSpaceDiscussionMessages(
      getDb(),
      actor,
      discussionId,
      parsed.data,
    );

    return spaceJson(page, 200);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "GET /api/space-discussions/[discussionId]/messages",
    );
  }
}

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { discussionId } = await params;
    const idempotencyKey = requireSpaceIdempotencyKey(req);
    const db = getDb();
    let bodyData;
    let files: File[] = [];

    if (isMultipartContentType(req.headers.get("content-type"))) {
      // Reject cross-site multipart requests before probing discussion state,
      // then enforce discussion write access before buffering 24.5 MiB or decoding images.
      assertInteractiveLaunchOrigin(req);
      await assertSpaceDiscussionWritePrecheck(db, actor, discussionId);
      const parsedMultipart = await parseDialogueMultipartRequest(req, (raw) => {
        const check =
          spaceDiscussionMessageCreateBodyWithAttachmentsSchema.safeParse(raw);
        if (!check.success) {
          throw new MaisterError("CONFIG", "Invalid discussion message payload");
        }
        return check.data;
      });
      files = parsedMultipart.files;
      if (parsedMultipart.payload.body.trim().length === 0 && files.length === 0) {
        throw new MaisterError("CONFIG", "Invalid discussion message payload");
      }
      bodyData = parsedMultipart.payload;
    } else {
      const raw = await parseSpaceJson(req);
      const parsed = spaceDiscussionMessageCreateBodySchema.safeParse(raw);

      if (!parsed.success) {
        throw new MaisterError("CONFIG", "Invalid discussion message payload");
      }
      bodyData = parsed.data;
    }

    const validated = await validateDialogueImages(files, req.signal);
    const result = await appendSpaceDiscussionMessage(
      db,
      actor,
      discussionId,
      idempotencyKey,
      bodyData,
      {
        onTurnQueued: (turnId) => {
          void dispatchSpaceDiscussionTurn(db, turnId);
        },
        attachments: validated.images,
        attachmentDigest: validated.attachmentDigest,
      },
    );

    return spaceJson(result, 202);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/space-discussions/[discussionId]/messages",
    );
  }
}
