import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { BoundClient, ExecutionHosts } from "@/lib/execution-host";

import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import pino from "pino";

import {
  executionAssignments,
  executionRuntimeObjects,
  runs,
  scratchAttachments,
  scratchRuns,
  scratchTurnInputBytes,
  scratchTurnInputCaptures,
  scratchTurnInputItems,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { createExecutionHosts, isFencedError } from "@/lib/execution-host";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import { deterministicRuntimeObjectId } from "@/lib/execution-host/runtime-objects";
import {
  safeUploadFileName,
  scratchUploadLogicalName,
} from "@/lib/scratch-runs/attachments";

const log = pino({
  name: "scratch-input-publication",
  level: process.env.LOG_LEVEL ?? "info",
});

export const SCRATCH_INPUT_PUBLICATION_LEASE_MS = 2 * 60_000;
export const SCRATCH_INPUT_PUBLICATION_BATCH_LIMIT = 16;
export const SCRATCH_INPUT_PUBLICATION_MAX_ATTEMPTS = 24;
const BASE_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;

export type ScratchInputPublicationHooks = Readonly<{
  executionHosts?: ExecutionHosts;
  client?: BoundClient;
  now?: Date;
  /**
   * `"commit"` (default, used by launch & recovery): atomically links
   * `scratch_attachments`, marks capture `published`, deletes staging bytes,
   * and advances `pre_create_stage = 'ready_for_create'`.
   * `"uploads_only"` (used by follow-up sends in T25): reserves & uploads items
   * and binds provisional `runtime_object_id` holds on `scratch_turn_input_items`,
   * leaving final history link & capture publication to the caller's locked commit tx.
   */
  finalize?: "commit" | "uploads_only";
  /** Deterministic test barrier invoked before reserving the first unpublished item. */
  onBeforeReserve?: () => Promise<void>;
  /** Deterministic test barrier invoked after uploading items, before linking scratch_attachments. */
  onAfterUploadBeforeLink?: () => Promise<void>;
}>;

export type PublishedTurnInputItem = Readonly<{
  itemId: string;
  ordinal: number;
  objectId: string;
  generation: number;
  fileName: string;
  label: string | null;
  mimeType: string;
  byteSize: number;
  sha256: string;
  sourceProvenance: typeof scratchAttachments.$inferInsert.sourceProvenance;
}>;

export type PublishScratchCaptureResult =
  | {
      outcome: "published";
      captureId: string;
      runId: string;
      uploaded: PublishedTurnInputItem[];
      lease: ScratchPublicationLease;
    }
  | { outcome: "skipped"; reason: string };

function computePublicationBackoffMs(attempts: number): number {
  const safe = Math.max(1, Math.floor(attempts));

  return Math.min(
    MAX_BACKOFF_MS,
    BASE_BACKOFF_MS * Math.pow(2, Math.min(safe - 1, 5)),
  );
}

/**
 * Lazily read one bounded window from transient `scratch_turn_input_bytes`
 * without buffering a 25 MiB upload in Web process memory.
 */
export async function readStagedTurnInputWindow(
  db: Db,
  itemId: string,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(length) ||
    length < 0
  ) {
    throw new MaisterError("PRECONDITION", "Invalid staged window bounds", {
      details: { reason: "runtime_object_integrity_mismatch" },
    });
  }
  if (length === 0) return new Uint8Array(0);

  // PostgreSQL substring(bytea FROM 1-based-offset FOR length)
  const [row] = await db
    .select({
      chunk: sql<Buffer>`substring(${scratchTurnInputBytes.bytes} FROM ${offset + 1} FOR ${length})`,
    })
    .from(scratchTurnInputBytes)
    .where(eq(scratchTurnInputBytes.itemId, itemId))
    .limit(1);

  if (!row?.chunk || row.chunk.byteLength !== length) {
    throw new MaisterError(
      "CONFLICT",
      "Staged Scratch upload bytes are missing or incomplete",
      { details: { reason: "transfer_interrupted" } },
    );
  }

  return new Uint8Array(
    row.chunk.buffer,
    row.chunk.byteOffset,
    row.chunk.byteLength,
  );
}

