import "server-only";

import type { NextRequest } from "next/server";

import { streamAbortSignal } from "@/lib/api/stream-abort-signal";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import {
  assertSpaceDiscussionStreamReadAccess,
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

    const cancellation = new AbortController();
    const signal = streamAbortSignal(req.signal, cancellation.signal);
    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const frame of spaceDiscussionStreamFrames({
            db,
            viewer: actor,
            discussionId,
            initialCursor,
            signal,
          })) {
            if (signal.aborted) break;
            controller.enqueue(encoder.encode(frame));
          }
        } finally {
          try {
            controller.close();
          } catch {
            // Stream may already be closed/cancelled by client disconnect.
          }
        }
      },
      cancel(reason: unknown) {
        cancellation.abort(reason);
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "private, no-cache, no-store, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        Vary: "Cookie, Authorization",
      },
    });
  } catch (error) {
    return spaceErrorResponse(
      error,
      "GET /api/space-discussions/[discussionId]/stream",
    );
  }
}
