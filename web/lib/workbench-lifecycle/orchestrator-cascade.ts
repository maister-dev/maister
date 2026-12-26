import "server-only";

import type { LifecycleRun } from "./types";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import { db } from "./db";

// M37 (ADR-098) T7.4: when a FLOW run being stopped/dropped is an orchestrator
// (status WaitingOnChildren OR it has run-tree children), abandon its whole
// sub-tree FIRST (children-first ordering) AND stop every cascaded
// descendant's live session — the cascade flips rows only, and a grandchild
// left live keeps spending under its terminal row — so no in-flight or queued
// child outlives the cancelled coordinator. Idempotent — a second call (e.g.
// the drop after a stop in stopThenDrop) finds every descendant already
// terminal and cascades nothing. Lazy imports keep the cascade's
// scheduler/query graph out of this module's static eval graph (mirrors the
// agent/scratch service imports). The default WorkbenchLifecycleDeps wires this
// as cascadeOrchestratorIfNeeded.
export async function cascadeOrchestratorIfNeeded(
  run: Pick<LifecycleRun, "id" | "runKind" | "status" | "taskId">,
  owner?: {
    db: ExecutionDb;
    lockCascadeOwner: (tx: ExecutionDb) => Promise<void>;
  },
): Promise<void> {
  if (run.runKind !== "flow") return;

  const { getChildRuns } = await import("@/lib/queries/run");
  const database = owner?.db ?? db();
  const hasChildren =
    run.status === "WaitingOnChildren"
      ? true
      : (await getChildRuns(run.id, database)).length > 0;

  if (!hasChildren) return;

  const { cascadeAbandonRunTreeAndStopSessions } =
    await import("@/lib/orchestrator/cascade");

  await cascadeAbandonRunTreeAndStopSessions(
    run.id,
    run.taskId,
    "user_stopped",
    {
      db: database,
      lockCascadeOwner: owner?.lockCascadeOwner,
      logLabel: "[workbench.cascade]",
    },
  );
}