type ScratchCaptureClaim = {
  capture: typeof scratchTurnInputCaptures.$inferSelect;
  leaseToken: string;
  runStatus: string;
  assignmentId: string;
  assignmentEpoch: number;
  preCreateStage: string | null;
};
export type ScratchPublicationLease = Pick<ScratchCaptureClaim, "leaseToken" | "assignmentId" | "assignmentEpoch">;

function publicationOwner(captureId: string, owner: ScratchPublicationLease) {
  return and(
    eq(scratchTurnInputCaptures.id, captureId),
    eq(scratchTurnInputCaptures.state, "publishing"),
    eq(scratchTurnInputCaptures.leaseToken, owner.leaseToken),
    eq(scratchTurnInputCaptures.executionAssignmentId, owner.assignmentId),
    eq(scratchTurnInputCaptures.assignmentEpoch, owner.assignmentEpoch),
    sql`${scratchTurnInputCaptures.leaseExpiresAt} > clock_timestamp()`,
  );
}

/**
 * Acquire an exclusive time-bounded lease on a `staged` or expired `publishing`
 * capture. Returns null when the capture is already published, terminal, or
 * currently owned by another active lease.
 */
async function claimCaptureLease(
  db: Db,
  captureId: string,
  now: Date,
): Promise<ScratchCaptureClaim | null> {
  const leaseToken = randomUUID();
  const leaseExpiresAt = new Date(
    now.getTime() + SCRATCH_INPUT_PUBLICATION_LEASE_MS,
  );

  return db.transaction(async (tx) => {
    const [cap] = await tx
      .select()
      .from(scratchTurnInputCaptures)
      .where(eq(scratchTurnInputCaptures.id, captureId))
      .for("update");

    if (!cap || cap.deadlineAt <= now) return null;
    if (cap.state !== "staged" && cap.state !== "publishing") return null;
    if (
      cap.state === "publishing" &&
      cap.leaseExpiresAt &&
      cap.leaseExpiresAt.getTime() > now.getTime()
    ) {
      return null;
    }

    const [owner] = await tx
      .select({
        runStatus: runs.status,
        executionAssignmentId: runs.executionAssignmentId,
        assignmentState: executionAssignments.state,
        assignmentEpoch: executionAssignments.epoch,
        stoppedAt: executionAssignments.addressedStopRequestedAt,
        preCreateStage: scratchRuns.preCreateStage,
      })
      .from(runs)
      .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
      .innerJoin(
        executionAssignments,
        eq(executionAssignments.id, runs.executionAssignmentId),
      )
      .where(eq(runs.id, cap.runId))
      .limit(1);

    const activeCaptureStatuses = new Set([
      "Pending",
      "Running",
      "NeedsInput",
      "NeedsInputIdle",
      "HumanWorking",
    ]);

    if (
      !owner ||
      !owner.executionAssignmentId ||
      owner.assignmentState !== "active" ||
      owner.stoppedAt !== null ||
      (cap.executionAssignmentId !== null && (cap.executionAssignmentId !== owner.executionAssignmentId ||
        cap.assignmentEpoch !== owner.assignmentEpoch)) ||
      !activeCaptureStatuses.has(owner.runStatus)
    ) {
      return null;
    }

    const [claimed] = await tx
      .update(scratchTurnInputCaptures)
      .set({
        state: "publishing",
        leaseToken,
        leaseExpiresAt,
        executionAssignmentId: owner.executionAssignmentId,
        assignmentEpoch: owner.assignmentEpoch,
        attemptCount: cap.attemptCount + 1,
        updatedAt: now,
      })
      .where(
        and(
          eq(scratchTurnInputCaptures.id, captureId),
          inArray(scratchTurnInputCaptures.state, ["staged", "publishing"]),
        ),
      )
      .returning();

    if (!claimed) return null;

    return {
      capture: claimed,
      leaseToken,
      runStatus: owner.runStatus,
      assignmentId: owner.executionAssignmentId,
      assignmentEpoch: owner.assignmentEpoch,
      preCreateStage: owner.preCreateStage,
    };
  });
}

