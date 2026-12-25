import type { StartedPostgresTestDb } from "./pg-container";

import { sql } from "drizzle-orm";
import { onTestFinished } from "vitest";

import { seedProjectRow, seedRun } from "./execution-host-seed";

import { countLiveRuns } from "@/lib/scheduler";

const limits = {
  agent: "MAISTER_MAX_CONCURRENT_AGENTS",
  flow: "MAISTER_MAX_CONCURRENT_RUNS",
} as const;

/**
 * Keep the host eligible and leave admission to the real scheduler.
 * Only for serial cases in a private worker. Release before driving the Run.
 */
export async function occupySchedulerPool(
  { db }: StartedPostgresTestDb,
  pool: keyof typeof limits,
): Promise<() => Promise<void>> {
  const resources = new AsyncDisposableStack();
  const release = (): Promise<void> => resources.disposeAsync();

  onTestFinished(release);
  const project = await seedProjectRow(db);

  resources.defer(async () => {
    const removed = await db.execute(
      sql`DELETE FROM projects WHERE id=${project.id}`,
    );

    if (removed.rowCount !== 1)
      throw new Error("Scheduler fixture lost its project");
  });
  const runId = await seedRun(db, {
    projectId: project.id,
    runKind: pool,
    status: "Running",
    ...(pool === "agent" ? { agentWorkspace: "none" as const } : {}),
  });

  resources.defer(async () => {
    const removed = await db.execute(sql`
      DELETE FROM runs WHERE id=${runId} AND project_id=${project.id}
        AND status='Running' AND run_kind=${pool}`);

    if (removed.rowCount !== 1)
      throw new Error("Scheduler fixture lost its occupied slot");
  });
  const key = limits[pool];
  const previous = process.env[key];

  resources.defer(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  process.env[key] = "1";
  if ((await countLiveRuns(db, pool)) < 1)
    throw new Error("Scheduler did not count the fixture Run");

  return release;
}
