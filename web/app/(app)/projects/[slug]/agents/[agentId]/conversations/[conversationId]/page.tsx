import type { Metadata } from "next";
import type { ReactElement } from "react";

import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { AgentConversation } from "@/components/agents/agent-conversation";
import { conversationBase } from "@/components/agents/conversation-request";
import { AttentionPageScope } from "@/components/attention/attention-page-scope";
import { isMaisterError } from "@/lib/errors";
import { authorizeConversationPage } from "@/lib/queries/agent-conversation";
import { decodeRouteParam } from "@/lib/route-params";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("agentActivity");

  return { title: t("conversations") };
}

/** Keep private content out of metadata, Flight props and the route cache. */
export default async function ConversationPage({
  params,
}: {
  params: Promise<{ slug: string; agentId: string; conversationId: string }>;
}): Promise<ReactElement> {
  const { slug, agentId: rawAgentId, conversationId } = await params;
  let agentId: string;
  let authorized: { key: string; projectId: string };

  try {
    agentId = decodeRouteParam(rawAgentId, "agentId");
    authorized = await authorizeConversationPage(slug, agentId, conversationId);
  } catch (error) {
    if (
      isMaisterError(error) &&
      ["PRECONDITION", "UNAUTHORIZED", "CONFIG"].includes(error.code)
    )
      notFound();
    throw error;
  }

  const base = conversationBase(slug, agentId);

  return (
    <>
      <AttentionPageScope
        pathname={`${base}/conversations/${encodeURIComponent(conversationId)}`}
        projectIds={[authorized.projectId]}
        surface="agent"
      />
      <AgentConversation
        key={authorized.key}
        base={base}
        conversationId={conversationId}
      />
    </>
  );
}
