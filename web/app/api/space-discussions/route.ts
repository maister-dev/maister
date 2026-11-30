import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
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
    const raw = await parseSpaceJson(req);
    const parsed = spaceDiscussionCreateBodySchema.safeParse(raw);

    if (!parsed.success) {
      throw new MaisterError("CONFIG", "Invalid discussion creation payload");
    }

    const db = getDb();
    const created = await createSpaceDiscussion(
      db,
      actor,
      idempotencyKey,
      parsed.data,
      {
        onTurnQueued: (turnId) => {
          void dispatchSpaceDiscussionTurn(db, turnId);
        },
      },
    );

    return spaceJson(created, 201);
  } catch (error) {
    return spaceErrorResponse(error, "POST /api/space-discussions");
  }
}
