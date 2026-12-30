import type { NextResponse } from "next/server";
import type { ProjectAgentParams } from "@/lib/agent-conversations/http-input";

import { z } from "zod";

import { readTurnSource } from "@/lib/agent-conversations/citations";
import {
  conversationErrorResponse,
  conversationRefusal,
} from "@/lib/agent-conversations/http-errors";
import {
  readConversationQuery,
  requireConversationPrincipal,
} from "@/lib/agent-conversations/http-input";
import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";

type Path = ProjectAgentParams & {
  conversationId: string;
  turnId: string;
  handle: string;
};

export async function GET(
  request: Request,
  { params }: { params: Promise<Path> },
): Promise<NextResponse> {
  try {
    const path = await params;
    const actor = await requireConversationPrincipal(request, path);
    const { conversationId, turnId, handle } = path;
    if (
      [conversationId, turnId].some(
        (id) => !id || id.length > 128 || id.includes("\0"),
      )
    )
      throw conversationRefusal("conversation_resource_not_found");
    const source = await readTurnSource(getDb(), {
      ...actor,
      conversationId,
      turnId,
      handle,
    });
    readConversationQuery(request, z.strictObject({}));
    return privateJson(source);
  } catch (error) {
    return conversationErrorResponse(error);
  }
}
