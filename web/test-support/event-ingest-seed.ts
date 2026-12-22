import type { runs } from "@/lib/db/schema";

type RunInsert = typeof runs.$inferInsert;

/** A current-schema ledger row, before assignment and host event delivery.
 * Keep stale epochs and command receipts in the scenario that owns them.
 */
export function scratchEventRun(
  input: Readonly<{
    id: string;
    projectId: string;
    status: "Pending" | "Running";
    flowRevision: string;
  }>,
): RunInsert {
  return {
    ...input,
    runKind: "scratch",
    flowVersion: "scratch",
    executionDataPlaneMode: "canonical_events_v1",
  };
}
