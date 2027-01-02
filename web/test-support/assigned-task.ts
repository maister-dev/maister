import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { PgInsertValue } from "drizzle-orm/pg-core";

import { and, eq } from "drizzle-orm";

import { agentProjectLinks, taskActivity, tasks } from "@/lib/db/schema";

type AssignedTask = Readonly<
  Omit<typeof tasks.$inferInsert, "status" | "stage"> &
    Pick<PgInsertValue<typeof tasks>, "status" | "stage"> & {
      assignedAgentLinkId: string;
      targetRevision: number;
    }
>;

/** Seed a fixed task and its last assignment in the same transaction. */
export async function insertAssignedTask<TSchema extends Record<string, unknown>>(
  db: NodePgDatabase<TSchema>,
  task: AssignedTask,
): Promise<typeof tasks.$inferSelect> {
  return db.transaction((tx) => insertAssignedTaskInTransaction(tx, task));
}

/** Use the caller's open transaction when seeding the surrounding Run. */
export async function insertAssignedTaskInTransaction<
  TSchema extends Record<string, unknown>,
>(
  tx: NodePgDatabase<TSchema>,
  task: AssignedTask,
): Promise<typeof tasks.$inferSelect> {
  const { assignedAgentLinkId: linkId, targetRevision: nextTargetRevision } =
    task;
  const previousTargetRevision = nextTargetRevision - 1;

  // Preserve the required prior revision without inventing an earlier agent.
  let assigned: typeof tasks.$inferSelect;

  if (previousTargetRevision === 0) {
    [assigned] = await tx.insert(tasks).values(task).returning();
  } else {
    await tx.insert(tasks).values({
      ...task,
      assignedAgentLinkId: null,
      targetRevision: previousTargetRevision,
    });
    [assigned] = await tx
      .update(tasks)
      .set({ assignedAgentLinkId: linkId, targetRevision: nextTargetRevision })
      .where(and(eq(tasks.id, task.id), eq(tasks.projectId, task.projectId)))
      .returning();
  }

  if (!assigned) throw new Error("Assigned task fixture was not persisted");
  const [link] = await tx
    .select({ agentId: agentProjectLinks.agentId })
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.projectId, assigned.projectId),
        eq(agentProjectLinks.id, linkId),
      ),
    )
    .for("share");

  if (!link)
    throw new Error("Assigned task fixture requires a project attachment");

  await tx.insert(taskActivity).values({
    projectId: assigned.projectId,
    taskId: assigned.id,
    actorType: "system",
    actorId: null,
    eventKind: "execution_target_changed",
    payload: {
      previousTarget: { kind: "unassigned" },
      nextTarget: { kind: "agent", attachmentId: linkId },
      previousTargetRevision,
      nextTargetRevision,
      targetSource: assigned.targetSource,
      viaLegacyFlowId: false,
    },
    agentTargetWitness: {
      version: 1,
      previous: null,
      next: { agentId: link.agentId, linkId },
      previousTargetRevision,
      nextTargetRevision,
    },
  });

  return assigned;
}