export async function assertCaptureLeaseCurrent(
  tx: Db,
  captureId: string,
  leaseToken: string,
  assignmentId: string,
  assignmentEpoch: number,
): Promise<boolean> {
  const [row] = await tx
    .select({
      state: scratchTurnInputCaptures.state,
      leaseToken: scratchTurnInputCaptures.leaseToken,
      assignmentId: runs.executionAssignmentId,
      assignmentState: executionAssignments.state,
      assignmentEpoch: executionAssignments.epoch,
      stoppedAt: executionAssignments.addressedStopRequestedAt,
    })
    .from(scratchTurnInputCaptures)
    .innerJoin(runs, eq(runs.id, scratchTurnInputCaptures.runId))
    .innerJoin(
      executionAssignments,
      eq(executionAssignments.id, runs.executionAssignmentId),
    )
    .where(publicationOwner(captureId, { leaseToken, assignmentId, assignmentEpoch }))
    .for("update", { of: scratchTurnInputCaptures })
    .limit(1);

  return Boolean(
    row &&
    row.state === "publishing" &&
    row.leaseToken === leaseToken &&
    row.assignmentId === assignmentId &&
    row.assignmentState === "active" &&
    row.assignmentEpoch === assignmentEpoch &&
    row.stoppedAt === null,
  );
}

/**
 * Publish all staged `uploaded_file` items for a single `scratch_turn_input_captures`
 * row idempotently into `execution_runtime_objects` and link them atomically into
 * `scratch_attachments` before retiring transient `scratch_turn_input_bytes`.
 *
 * Reconciles strictly via PostgreSQL `execution_runtime_objects` and ledger
 * `getCommandReceipt` — NEVER invokes unsupported outbound `getRuntimeObject`.
 */
export async function publishScratchTurnInputCaptureById(
  db: Db,
  captureId: string,
  opts: ScratchInputPublicationHooks = {},
): Promise<PublishScratchCaptureResult> {
  const now = opts.now ?? new Date();
  const claimed = await claimCaptureLease(db, captureId, now);

  if (!claimed) {
    return { outcome: "skipped", reason: "not_claimable" };
  }

  return publishClaimedScratchCapture(db, claimed, opts);
}

// Once this publisher has returned from I/O, Stop can own cleanup. It still
// waits for durable reserve/upload receipts, including uncertain deliveries.
async function retireStoppedPublisher(db: Db, claimed: ScratchCaptureClaim): Promise<void> {
  await db.update(scratchTurnInputCaptures)
    .set({ leaseExpiresAt: sql`clock_timestamp()` })
    .where(and(
      publicationOwner(claimed.capture.id, claimed),
      sql`exists (
        select 1 from ${executionAssignments}
        where ${executionAssignments.id} = ${claimed.assignmentId}
          and ${executionAssignments.epoch} = ${claimed.assignmentEpoch}
          and ${executionAssignments.addressedStopRequestedAt} is not null
      )`,
    ));
}

async function publishClaimedScratchCapture(
  db: Db,
  claimed: ScratchCaptureClaim,
  opts: ScratchInputPublicationHooks,
): Promise<PublishScratchCaptureResult> {
  let result: PublishScratchCaptureResult;
  try {
    result = await transferScratchCapture(db, claimed, opts);
  } catch (error) {
    if (opts.finalize === "uploads_only") {
      await abandonScratchTurnInputCapture(db, claimed.capture.id, "abandoned", "transfer_interrupted", {
        lease: claimed, client: opts.client, executionHosts: opts.executionHosts,
      });
    } else {
      await retireStoppedPublisher(db, claimed);
    }
    throw error;
  }
  if (result.outcome === "skipped" && result.reason === "lease_lost")
    await retireStoppedPublisher(db, claimed);
  return result;
}

