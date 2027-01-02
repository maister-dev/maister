import type { NextResponse } from "next/server";
import type { ThreadPath } from "@/lib/agent-conversations/http-turn";

import { changeIntentSchema } from "@/lib/agent-conversations/change-contract";
import { previewProjectAgentChange } from "@/lib/agent-conversations/changes";
import { conversationErrorResponse } from "@/lib/agent-conversations/http-errors";
import { readConversationJson } from "@/lib/agent-conversations/http-input";
import { writableThread } from "@/lib/agent-conversations/http-turn";
import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";

type Path = ThreadPath & { turnId: string };

export async function POST(
  request: Request,
  { params }: { params: Promise<Path> },
): Promise<NextResponse> {
  try {
    const path = await params;
    const owner = await writableThread(request, path, path.turnId);
    const input = await readConversationJson(request, changeIntentSchema);
    const result = await previewProjectAgentChange(
      getDb(),
      { ...owner, turnId: path.turnId },
      input,
    );

    return privateJson(result, 200);
  } catch (error) {
    return conversationErrorResponse(error);
  }
}
