import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  parseSpaceJson,
  requireSpaceIdempotencyKey,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import {
  listSpacesQuerySchema,
  spaceCreateBodySchema,
} from "@/lib/spaces/schemas";
import { createSpace, listSpaces } from "@/lib/spaces/store";

export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { searchParams } = new URL(req.url);
    const parsed = listSpacesQuerySchema.safeParse({
      status: searchParams.get("status") ?? undefined,
      limit: searchParams.get("limit") ?? undefined,
      cursor: searchParams.get("cursor") ?? undefined,
    });

    if (!parsed.success) {
      throw new MaisterError("CONFIG", "Invalid Space list query parameters", {
        details: { reason: "invalid_cursor" },
      });
    }

    const page = await listSpaces(getDb(), actor, parsed.data);

    return spaceJson(page, 200);
  } catch (error) {
    return spaceErrorResponse(error, "GET /api/spaces");
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const idempotencyKey = requireSpaceIdempotencyKey(req);
    const raw = await parseSpaceJson(req);
    const parsed = spaceCreateBodySchema.safeParse(raw);

    if (!parsed.success) {
      throw new MaisterError("CONFIG", "Invalid Space creation payload");
    }

    const created = await createSpace(
      getDb(),
      actor,
      idempotencyKey,
      parsed.data,
    );

    return spaceJson(created, 201);
  } catch (error) {
    return spaceErrorResponse(error, "POST /api/spaces");
  }
}