async function transferScratchCapture(
  db: Db,
  claimed: ScratchCaptureClaim,
  opts: ScratchInputPublicationHooks,
): Promise<PublishScratchCaptureResult> {
  const { capture, leaseToken, assignmentId, assignmentEpoch } = claimed;
  const lease = { leaseToken, assignmentId, assignmentEpoch };
  async function withClaim<T>(action: (tx: Db) => Promise<T>): Promise<T> {
    return db.transaction(async (tx) => {
      if (!(await assertCaptureLeaseCurrent(tx, capture.id, leaseToken, assignmentId, assignmentEpoch)))
        throw new MaisterError("CONFLICT", "Scratch input publication is no longer current", {
          details: { reason: "publication_lease_lost" },
        });
      await tx.update(scratchTurnInputCaptures)
        .set({ leaseExpiresAt: new Date(Date.now() + SCRATCH_INPUT_PUBLICATION_LEASE_MS) })
        .where(publicationOwner(capture.id, lease));
      return action(tx);
    });
  }
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  const client =
    opts.client ?? (await hosts.forRun(capture.runId, { assignmentId }));

  const items = await db
    .select()
    .from(scratchTurnInputItems)
    .where(eq(scratchTurnInputItems.captureId, capture.id))
    .orderBy(asc(scratchTurnInputItems.ordinal));

  const uploadItems = items.filter((item) => item.kind === "uploaded_file");
  const publishedItems: PublishedTurnInputItem[] = [];

  for (const item of uploadItems) {
    const safeName = safeUploadFileName(item.fileName ?? item.value);
    const sha256 = item.sha256;
    const byteSize = item.byteSize;

    if (!sha256 || byteSize === null) {
      throw new MaisterError(
        "CONFLICT",
        "Staged upload item is missing cryptographic metadata",
        { details: { reason: "unsafe_to_retry" } },
      );
    }

    const objectId =
      item.runtimeObjectId ??
      deterministicRuntimeObjectId({
        runId: capture.runId,
        sourceKey: `scratch-upload:${assignmentId}:e${assignmentEpoch}:${capture.turnScopeKey}:${item.ordinal}:${safeName}`,
        sha256,
      });

    // Step 1: Reconcile strictly from canonical PostgreSQL catalogue first
    // (never calling unsupported outbound `getRuntimeObject`).
    const [existingObj] = await db
      .select()
      .from(executionRuntimeObjects)
      .where(
        and(
          eq(executionRuntimeObjects.id, objectId),
          eq(executionRuntimeObjects.runId, capture.runId),
          eq(executionRuntimeObjects.executionAssignmentId, assignmentId),
          eq(executionRuntimeObjects.assignmentEpoch, assignmentEpoch),
        ),
      )
      .limit(1);

    let generation =
      existingObj?.generation ?? item.runtimeObjectGeneration ?? 1;
    let alreadyAvailable = false;

    if (existingObj && existingObj.state === "available") {
      if (
        existingObj.declaredSha256 !== sha256 ||
        existingObj.declaredSizeBytes !== BigInt(byteSize)
      ) {
        throw new MaisterError(
          "CONFLICT",
          "Runtime object is already sealed with mismatched content",
          { details: { reason: "unsafe_to_retry" } },
        );
      }
      alreadyAvailable = true;
    }

    if (!alreadyAvailable) {
      if (opts.onBeforeReserve) {
        await opts.onBeforeReserve();
      }

      // Renew capture lease and ensure assignment has not been fenced before I/O.
      const leaseStillValid = await assertCaptureLeaseCurrent(
        db,
        capture.id,
        leaseToken,
        assignmentId,
        assignmentEpoch,
      );

      if (!leaseStillValid) {
        return { outcome: "skipped", reason: "lease_lost" };
      }

      const reserved = await client.reserveRuntimeObject({
        objectId,
        kind: "attachment",
        logicalName: scratchUploadLogicalName({
          scope: `${capture.turnScopeKey}-${item.ordinal}`,
          fileName: safeName,
        }),
        mimeType: item.mimeType ?? "application/octet-stream",
        sizeBytes: byteSize,
        sha256,
        generation: 1,
        retentionClass: "run",
      });

      generation = reserved.generation;

      // Immediately bind provisional `runtime_object_id` onto `scratch_turn_input_items`
      // so `evaluateRuntimeObjectHold` protects this object from retention GC even
      // if the worker dies before upload finishes or before history linking commits.
      const reservedAt = new Date();

      await withClaim(async (tx) => tx.update(scratchTurnInputItems)
        .set({
          value: objectId,
          runtimeObjectId: objectId,
          runtimeObjectGeneration: generation,
          publicationState:
            reserved.state === "available" ? "uploaded" : "reserved",
          updatedAt: reservedAt,
        })
        .where(eq(scratchTurnInputItems.id, item.id)));

      if (reserved.state === "available") {
        if (reserved.sha256 !== sha256 || reserved.sizeBytes !== byteSize) {
          throw new MaisterError(
            "CONFLICT",
            "Runtime object is already sealed with mismatched content",
            { details: { reason: "unsafe_to_retry" } },
          );
        }
      } else {
        await withClaim(async () => undefined);
        const uploadedMeta = await client.uploadRuntimeObject({
          objectId,
          generation,
          sha256,
          sizeBytes: byteSize,
          readWindow: (offset, length) =>
            withClaim((tx) => readStagedTurnInputWindow(tx, item.id, offset, length)),
        });

        if (
          uploadedMeta.state !== "available" ||
          uploadedMeta.sha256 !== sha256 ||
          uploadedMeta.sizeBytes !== byteSize
        ) {
          throw new MaisterError(
            "CONFLICT",
            "Uploaded runtime object failed integrity verification",
            { details: { reason: "transfer_interrupted" } },
          );
        }

        await withClaim(async (tx) => tx.update(scratchTurnInputItems)
          .set({
            value: objectId,
            runtimeObjectId: objectId,
            runtimeObjectGeneration: uploadedMeta.generation,
            publicationState: "uploaded",
            updatedAt: new Date(),
          })
          .where(eq(scratchTurnInputItems.id, item.id)));
        generation = uploadedMeta.generation;
      }

      log.info(
        {
          runId: capture.runId,
          captureId: capture.id,
          ordinal: item.ordinal,
          byteSize,
          objectId,
        },
        "scratch turn input uploaded and verified",
      );
    } else if (
      item.runtimeObjectId !== objectId ||
      item.publicationState !== "uploaded"
    ) {
      await withClaim(async (tx) => tx.update(scratchTurnInputItems)
        .set({
          value: objectId,
          runtimeObjectId: objectId,
          runtimeObjectGeneration: generation,
          publicationState: "uploaded",
          updatedAt: new Date(),
        })
        .where(eq(scratchTurnInputItems.id, item.id)));
    }

    publishedItems.push({
      itemId: item.id,
      ordinal: item.ordinal,
      objectId,
      generation,
      fileName: safeName,
      label: item.label,
      mimeType: item.mimeType ?? "application/octet-stream",
      byteSize,
      sha256,
      sourceProvenance:
        (item.sourceProvenance as typeof scratchAttachments.$inferInsert.sourceProvenance) ??
        null,
    });
  }

  if (opts.onAfterUploadBeforeLink) {
    await opts.onAfterUploadBeforeLink();
  }

  if (opts.finalize === "uploads_only") {
    if (!(await assertCaptureLeaseCurrent(db, capture.id, leaseToken, assignmentId, assignmentEpoch))) {
      await abandonScratchTurnInputCapture(db, capture.id, "abandoned", "commit_fenced", { client, lease });
      return { outcome: "skipped", reason: "commit_fenced" };
    }
    return {
      outcome: "published",
      captureId: capture.id,
      runId: capture.runId,
      uploaded: publishedItems,
      lease: { leaseToken, assignmentId, assignmentEpoch },
    };
  }

  // Step 2: Atomic finalization transaction — verify holds, insert ordered
  // `scratch_attachments` rows once, mark capture `published`, delete transient
  // `scratch_turn_input_bytes`, and advance `pre_create_stage = 'ready_for_create'`.
  const committed = await db.transaction(async (tx) => {
    const [runRow] = await tx
      .select({
        id: runs.id,
        status: runs.status,
        executionAssignmentId: runs.executionAssignmentId,
      })
      .from(runs)
      .where(eq(runs.id, capture.runId))
      .for("update");

    if (!runRow) return false;

    const [scratchRow] = await tx
      .select({
        runId: scratchRuns.runId,
        preCreateStage: scratchRuns.preCreateStage,
      })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, capture.runId))
      .for("update");

    if (!scratchRow) return false;

    const leaseValid = await assertCaptureLeaseCurrent(
      tx,
      capture.id,
      leaseToken,
      assignmentId,
      assignmentEpoch,
    );

    if (!leaseValid) return false;

    if (publishedItems.length > 0) {
      await assertRuntimeObjectsReferenceable(
        tx,
        publishedItems.map((p) => p.objectId),
      );
    }

    const doneAt = new Date();

    for (const p of publishedItems) {
      const existing = await tx
        .select({ id: scratchAttachments.id })
        .from(scratchAttachments)
        .where(
          capture.messageId
            ? and(
                eq(scratchAttachments.runId, capture.runId),
                eq(scratchAttachments.messageId, capture.messageId),
                eq(scratchAttachments.ordinal, p.ordinal),
              )
            : and(
                eq(scratchAttachments.runId, capture.runId),
                isNull(scratchAttachments.messageId),
                eq(scratchAttachments.ordinal, p.ordinal),
              ),
        )
        .limit(1);

      if (existing.length === 0) {
        await tx.insert(scratchAttachments).values({
          id: randomUUID(),
          runId: capture.runId,
          messageId: capture.messageId,
          ordinal: p.ordinal,
          runtimeObjectId: p.objectId,
          kind: "uploaded_file",
          label: p.label ?? p.fileName,
          value: p.objectId,
          fileName: p.fileName,
          mimeType: p.mimeType,
          byteSize: p.byteSize,
          sha256: p.sha256,
          storagePath: null,
          sourceProvenance: p.sourceProvenance ?? null,
        });
      }

      await tx
        .update(scratchTurnInputItems)
        .set({
          value: p.objectId,
          runtimeObjectId: p.objectId,
          runtimeObjectGeneration: p.generation,
          publicationState: "verified",
          updatedAt: doneAt,
        })
        .where(eq(scratchTurnInputItems.id, p.itemId));
    }

    await tx
      .update(scratchTurnInputCaptures)
      .set({
        state: "published",
        leaseToken: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
        lastErrorCode: null,
        updatedAt: doneAt,
      })
      .where(eq(scratchTurnInputCaptures.id, capture.id));

    // Atomically retire transient staging bytes ONLY after all attachments & capture state commit.
    if (publishedItems.length > 0) {
      await tx.delete(scratchTurnInputBytes).where(
        inArray(
          scratchTurnInputBytes.itemId,
          publishedItems.map((p) => p.itemId),
        ),
      );
    }

    if (
      capture.turnScopeKey === "launch" &&
      scratchRow.preCreateStage === "pending_inputs"
    ) {
      await tx
        .update(scratchRuns)
        .set({
          preCreateStage: "ready_for_create",
          preCreateNextAttemptAt: doneAt,
          updatedAt: doneAt,
        })
        .where(
          and(
            eq(scratchRuns.runId, capture.runId),
            eq(scratchRuns.preCreateStage, "pending_inputs"),
          ),
        );
    }

    return true;
  });

  if (!committed) {
    await abandonScratchTurnInputCapture(db, capture.id, "abandoned", "commit_fenced", {
      client, lease,
    });
    return { outcome: "skipped", reason: "commit_fenced" };
  }

  runEventWakeBus.wakeProjection();
  log.info(
    {
      runId: capture.runId,
      captureId: capture.id,
      uploadedCount: publishedItems.length,
    },
    "scratch turn input capture published and staging bytes retired",
  );

  return {
    outcome: "published",
    captureId: capture.id,
    runId: capture.runId,
    uploaded: publishedItems,
    lease: { leaseToken, assignmentId, assignmentEpoch },
  };
}

