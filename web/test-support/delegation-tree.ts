import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { runs } from "@/lib/db/schema";

// These pre-existing rows define the caller's authority and ancestry. The
// route under test still admits the new child and issues its own credentials.
type Position = Readonly<{
  id: string;
  projectId: string;
  parentRunId: string | null;
  rootRunId: string | null;
}>;

export function delegationAgent(
  position: Position & Readonly<{ agentId: string }>,
) {
  return {
    ...position,
    runKind: "agent",
    status: "Running",
    flowVersion: "agent",
    flowRevision: "manual",
  } as const satisfies typeof runs.$inferInsert;
}

export function delegationCoordinator(
  position: Position & Readonly<{ taskId: string | null }>,
) {
  return {
    ...position,
    runKind: "flow",
    status: "Running",
    flowVersion: "v1",
    flowRevision: "manual",
  } as const satisfies typeof runs.$inferInsert;
}

export async function insertDelegationMember(
  db: Pick<NodePgDatabase, "insert">,
  row: ReturnType<typeof delegationAgent | typeof delegationCoordinator>,
): Promise<void> {
  await db.insert(runs).values(row);
}
