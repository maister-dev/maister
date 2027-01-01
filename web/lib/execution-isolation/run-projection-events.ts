import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, isNull } from "drizzle-orm";

import { RUN_ISOLATION_CHANGED } from "./run-projection-contract";

import { runs } from "@/lib/db/schema";
import { notifyRunIsolationChanged } from "@/lib/runs/peek-wake";
import { appendManagerRunStreamEvent } from "@/lib/runs/run-stream-event";

export async function publishRunIsolationChanged(
  tx: Db,
  runId: string,
  bindingId: string,
  state: "pending" | "applied" | "retired" | "held",
): Promise<void> {
  const [shared] = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.id, runId), isNull(runs.agentConversationId)))
    .limit(1);

  if (!shared) return;

  await appendManagerRunStreamEvent(tx, {
    runId,
    sourceKey: `isolation:${bindingId}:${state}`,
    event: { type: RUN_ISOLATION_CHANGED },
  });
  await notifyRunIsolationChanged(tx, runId);
}
