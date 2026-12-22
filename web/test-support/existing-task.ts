import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { eq, sql } from "drizzle-orm";

import { projects, tasks } from "@/lib/db/schema";

type TaskRow = typeof tasks.$inferInsert;
type ExistingTask = Readonly<
  TaskRow & Required<Pick<TaskRow, "number" | "attemptNumber">>
>;

// For route fixtures that need a fixed task ID and an existing attempt.
// Use createTask for new intake, including numbering and activity emission.
export async function insertExistingTask(
  db: NodePgDatabase,
  task: ExistingTask,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .update(projects)
      .set({
        nextTaskNumber: sql`greatest(${projects.nextTaskNumber}, ${task.number + 1})`,
      })
      .where(eq(projects.id, task.projectId));
    await tx.insert(tasks).values(task);
  });
}
