import type { NextResponse } from "next/server";
import type { ThreadPath } from "@/lib/agent-conversations/http-turn";

import { conversationOwner } from "@/lib/agent-conversations/http-turn";
import { openConversationStream } from "@/lib/agent-conversations/stream";
import { conversationErrorResponse } from "@/lib/agent-conversations/http-errors";
import { getDb } from "@/lib/db/client";

type Path = ThreadPath;

export async function GET(
  request: Request,
  { params }: { params: Promise<Path> },
): Promise<NextResponse> {
  try {
    const owner = await conversationOwner(request, await params);
    return await openConversationStream(getDb(), owner, request);
  } catch (error) {
    return conversationErrorResponse(error);
  }
}
