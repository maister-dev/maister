import type { Db } from "@/lib/execution-host/db";

import { runs } from "@/lib/db/schema";

type RunInsert = typeof runs.$inferInsert;

type EventRun = Readonly<{
  id: string;
  projectId: string;
  status: "Pending" | "Running" | "NeedsInputIdle";
  flowRevision: string;
}>;

/** A current-schema ledger row, before assignment and host event delivery.
 * Keep stale epochs and command receipts in the scenario that owns them.
 */
export function scratchEventRun(input: EventRun): RunInsert {
  return {
    ...input,
    runKind: "scratch",
    flowVersion: "scratch",
    executionDataPlaneMode: "canonical_events_v1",
  };
}

export async function insertScratchEventRun(
  db: Pick<Db, "insert">,
  input: EventRun,
): Promise<void> {
  await db.insert(runs).values(scratchEventRun(input));
}
