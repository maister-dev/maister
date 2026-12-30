import type { ReactElement } from "react";

import { notFound } from "next/navigation";

import { AgentConversation } from "@/components/agents/agent-conversation";
import { conversationBase } from "@/components/agents/conversation-request";
import { isMaisterError } from "@/lib/errors";
import { authorizeConversationPage } from "@/lib/queries/agent-conversation";

/** Keep private content out of metadata, Flight props and the route cache. */
export default async function ConversationPage({
  params,
}: {
  params: Promise<{ slug: string; agentId: string; conversationId: string }>;
}): Promise<ReactElement> {
  const { slug, agentId, conversationId } = await params;
  let key: string;

  try {
    key = await authorizeConversationPage(slug, agentId, conversationId);
  } catch (error) {
    if (
      isMaisterError(error) &&
      ["PRECONDITION", "UNAUTHORIZED", "CONFIG"].includes(error.code)
    )
      notFound();
    throw error;
  }

  return (
    <AgentConversation
      key={key}
      base={conversationBase(slug, agentId)}
      conversationId={conversationId}
    />
  );
}
