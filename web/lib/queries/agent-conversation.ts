import "server-only";

import { readAuthorizedThread } from "@/lib/agent-conversations/citations";
import { conversationRefusal } from "@/lib/agent-conversations/http-errors";
import { retrySourceContention } from "@/lib/agent-conversations/retry-contention";
import { assertAgentId } from "@/lib/agents/definition";
import { resolveProject } from "@/lib/api/project-route-helpers";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { projectSlugSchema } from "@/lib/flow-paths";

/** Authorize the initial route independently of the current attachment. */
export async function authorizeConversationPage(
  slug: string,
  agentId: string,
  conversationId: string,
): Promise<{ key: string; projectId: string }> {
  const actor = await requireActiveSession();

  if (
    !projectSlugSchema.safeParse(slug).success ||
    !conversationId ||
    conversationId.length > 128 ||
    conversationId.includes("\0")
  )
    throw conversationRefusal("conversation_resource_not_found");
  try {
    assertAgentId(agentId);
  } catch (error) {
    if (isMaisterError(error) && error.code === "CONFIG")
      throw conversationRefusal("conversation_resource_not_found");
    throw error;
  }
  const project = await resolveProject(slug).catch((error: unknown) => {
    if (isMaisterError(error) && error.code === "PRECONDITION")
      throw conversationRefusal("conversation_resource_not_found");
    throw error;
  });

  await retrySourceContention(() =>
    getDb().transaction((tx) =>
      readAuthorizedThread(tx, {
        userId: actor.id,
        projectId: project.id,
        agentId,
        conversationId,
      }),
    ),
  );

  return {
    key: contentDigest([actor.id, project.id, agentId, conversationId]),
    projectId: project.id,
  };
}
