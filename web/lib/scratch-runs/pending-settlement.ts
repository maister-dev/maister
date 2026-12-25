import "server-only";

import type { BoundClient, ExecutionHosts } from "@/lib/execution-host/client";
import type { Db } from "@/lib/execution-host/db";

import { and, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import {
  scratchAttachments,
  scratchTurnInputBytes,
  scratchTurnInputCaptures,
  scratchTurnInputItems,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { closeOpenScratchPermissions } from "@/lib/scratch-runs/open-permissions";

const log = pino({
  name: "scratch-pending-settlement",
  level: process.env.LOG_LEVEL ?? "info",
});

export type AbandonedProvisionalObjectBatch = Readonly<{
  runId: string;
  assignmentId: string | null;
  objects: readonly Readonly<{ objectId: string; generation: number }>[];
}>;

/**
 * Atomically abandon all `staged` / `publishing` `scratch_turn_input_captures`
 * for `runId` inside the caller's locked terminal transaction, retire every
 * transient `scratch_turn_input_bytes` row, release provisional GC holds, and
 * return unreferenced provisional runtime objects (excluding any object already
 * linked into retained `scratch_attachments` history) for post-commit deletion.
 */
export async function abandonActiveScratchCapturesInTx(
  tx: Db,
  runId: string,
  reasonCode: string,
  now: Date = new Date(),
): Promise<AbandonedProvisionalObjectBatch[]> {
  const activeCaptures = await tx
    .select({
      capture: scratchTurnInputCaptures,
      leaseActive: sql<boolean>`${scratchTurnInputCaptures.state} = 'publishing' AND ${scratchTurnInputCaptures.leaseExpiresAt} IS NOT NULL AND ${scratchTurnInputCaptures.leaseExpiresAt} > clock_timestamp()`,
    })
    .from(scratchTurnInputCaptures)
    .where(
      and(
        eq(scratchTurnInputCaptures.runId, runId),
        inArray(scratchTurnInputCaptures.state, ["staged", "publishing"]),
      ),
    )
    .for("update");

  if (activeCaptures.some((row) => row.leaseActive))
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "Scratch is waiting for an active input publisher", {
      details: { reason: "addressed_stop_pending" },
    });

  return retireScratchCapturesInTx(
    tx,
    runId,
    activeCaptures.map((row) => row.capture),
    "abandoned",
    reasonCode,
    now,
  );
}

/** Caller holds the Run and each active capture row lock. */
export async function retireScratchCapturesInTx(
  tx: Db,
  runId: string,
  activeCaptures: readonly Pick<
    typeof scratchTurnInputCaptures.$inferSelect,
    "id" | "executionAssignmentId"
  >[],
  state: "abandoned" | "blocked",
  reasonCode: string,
  now: Date,
): Promise<AbandonedProvisionalObjectBatch[]> {
  if (activeCaptures.length === 0) return [];
  const captureIds = activeCaptures.map((cap) => cap.id);
  const items = await tx
    .select()
    .from(scratchTurnInputItems)
    .where(inArray(scratchTurnInputItems.captureId, captureIds));
  const itemIds = items.map((item) => item.id);

  if (itemIds.length > 0) {
    await tx
      .delete(scratchTurnInputBytes)
      .where(inArray(scratchTurnInputBytes.itemId, itemIds));
    await tx
      .update(scratchTurnInputItems)
      .set({ publicationState: "failed", updatedAt: now })
      .where(
        and(
          inArray(scratchTurnInputItems.id, itemIds),
          inArray(scratchTurnInputItems.publicationState, [
            "pending",
            "reserved",
            "uploaded",
          ]),
        ),
      );
  }

  await tx
    .update(scratchTurnInputCaptures)
    .set({
      state,
      leaseToken: null,
      leaseExpiresAt: null,
      nextAttemptAt: null,
      lastErrorCode: reasonCode,
      updatedAt: now,
    })
    .where(inArray(scratchTurnInputCaptures.id, captureIds));

  // Protect any object already linked into legitimate retained `scratch_attachments` history.
  const linkedAttachments = await tx
    .select({
      runtimeObjectId: scratchAttachments.runtimeObjectId,
      value: scratchAttachments.value,
      kind: scratchAttachments.kind,
    })
    .from(scratchAttachments)
    .where(eq(scratchAttachments.runId, runId));
  const linkedSet = new Set<string>();

  for (const att of linkedAttachments) {
    if (att.runtimeObjectId) linkedSet.add(att.runtimeObjectId);
    if (att.kind === "uploaded_file" && att.value) linkedSet.add(att.value);
  }

  const byAssignment = new Map<
    string | null,
    Map<string, { objectId: string; generation: number }>
  >();

  for (const cap of activeCaptures) {
    const capItems = items.filter((item) => item.captureId === cap.id);

    for (const item of capItems) {
      if (!item.runtimeObjectId || linkedSet.has(item.runtimeObjectId))
        continue;
      const key = cap.executionAssignmentId ?? null;
      const bucket = byAssignment.get(key) ?? new Map();

      bucket.set(item.runtimeObjectId, {
        objectId: item.runtimeObjectId,
        generation: item.runtimeObjectGeneration ?? 1,
      });
      byAssignment.set(key, bucket);
    }
  }

  const batches: AbandonedProvisionalObjectBatch[] = [];

  for (const [assignmentId, map] of byAssignment.entries()) {
    if (map.size > 0) {
      batches.push({
        runId,
        assignmentId,
        objects: [...map.values()],
      });
    }
  }

  return batches;
}

/**
 * Best-effort host cleanup of unreferenced provisional runtime objects after
 * terminal quiescence commits. Never disturbs retained history objects.
 */
export async function cleanupAbandonedProvisionalObjects(
  db: Db,
  batches: readonly AbandonedProvisionalObjectBatch[],
  opts: Readonly<{
    executionHosts?: ExecutionHosts;
    client?: BoundClient;
  }> = {},
): Promise<void> {
  for (const batch of batches) {
    if (batch.objects.length === 0) continue;
    try {
      const hosts = opts.executionHosts ?? createExecutionHosts({ db });
      const client =
        opts.client &&
        batch.assignmentId !== null &&
        opts.client.assignment.id === batch.assignmentId &&
        opts.client.assignment.runId === batch.runId
          ? opts.client
          : batch.assignmentId
            ? await hosts.forAssignment({ id: batch.assignmentId })
            : await hosts.forRun(batch.runId, { teardown: true });

      for (const obj of batch.objects) {
        await client.deleteRuntimeObject(obj).catch((err) => {
          const code =
            err && typeof err === "object" && "code" in err
              ? String((err as { code?: unknown }).code ?? "INTERNAL")
              : "INTERNAL";
          const reason =
            err &&
            typeof err === "object" &&
            "details" in err &&
            typeof (err as { details?: { reason?: unknown } }).details
              ?.reason === "string"
              ? (err as { details: { reason: string } }).details.reason
              : "delete_failed";

          log.warn(
            {
              runId: batch.runId,
              objectId: obj.objectId,
              code,
              reason,
            },
            "failed best-effort deletion of abandoned Scratch provisional runtime object",
          );
        });
      }
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err
          ? String((err as { code?: unknown }).code ?? "INTERNAL")
          : "INTERNAL";
      const reason =
        err &&
        typeof err === "object" &&
        "details" in err &&
        typeof (err as { details?: { reason?: unknown } }).details?.reason ===
          "string"
          ? (err as { details: { reason: string } }).details.reason
          : "client_unavailable";

      log.warn(
        {
          runId: batch.runId,
          code,
          reason,
        },
        "skipped provisional runtime object cleanup because execution client was unavailable",
      );
    }
  }
}

/**
 * Shared once-only terminal settlement guard for Scratch Runs across crash,
 * stop, discard, and admin operational stop paths:
 * - closes open permissions,
 * - abandons active turn input captures & retires transient staging bytes,
 * - releases the active execution assignment & capacity slot strictly once.
 */
export async function settleScratchTerminalInTx(
  tx: Db,
  args: Readonly<{
    runId: string;
    releaseReason: "stopped" | "abandoned" | "crashed" | "failed";
    captureReason: string;
    now: Date;
  }>,
): Promise<AbandonedProvisionalObjectBatch[]> {
  await closeOpenScratchPermissions(tx, args.runId, args.now);
  const abandonedBatches = await abandonActiveScratchCapturesInTx(
    tx,
    args.runId,
    args.captureReason,
    args.now,
  );

  await releaseAssignmentForRun(tx, args.runId, args.releaseReason, {
    now: args.now,
  });

  return abandonedBatches;
}
