import "server-only";

import type { EffectiveAgentDefinition } from "./effective";
import type { Db } from "@/lib/execution-host/db";

import { and, eq, isNull } from "drizzle-orm";

import { resolveEffectiveAgentDefinition } from "./effective";

import { agentProjectLinks, agents } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";

/** Inspect the project pin. Task-only platform MCP and skill grants are stripped at launch. */
export function conversationDefinitionRefusal(
  { parsed, resolvedRevision }: EffectiveAgentDefinition,
): "unsupported_agent_kind" | "profile_unqualified" | null {
  if (
    parsed.kind !== "code_delivery" ||
    parsed.mode !== "session" ||
    parsed.riskTier === "destructive" ||
    parsed.flow !== null ||
    !parsed.triggers.includes("manual")
  )
    return "unsupported_agent_kind";
  if (!resolvedRevision || parsed.capabilityProfile?.mcps?.length)
    return "profile_unqualified";

  return null;
}

export async function hasConversationDefinition(
  db: Db,
  projectId: string,
  agentId: string,
): Promise<boolean> {
  try {
    const effective = await resolveEffectiveAgentDefinition({ projectId, agentId }, db);

    return conversationDefinitionRefusal(effective) === null;
  } catch (error) {
    if (isMaisterError(error) && ["CONFIG", "PRECONDITION"].includes(error.code))
      return false;
    throw error;
  }
}

/** True when a project agent attachment is enabled, active, and eligible for private conversations. */
export async function isProjectAgentDiscussable(
  db: Db,
  projectId: string,
  agentId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: agentProjectLinks.id })
    .from(agentProjectLinks)
    .innerJoin(agents, eq(agents.id, agentProjectLinks.agentId))
    .where(
      and(
        eq(agentProjectLinks.projectId, projectId),
        eq(agentProjectLinks.agentId, agentId),
        eq(agentProjectLinks.enabled, true),
        eq(agents.enabled, true),
        isNull(agents.quarantinedAt),
        eq(agents.kind, "code_delivery"),
      ),
    )
    .limit(1);

  return Boolean(row) && hasConversationDefinition(db, projectId, agentId);
}
