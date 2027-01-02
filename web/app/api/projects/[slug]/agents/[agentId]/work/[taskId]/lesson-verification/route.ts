import type { NextResponse } from "next/server";
import type { ProjectAgentParams } from "@/lib/agent-conversations/http-input";

import { z } from "zod";

import { requireConversationReader } from "@/lib/agent-conversations/access";
import {
  conversationErrorResponse,
  conversationRefusal,
} from "@/lib/agent-conversations/http-errors";
import {
  readConversationJson,
  readConversationQuery,
  requireConversationPrincipal,
} from "@/lib/agent-conversations/http-input";
import { lessonRequest } from "@/lib/agent-conversations/lesson-contract";
import { reviewLessonUse } from "@/lib/agent-conversations/lesson-verification";
import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";

export async function POST(
  request: Request,
  { params }: { params: Promise<ProjectAgentParams & { taskId: string }> },
): Promise<NextResponse> {
  try {
    const path = await params;
    const actor = await requireConversationPrincipal(request, path);
    const db = getDb();
    await requireConversationReader(db, actor);
    if (!path.taskId || path.taskId.includes("\0") || path.taskId.length > 256)
      throw conversationRefusal("conversation_resource_not_found");
    readConversationQuery(request, z.strictObject({}));
    const input = await readConversationJson(request, lessonRequest);

    return privateJson(
      await reviewLessonUse(db, { ...actor, taskId: path.taskId }, input),
    );
  } catch (error) {
    return conversationErrorResponse(error);
  }
}
