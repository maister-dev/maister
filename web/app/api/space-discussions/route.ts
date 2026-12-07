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
import {
  assertSpaceDiscussionCreatePrecheck,
  createSpaceDiscussion,
  listSpaceDiscussions,
} from "@/lib/spaces/conversations";
import {
  parseSpaceJson,
  requireSpaceIdempotencyKey,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import {
  listSpaceDiscussionsQuerySchema,
  spaceDiscussionCreateBodySchema,
  spaceDiscussionCreateBodyWithAttachmentsSchema,
} from "@/lib/spaces/schemas";
import { dispatchSpaceDiscussionTurn } from "@/lib/spaces/scoped-turns";

export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { searchParams } = new URL(req.url);
    const parsed = listSpaceDiscussionsQuerySchema.safeParse({
      scopeKind: searchParams.get("scopeKind") ?? undefined,
      scopeId: searchParams.get("scopeId") ?? undefined,
      archived: searchParams.get("archived") ?? undefined,
      limit: searchParams.get("limit") ?? undefined,
      cursor: searchParams.get("cursor") ?? undefined,
    });

    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        "Invalid discussion list query parameters",
        { details: { reason: "invalid_cursor" } },
      );
    }

    const page = await listSpaceDiscussions(getDb(), actor, parsed.data);

    return spaceJson(page, 200);
  } catch (error) {
    return spaceErrorResponse(error, "GET /api/space-discussions");
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const idempotencyKey = requireSpaceIdempotencyKey(req);
    let bodyData;
    let files: File[] = [];

    if (isMultipartContentType(req.headers.get("content-type"))) {
      const parsedMultipart = await parseDialogueMultipartRequest(req, (raw) => {
        const check =
          spaceDiscussionCreateBodyWithAttachmentsSchema.safeParse(raw);
        if (!check.success) {
          throw new MaisterError("CONFIG", "Invalid discussion creation payload");
        }
        return check.data;
      });
      files = parsedMultipart.files;
      if (
        files.length === 0 &&
        parsedMultipart.payload.initialMessage !== undefined &&
        parsedMultipart.payload.initialMessage.trim().length === 0
      ) {
        throw new MaisterError("CONFIG", "Invalid discussion creation payload");
      }
      bodyData = parsedMultipart.payload;
    } else {
      const raw = await parseSpaceJson(req);
      const parsed = spaceDiscussionCreateBodySchema.safeParse(raw);

      if (!parsed.success) {
        throw new MaisterError("CONFIG", "Invalid discussion creation payload");
      }
      bodyData = parsed.data;
    }

    const db = getDb();
    if (files.length > 0) {
      // Verify scope membership/write authority before decoding uploaded images.
      await assertSpaceDiscussionCreatePrecheck(db, actor, bodyData);
    }
    const validated = await validateDialogueImages(files, req.signal);
    const created = await createSpaceDiscussion(
      db,
      actor,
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

    return spaceJson(created, 201);
  } catch (error) {
    return spaceErrorResponse(error, "POST /api/space-discussions");
  }
}
