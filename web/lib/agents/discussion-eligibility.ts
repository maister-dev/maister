import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, isNull } from "drizzle-orm";

import { agentProjectLinks, agents } from "@/lib/db/schema";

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

  return Boolean(row);
}