/**
 * Abandon a capture (e.g. on cancellation, deadline expiry, or definitive
 * refusal), delete its transient staging bytes, release provisional GC holds,
 * and issue best-effort deletion for any unreferenced provisional objects.
 */
export async function abandonScratchTurnInputCapture(
  db: Db,
  captureId: string,
  state: "abandoned" | "blocked",
  reasonCode: string,
  opts: Readonly<{
    executionHosts?: ExecutionHosts;
    client?: BoundClient;
    lease?: ScratchPublicationLease;
    now?: Date;
  }> = {},
): Promise<void> {
  const now = opts.now ?? new Date();
  const cleanupTargets = await db.transaction(async (tx) => {
    const [cap] = await tx
      .select()
      .from(scratchTurnInputCaptures)
      .where(eq(scratchTurnInputCaptures.id, captureId))
      .for("update");

    if (!cap || (cap.state !== "staged" && cap.state !== "publishing")) return null;
    if (opts.lease) {
      if (cap.state !== "publishing" || cap.leaseToken !== opts.lease.leaseToken ||
          cap.executionAssignmentId !== opts.lease.assignmentId || cap.assignmentEpoch !== opts.lease.assignmentEpoch)
        return null;
    } else if (cap.state === "publishing" && cap.leaseExpiresAt && cap.leaseExpiresAt > now) {
      return null;
    }

    const items = await tx
      .select()
      .from(scratchTurnInputItems)
      .where(eq(scratchTurnInputItems.captureId, captureId));

    const itemIds = items.map((i) => i.id);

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
      .where(eq(scratchTurnInputCaptures.id, captureId));

    // Only delete provisional objects not already linked into retained scratch_attachments
    const linkedAttachments = await tx
      .select({ runtimeObjectId: scratchAttachments.runtimeObjectId })
      .from(scratchAttachments)
      .where(eq(scratchAttachments.runId, cap.runId));
    const linkedSet = new Set(
      linkedAttachments
        .map((a) => a.runtimeObjectId)
        .filter((id): id is string => Boolean(id)),
    );

    return {
      runId: cap.runId,
      assignmentId: cap.executionAssignmentId,
      objects: items
        .filter((i) => i.runtimeObjectId && !linkedSet.has(i.runtimeObjectId))
        .map((i) => ({
          objectId: i.runtimeObjectId!,
          generation: i.runtimeObjectGeneration ?? 1,
        })),
    };
  });

  if (!cleanupTargets || cleanupTargets.objects.length === 0) return;

  try {
    const client =
      opts.client ??
      (await (opts.executionHosts ?? createExecutionHosts({ db })).forRun(
        cleanupTargets.runId,
        {
          ...(cleanupTargets.assignmentId
            ? { assignmentId: cleanupTargets.assignmentId }
            : {}),
        },
      ));

    for (const obj of cleanupTargets.objects) {
      await client.deleteRuntimeObject(obj).catch((err) => {
        log.warn(
          {
            runId: cleanupTargets.runId,
            objectId: obj.objectId,
            code: isMaisterError(err) ? err.code : "CRASH",
          },
          "best-effort cleanup of abandoned provisional scratch object deferred to retention GC",
        );
      });
    }
  } catch (error) {
    log.warn({ captureId, code: isMaisterError(error) ? error.code : "CRASH" },
      "Scratch provisional cleanup deferred to retention GC");
  }
}

