import type { ExecutionAssignment } from "@/lib/db/schema";
import type { Db } from "./db";

import { and, desc, eq } from "drizzle-orm";

import { executionAssignments } from "@/lib/db/schema";

export async function getActiveAssignment(
  db: Pick<Db, "select">,
  runId: string,
): Promise<ExecutionAssignment | null> {
  const rows = await db
    .select()
    .from(executionAssignments)
    .where(
      and(
        eq(executionAssignments.runId, runId),
        eq(executionAssignments.state, "active"),
      ),
    )
    .limit(1);

  return rows[0] ?? null;
}

// The run's newest assignment regardless of state — what a teardown command
// binds to when the run's incarnation already ended (`released`), so a
// checkpoint/delete never mints a fresh epoch just to address a dead session.
export async function getLatestAssignment(
  db: Pick<Db, "select">,
  runId: string,
): Promise<ExecutionAssignment | null> {
  const rows = await db
    .select()
    .from(executionAssignments)
    .where(eq(executionAssignments.runId, runId))
    .orderBy(desc(executionAssignments.epoch))
    .limit(1);

  return rows[0] ?? null;
}

export async function getAssignmentById(
  db: Db,
  id: string,
): Promise<ExecutionAssignment | null> {
  const rows = await db
    .select()
    .from(executionAssignments)
    .where(eq(executionAssignments.id, id))
    .limit(1);

  return rows[0] ?? null;
}
