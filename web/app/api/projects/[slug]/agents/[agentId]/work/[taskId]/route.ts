import type { NextResponse } from "next/server";
import type { ProjectAgentParams } from "@/lib/agent-conversations/http-input";

import { z } from "zod";

import {
  conversationErrorResponse,
  conversationRefusal,
} from "@/lib/agent-conversations/http-errors";
import {
  readConversationQuery,
  requireConversationPrincipal,
} from "@/lib/agent-conversations/http-input";
import { requireAgentWorkAccess } from "@/lib/agents/activity-access";
import { getProjectAgentWork } from "@/lib/agents/work-outcomes";
import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";

const cursor = z.string().min(1).max(2048).optional();
const query = z.strictObject({
  limit: z
    .string()
    .regex(/^(?:[1-9][0-9]?|100)$/)
    .transform(Number)
    .optional(),
  attemptCursor: cursor,
  assignmentCursor: cursor,
  closureCursor: cursor,
});

export async function GET(
  request: Request,
  { params }: { params: Promise<ProjectAgentParams & { taskId: string }> },
): Promise<NextResponse> {
  try {
    const path = await params;
    const scope = await requireConversationPrincipal(request, path);
    const db = getDb();
    const { canReadRepoFiles } = await requireAgentWorkAccess(db, scope);

    if (
      !canReadRepoFiles ||
      !path.taskId ||
      path.taskId.includes("\0") ||
      [...path.taskId].length > 256
    )
      throw conversationRefusal("conversation_resource_not_found");
    const page = readConversationQuery(request, query);

    return privateJson(
      await getProjectAgentWork(db, {
        ...scope,
        taskId: path.taskId,
        ...page,
      }),
    );
  } catch (error) {
    return conversationErrorResponse(error);
  }
}
