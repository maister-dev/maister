import type { NextResponse } from "next/server";
import type { ThreadPath } from "@/lib/agent-conversations/http-turn";

import {
  conversationOwner,
  writableThread,
} from "@/lib/agent-conversations/http-turn";
import {
  readConversationJson,
  readConversationQuery,
} from "@/lib/agent-conversations/http-input";
import {
  conversationUpdate,
  conversationPage,
  getConversation,
  updateConversation,
} from "@/lib/agent-conversations/thread-store";
import { conversationErrorResponse } from "@/lib/agent-conversations/http-errors";
import { getDb } from "@/lib/db/client";
import { privateJson } from "@/lib/api/private-json";

type Path = ThreadPath;

export async function GET(
  request: Request,
  { params }: { params: Promise<Path> },
): Promise<NextResponse> {
  try {
    const owner = await conversationOwner(request, await params);
    return privateJson(
      await getConversation(getDb(), owner, () =>
        readConversationQuery(request, conversationPage),
      ),
    );
  } catch (error) {
    return conversationErrorResponse(error);
  }
}
export async function PATCH(
  request: Request,
  { params }: { params: Promise<Path> },
): Promise<NextResponse> {
  try {
    const owner = await writableThread(request, await params);
    const input = await readConversationJson(request, conversationUpdate);
    return privateJson(await updateConversation(getDb(), owner, input));
  } catch (error) {
    return conversationErrorResponse(error);
  }
}
