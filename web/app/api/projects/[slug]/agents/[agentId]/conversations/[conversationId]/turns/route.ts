import type { NextResponse } from "next/server";
import type { ThreadPath } from "@/lib/agent-conversations/http-turn";

import {
  writableThread,
  acceptedTurn,
} from "@/lib/agent-conversations/http-turn";
import { readConversationJson } from "@/lib/agent-conversations/http-input";
import { conversationAppendRequest } from "@/lib/agent-conversations/requests";
import { conversationErrorResponse } from "@/lib/agent-conversations/http-errors";

type Path = ThreadPath;

export async function POST(
  request: Request,
  { params }: { params: Promise<Path> },
): Promise<NextResponse> {
  try {
    const { conversationId, ...actor } = await writableThread(
      request,
      await params,
    );
    const { proof, intent } = await readConversationJson(
      request,
      conversationAppendRequest,
    );
    return await acceptedTurn(request, actor, {
      proof,
      intent: { ...intent, conversationId },
    });
  } catch (error) {
    return conversationErrorResponse(error);
  }
}
