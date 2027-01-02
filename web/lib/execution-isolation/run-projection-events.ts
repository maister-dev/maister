import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { RUN_ISOLATION_CHANGED } from "./run-projection-contract";

import { sharedRunPredicate } from "@/lib/agent-conversations/shared-run";
import { runs } from "@/lib/db/schema";
import { notifyRunIsolationChanged } from "@/lib/runs/peek-wake";
import { appendManagerRunStreamEvent } from "@/lib/runs/run-stream-event";

export async function publishRunIsolationChanged(
  tx: Db,
  runId: string,
  bindingId: string,
  state: "pending" | "applied" | "retired" | "held",
): Promise<void> {
  const predicate = await sharedRunPredicate(tx, runId);
  const [shared] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(predicate)
    .limit(1);

  if (!shared) return;

  await appendManagerRunStreamEvent(tx, {
    runId,
    sourceKey: `isolation:${bindingId}:${state}`,
    event: { type: RUN_ISOLATION_CHANGED },
  });
  await notifyRunIsolationChanged(tx, runId);
}
