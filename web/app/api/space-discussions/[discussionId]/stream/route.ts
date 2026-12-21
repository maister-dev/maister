import "server-only";

import type { NextRequest } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  assertSpaceDiscussionStreamReadAccess,
  discussionStreamResponse,
  parseSpaceDiscussionStreamCursor,
  spaceDiscussionStreamFrames,
} from "@/lib/spaces/discussion-stream";
import { spaceErrorResponse } from "@/lib/spaces/http";

type RouteParams = {
  params: Promise<{ discussionId: string }>;
};

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<Response> {
  try {
    const actor = await requireActiveSession();
    const initialCursor = parseSpaceDiscussionStreamCursor(req);
    const { discussionId } = await params;
    const db = getDb();

    // Auth & existence check BEFORE opening the SSE response stream.
    await assertSpaceDiscussionStreamReadAccess(db, actor, discussionId);

    return discussionStreamResponse(req, (signal) =>
      spaceDiscussionStreamFrames({
        db,
        viewer: actor,
        discussionId,
        initialCursor,
        signal,
      }),
    );
  } catch (error) {
    return spaceErrorResponse(
      error,
      "GET /api/space-discussions/[discussionId]/stream",
    );
  }
}
