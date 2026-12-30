import type { NextResponse } from "next/server";
import type { ProjectAgentParams } from "@/lib/agent-conversations/http-input";

import { conversationActor } from "@/lib/agent-conversations/http-turn";
import { readConversationJson } from "@/lib/agent-conversations/http-input";
import {
  conversationSearch,
  searchConversations,
} from "@/lib/agent-conversations/thread-store";
import { conversationErrorResponse } from "@/lib/agent-conversations/http-errors";
import { getDb } from "@/lib/db/client";
import { privateJson } from "@/lib/api/private-json";

type Path = ProjectAgentParams;

export async function POST(
  request: Request,
  { params }: { params: Promise<Path> },
): Promise<NextResponse> {
  try {
    const actor = await conversationActor(request, await params);
    const input = await readConversationJson(request, conversationSearch);
    return privateJson(await searchConversations(getDb(), actor, input));
  } catch (error) {
    return conversationErrorResponse(error);
  }
}
