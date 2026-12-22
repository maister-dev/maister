import type { runs } from "@/lib/db/schema";
import type { Pool, PoolClient } from "pg";

type RunInsert = typeof runs.$inferInsert;
type UnpinnedFlowRun = Readonly<{
  id: string;
  taskId: string;
  projectId: string;
  flowId: string;
  status: Extract<RunInsert["status"], "Running" | "NeedsInput" | "Review">;
  currentStepId: string | null;
  flowVersion: string;
}>;

// Existing, unpinned history only. Preserve the caller's transaction clock.
// New admissions must pin the revision and use the production writer.
export async function insertUnpinnedFlowRun(
  db: Pool | PoolClient,
  run: UnpinnedFlowRun,
): Promise<void> {
  const row = { ...run, runKind: "flow" } satisfies RunInsert;

  await db.query(
    `INSERT INTO runs (id, task_id, project_id, flow_id, status, current_step_id, flow_version, run_kind, started_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())`,
    [
      row.id,
      row.taskId,
      row.projectId,
      row.flowId,
      row.status,
      row.currentStepId,
      row.flowVersion,
      row.runKind,
    ],
  );
}
