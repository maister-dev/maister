import type { NextResponse } from "next/server";
import type { ThreadPath } from "@/lib/agent-conversations/http-turn";

import { z } from "zod";
import { writableThread } from "@/lib/agent-conversations/http-turn";
import { readConversationJson } from "@/lib/agent-conversations/http-input";
import { expectedVersion } from "@/lib/agent-conversations/requests";
import { cancelConversationTurn } from "@/lib/agent-conversations/settlement";
import { conversationErrorResponse } from "@/lib/agent-conversations/http-errors";
import { getDb } from "@/lib/db/client";
import { privateJson } from "@/lib/api/private-json";

type Path = ThreadPath & { turnId: string };

export async function POST(
  request: Request,
  { params }: { params: Promise<Path> },
): Promise<NextResponse> {
  try {
    const path = await params;
    const owner = await writableThread(request, path, path.turnId);
    const input = await readConversationJson(
      request,
      z.strictObject({ expectedVersion }),
    );
    const result = await cancelConversationTurn(
      getDb(),
      { ...owner, turnId: path.turnId },
      input.expectedVersion,
    );
    return privateJson(result.receipt, result.pending ? 202 : 200);
  } catch (error) {
    return conversationErrorResponse(error);
  }
}