/**
 * Bounded fair sweep advancing due `staged` or lease-expired `publishing`
 * launch captures for `pending_inputs` Scratch Runs.
 */
export async function advancePendingScratchInputPublications(
  db: Db,
  opts: Readonly<{
    limit?: number;
    now?: Date;
    executionHosts?: ExecutionHosts;
  }> = {},
): Promise<boolean> {
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? SCRATCH_INPUT_PUBLICATION_BATCH_LIMIT;

  const expired = await db.select({ id: scratchTurnInputCaptures.id }).from(scratchTurnInputCaptures)
    .where(and(
      sql`${scratchTurnInputCaptures.turnScopeKey} <> 'launch'`,
      inArray(scratchTurnInputCaptures.state, ["staged", "publishing"]),
      lte(scratchTurnInputCaptures.deadlineAt, now),
      or(isNull(scratchTurnInputCaptures.leaseExpiresAt), lte(scratchTurnInputCaptures.leaseExpiresAt, now)),
    ))
    .orderBy(asc(scratchTurnInputCaptures.deadlineAt), asc(scratchTurnInputCaptures.id))
    .limit(limit);
  for (const orphan of expired)
    await abandonScratchTurnInputCapture(db, orphan.id, "abandoned", "publication_deadline_exceeded", {
      executionHosts: opts.executionHosts, now,
    });

  const due = await db
    .select({
      captureId: scratchTurnInputCaptures.id,
      runId: scratchTurnInputCaptures.runId,
      attemptCount: scratchTurnInputCaptures.attemptCount,
      deadlineAt: scratchTurnInputCaptures.deadlineAt,
    })
    .from(scratchTurnInputCaptures)
    .innerJoin(runs, eq(runs.id, scratchTurnInputCaptures.runId))
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .where(
      and(
        eq(runs.runKind, "scratch"),
        inArray(runs.status, ["Pending", "Running"]),
        eq(scratchTurnInputCaptures.turnScopeKey, "launch"),
        eq(scratchRuns.preCreateStage, "pending_inputs"),
        inArray(scratchTurnInputCaptures.state, ["staged", "publishing"]),
        or(
          isNull(scratchTurnInputCaptures.leaseExpiresAt),
          lte(scratchTurnInputCaptures.leaseExpiresAt, now),
        ),
        or(
          isNull(scratchTurnInputCaptures.nextAttemptAt),
          lte(scratchTurnInputCaptures.nextAttemptAt, now),
        ),
      ),
    )
    .orderBy(
      sql`coalesce(${scratchTurnInputCaptures.nextAttemptAt}, ${scratchTurnInputCaptures.createdAt}) ASC`,
      asc(scratchTurnInputCaptures.id),
    )
    .limit(limit);

  let progressed = expired.length > 0;

  for (const row of due) {
    if (row.deadlineAt.getTime() <= now.getTime()) {
      await abandonScratchTurnInputCapture(
        db,
        row.captureId,
        "blocked",
        "pre_create_deadline_exceeded",
        { executionHosts: opts.executionHosts, now },
      );
      progressed = true;
      continue;
    }

    const claimed = await claimCaptureLease(db, row.captureId, now);
    if (!claimed) continue;
    try {
      const result = await publishClaimedScratchCapture(
        db,
        claimed,
        { executionHosts: opts.executionHosts, now },
      );

      if (result.outcome === "published") {
        progressed = true;
      }
    } catch (err) {
      if (isFencedError(err)) continue;
      const definitive =
        isMaisterError(err) &&
        (err.code === "CONFLICT" ||
          err.code === "CONFIG" ||
          err.code === "UNAUTHORIZED");
      const nextAttempts = claimed.capture.attemptCount;

      if (
        definitive ||
        nextAttempts >= SCRATCH_INPUT_PUBLICATION_MAX_ATTEMPTS
      ) {
        const reason =
          isMaisterError(err) && typeof err.details?.reason === "string"
            ? err.details.reason
            : "transfer_interrupted";

        await abandonScratchTurnInputCapture(
          db,
          row.captureId,
          "blocked",
          reason,
          { executionHosts: opts.executionHosts, lease: claimed, now },
        );
        progressed = true;
        continue;
      }

      const backoffMs = computePublicationBackoffMs(nextAttempts);

      await db
        .update(scratchTurnInputCaptures)
        .set({
          state: "staged",
          leaseToken: null,
          leaseExpiresAt: null,
          nextAttemptAt: new Date(now.getTime() + backoffMs),
          lastErrorCode: isMaisterError(err)
            ? err.code
            : "EXECUTOR_UNAVAILABLE",
          updatedAt: now,
        })
        .where(publicationOwner(row.captureId, claimed));
      progressed = true;
      log.warn(
        {
          runId: row.runId,
          captureId: row.captureId,
          attempts: nextAttempts,
          backoffMs,
          code: isMaisterError(err) ? err.code : "EXECUTOR_UNAVAILABLE",
        },
        "scratch turn input publication deferred with backoff",
      );
    }
  }

  return progressed;
}
