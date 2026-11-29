import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { previewSpaceDiscussionBind } from "@/lib/spaces/conversations";
import {
  parseSpaceJson,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import { spaceDiscussionBindPreviewBodySchema } from "@/lib/spaces/schemas";

type RouteParams = { params: Promise<{ discussionId: string }> };

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { discussionId } = await params;
    const raw = await parseSpaceJson(req);
    const parsed = spaceDiscussionBindPreviewBodySchema.safeParse(raw);

    if (!parsed.success) {
      throw new MaisterError("CONFIG", "Invalid bind preview payload");
    }

    const preview = await previewSpaceDiscussionBind(
      getDb(),
      actor,
      discussionId,
      parsed.data,
    );

    return spaceJson(preview, 200);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "POST /api/space-discussions/[discussionId]/binding/preview",
    );
  }
}
