import "server-only";

import { readAuthorizedThread } from "@/lib/agent-conversations/citations";
import { resolveProject } from "@/lib/api/project-route-helpers";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";

/** Authorize the initial route independently of the current attachment. */
export async function authorizeConversationPage(
  slug: string,
  agentId: string,
  conversationId: string,
): Promise<string> {
  const actor = await requireActiveSession();
  const project = await resolveProject(slug);

  await getDb().transaction((tx) =>
    readAuthorizedThread(tx, {
      userId: actor.id,
      projectId: project.id,
      agentId,
      conversationId,
    }),
  );

  return JSON.stringify([actor.id, project.id, agentId, conversationId]);
}
