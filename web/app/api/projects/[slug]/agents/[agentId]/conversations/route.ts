import type { NextResponse } from "next/server";
import type { ProjectAgentParams } from "@/lib/agent-conversations/http-input";

import {
  conversationActor,
  acceptedTurn,
} from "@/lib/agent-conversations/http-turn";
import { readConversationJson } from "@/lib/agent-conversations/http-input";
import { conversationCreateRequest } from "@/lib/agent-conversations/requests";
import { conversationErrorResponse } from "@/lib/agent-conversations/http-errors";

type Path = ProjectAgentParams;

export async function POST(
  request: Request,
  { params }: { params: Promise<Path> },
): Promise<NextResponse> {
  try {
    const actor = await conversationActor(request, await params);
    return await acceptedTurn(
      request,
      actor,
      await readConversationJson(request, conversationCreateRequest),
    );
  } catch (error) {
    return conversationErrorResponse(error);
  }
}
