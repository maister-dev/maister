import type { NextResponse } from "next/server";
import type { ProjectAgentParams } from "@/lib/agent-conversations/http-input";

import { z } from "zod";

import { conversationErrorResponse } from "@/lib/agent-conversations/http-errors";
import {
  readConversationJson,
  readConversationQuery,
  requireConversationPrincipal,
} from "@/lib/agent-conversations/http-input";
import { requireAgentWorkAccess } from "@/lib/agents/activity-access";
import {
  projectAgentWorkFiltersSchema,
  searchProjectAgentWork,
} from "@/lib/agents/work-history";
import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";

const noQuery = z.strictObject({});

export async function POST(
  request: Request,
  { params }: { params: Promise<ProjectAgentParams> },
): Promise<NextResponse> {
  try {
    const scope = await requireConversationPrincipal(request, await params);
    const db = getDb();

    await requireAgentWorkAccess(db, scope);
    readConversationQuery(request, noQuery);
    const filters = await readConversationJson(
      request,
      projectAgentWorkFiltersSchema,
    );

    return privateJson(await searchProjectAgentWork(db, { ...scope, filters }));
  } catch (error) {
    return conversationErrorResponse(error);
  }
}
