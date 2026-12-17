import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { BoundClient, ExecutionHosts } from "@/lib/execution-host";
import type { PublicationClaim } from "./publication-owner";

import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray, isNull, lte, ne, or, sql } from "drizzle-orm";
import pino from "pino";

import {
  assertScratchManifestItems,
  verifyScratchLaunchManifest,
} from "./launch-manifest";
import {
  assertScratchPublicationOwner,
  authorizePublicationOwner,
  lockPublicationOwner,
  publicationFenced,
  withPublicationOwner,
} from "./publication-owner";
import {
  cleanupAbandonedProvisionalObjects,
  retireScratchCapturesInTx,
} from "./pending-settlement";
import { lockScratchRunRows } from "./turn-completion";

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

export { assertScratchPublicationOwner } from "./publication-owner";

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
  leaseToken?: string;
  foregroundLeaseToken?: string;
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
      leaseToken: string;
      uploaded: PublishedTurnInputItem[];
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

/**
 * Acquire an exclusive time-bounded lease on a `staged` or expired `publishing`
 * capture. Returns null when the capture is already published, terminal, or
 * currently owned by another active lease.
 */
async function claimCaptureLease(
  db: Db,
  captureId: string,
  now: Date,
  leaseToken: string,
  foregroundLeaseToken?: string,
): Promise<PublicationClaim | null> {
  const leaseExpiresAt = new Date(
    now.getTime() + SCRATCH_INPUT_PUBLICATION_LEASE_MS,
  );

  return db.transaction(async (tx) => {
    const [source] = await tx
      .select({ runId: scratchTurnInputCaptures.runId })
      .from(scratchTurnInputCaptures)
      .where(eq(scratchTurnInputCaptures.id, captureId));

    if (!source) return null;
    await lockScratchRunRows(tx, source.runId);
    const [cap] = await tx
      .select()
      .from(scratchTurnInputCaptures)
      .where(
        and(
          eq(scratchTurnInputCaptures.id, captureId),
          sql`${scratchTurnInputCaptures.deadlineAt} > clock_timestamp()`,
        ),
      )
      .for("update");

    if (!cap) return null;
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
      .where(
        and(
          eq(runs.id, cap.runId),
          foregroundLeaseToken
            ? and(
                eq(scratchRuns.preCreateLeaseToken, foregroundLeaseToken),
                sql`${scratchRuns.preCreateLeaseExpiresAt} > clock_timestamp()`,
              )
            : undefined,
        ),
      )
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
      owner.executionAssignmentId !== cap.executionAssignmentId ||
      owner.assignmentEpoch !== cap.assignmentEpoch ||
      (cap.turnScopeKey === "launch" &&
        owner.preCreateStage !== "pending_inputs") ||
      owner.assignmentState !== "active" ||
      owner.stoppedAt !== null ||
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
      assignmentId: owner.executionAssignmentId,
      assignmentEpoch: owner.assignmentEpoch,
    };
  });
}

async function renewPublication(
  tx: Db,
  claim: PublicationClaim,
): Promise<void> {
  const now = new Date();
  const [renewed] = await tx
    .update(scratchTurnInputCaptures)
    .set({
      leaseExpiresAt: new Date(
        now.getTime() + SCRATCH_INPUT_PUBLICATION_LEASE_MS,
      ),
      updatedAt: now,
    })
    .where(
      and(
        eq(scratchTurnInputCaptures.id, claim.capture.id),
        eq(scratchTurnInputCaptures.state, "publishing"),
        eq(scratchTurnInputCaptures.leaseToken, claim.leaseToken),
        sql`${scratchTurnInputCaptures.leaseExpiresAt} > clock_timestamp()`,
      ),
    )
    .returning({ id: scratchTurnInputCaptures.id });

  if (!renewed) throw publicationFenced();
}

async function recordObjectBinding(
  tx: Db,
  claim: PublicationClaim,
  itemId: string,
  objectId: string,
  generation: number,
  publicationState: "reserved" | "uploaded",
): Promise<void> {
  const [updated] = await tx
    .update(scratchTurnInputItems)
    .set({
      value: objectId,
      runtimeObjectId: objectId,
      runtimeObjectGeneration: generation,
      publicationState,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(scratchTurnInputItems.id, itemId),
        eq(scratchTurnInputItems.captureId, claim.capture.id),
      ),
    )
    .returning({ id: scratchTurnInputItems.id });

  if (!updated) throw publicationFenced();
  await renewPublication(tx, claim);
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
  const claimed = await claimCaptureLease(
    db,
    captureId,
    now,
    opts.leaseToken ?? randomUUID(),
    opts.foregroundLeaseToken,
  );

  if (!claimed) {
    return { outcome: "skipped", reason: "not_claimable" };
  }

  try {
    return await publishClaimedCapture(db, claimed, opts, now);
  } finally {
    // A stopped publisher cannot link any further inputs. Yield only its own
    // lease. Stop still waits for the physical reserve and upload receipts.
    await db
      .update(scratchTurnInputCaptures)
      .set({ leaseExpiresAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(scratchTurnInputCaptures.id, captureId),
          eq(scratchTurnInputCaptures.state, "publishing"),
          eq(scratchTurnInputCaptures.leaseToken, claimed.leaseToken),
          sql`EXISTS (SELECT 1 FROM ${executionAssignments} a
          WHERE a.id = ${claimed.assignmentId} AND a.addressed_stop_requested_at IS NOT NULL)`,
        ),
      );
  }
}

async function publishClaimedCapture(
  db: Db,
  claimed: PublicationClaim,
  opts: ScratchInputPublicationHooks,
  now: Date,
): Promise<PublishScratchCaptureResult> {
  const { capture, leaseToken, assignmentId, assignmentEpoch } = claimed;
  const captureId = capture.id;
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  const client =
    opts.client ?? (await hosts.forRun(capture.runId, { assignmentId }));

  const items = await db
    .select()
    .from(scratchTurnInputItems)
    .where(eq(scratchTurnInputItems.captureId, capture.id))
    .orderBy(asc(scratchTurnInputItems.ordinal));

  if (
    client.assignment.id !== assignmentId ||
    client.assignment.epoch !== assignmentEpoch
  ) {
    throw publicationFenced();
  }
  assertScratchManifestItems(items, capture.manifestDigest);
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

    if (
      existingObj &&
      (existingObj.state === "available" ||
        (existingObj.state === "pending" && existingObj.sealedAt))
    ) {
      if (
        existingObj.sha256 !== sha256 ||
        existingObj.sizeBytes !== BigInt(byteSize) ||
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

      const reserved = await client.reserveRuntimeObject(
        {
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
        },
        {
          allowScratchUploadPrefix: true,
          assertCommit: async (tx) => {
            await lockScratchRunRows(tx, capture.runId);
            await assertScratchPublicationOwner(tx, captureId, leaseToken);
          },
          // Keep the provisional hold even if the reserve response never returns.
          onIntent: (tx) =>
            recordObjectBinding(tx, claimed, item.id, objectId, 1, "reserved"),
        },
      );

      generation = reserved.generation;

      if (reserved.state === "available") {
        if (reserved.sha256 !== sha256 || reserved.sizeBytes !== byteSize) {
          throw new MaisterError(
            "CONFLICT",
            "Runtime object is already sealed with mismatched content",
            { details: { reason: "unsafe_to_retry" } },
          );
        }
      } else {
        const uploadedMeta = await client.uploadRuntimeObject({
          objectId,
          generation,
          sha256,
          sizeBytes: byteSize,
          readWindow: (offset, length) =>
            withPublicationOwner(db, claimed, async (tx) => {
              await renewPublication(tx, claimed);

              return readStagedTurnInputWindow(tx, item.id, offset, length);
            }),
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
    }
    if (
      !alreadyAvailable ||
      item.runtimeObjectId !== objectId ||
      item.publicationState !== "uploaded"
    ) {
      await withPublicationOwner(db, claimed, (tx) =>
        recordObjectBinding(
          tx,
          claimed,
          item.id,
          objectId,
          generation,
          "uploaded",
        ),
      );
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
    return {
      outcome: "published",
      leaseToken,
      captureId: capture.id,
      runId: capture.runId,
      uploaded: publishedItems,
    };
  }

  // Step 2: Atomic finalization transaction — verify holds, insert ordered
  // `scratch_attachments` rows once, mark capture `published`, delete transient
  // `scratch_turn_input_bytes`, and advance `pre_create_stage = 'ready_for_create'`.
  const committed = await db.transaction(async (tx) => {
    await lockScratchRunRows(tx, capture.runId);
    const owner = await lockPublicationOwner(tx, capture.id, leaseToken);

    if (!owner) return false;
    await authorizePublicationOwner(tx, owner);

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

    const [published] = await tx
      .update(scratchTurnInputCaptures)
      .set({
        state: "published",
        leaseToken: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
        lastErrorCode: null,
        updatedAt: doneAt,
      })
      .where(
        and(
          eq(scratchTurnInputCaptures.id, capture.id),
          eq(scratchTurnInputCaptures.state, "publishing"),
          eq(scratchTurnInputCaptures.leaseToken, leaseToken),
          sql`${scratchTurnInputCaptures.leaseExpiresAt} > clock_timestamp()`,
        ),
      )
      .returning({ id: scratchTurnInputCaptures.id });

    if (!published) throw publicationFenced();

    // Atomically retire transient staging bytes ONLY after all attachments & capture state commit.
    if (publishedItems.length > 0) {
      await tx.delete(scratchTurnInputBytes).where(
        inArray(
          scratchTurnInputBytes.itemId,
          publishedItems.map((p) => p.itemId),
        ),
      );
    }

    if (capture.turnScopeKey === "launch") {
      await verifyScratchLaunchManifest(
        tx,
        capture.runId,
        capture.messageId,
        capture.manifestDigest,
      );
      const [advanced] = await tx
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
        )
        .returning({ runId: scratchRuns.runId });

      if (!advanced) throw publicationFenced();
    }

    return true;
  });

  if (!committed) {
    // Only the current owner may retire these deterministic objects.
    log.debug(
      { runId: capture.runId, captureId },
      "[FIX:SID-09] stale publication yielded",
    );

    return { outcome: "skipped", reason: "commit_fenced" };
  }

  runEventWakeBus.wakeProjection();
  log.info(
    {
      runId: capture.runId,
      captureId: capture.id,
      uploadedCount: publishedItems.length,
    },
    "[FIX:SID-09] scratch inputs published and staging retired",
  );

  return {
    outcome: "published",
    leaseToken,
    captureId: capture.id,
    runId: capture.runId,
    uploaded: publishedItems,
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
    now?: Date;
    expectedLeaseToken?: string;
    expiredBefore?: Date;
  }> = {},
): Promise<void> {
  const now = opts.now ?? new Date();
  const batches = await db.transaction(async (tx) => {
    const [source] = await tx
      .select({ runId: scratchTurnInputCaptures.runId })
      .from(scratchTurnInputCaptures)
      .where(eq(scratchTurnInputCaptures.id, captureId));

    if (!source) return [];
    await lockScratchRunRows(tx, source.runId);
    if (
      opts.expectedLeaseToken &&
      !(await lockPublicationOwner(tx, captureId, opts.expectedLeaseToken))
    )
      return [];
    const [cap] = await tx
      .select()
      .from(scratchTurnInputCaptures)
      .where(
        and(
          eq(scratchTurnInputCaptures.id, captureId),
          inArray(scratchTurnInputCaptures.state, ["staged", "publishing"]),
          opts.expiredBefore ? expiredCapture(opts.expiredBefore) : undefined,
          opts.expectedLeaseToken
            ? undefined
            : or(
                isNull(scratchTurnInputCaptures.leaseExpiresAt),
                lte(scratchTurnInputCaptures.leaseExpiresAt, now),
              ),
        ),
      )
      .for("update");

    if (!cap) return [];

    return retireScratchCapturesInTx(
      tx,
      cap.runId,
      [cap],
      state,
      reasonCode,
      now,
    );
  });

  await cleanupAbandonedProvisionalObjects(db, batches, opts);
}

function expiredCapture(now: Date) {
  return and(
    lte(scratchTurnInputCaptures.deadlineAt, now),
    or(
      isNull(scratchTurnInputCaptures.leaseExpiresAt),
      lte(scratchTurnInputCaptures.leaseExpiresAt, now),
    ),
  );
}

/** Foreground sends and rebinds can be interrupted while the launch queue is empty. */
export async function expireOrphanedScratchCaptures(db: Db): Promise<void> {
  const now = new Date();
  const expired = await db
    .select({ id: scratchTurnInputCaptures.id })
    .from(scratchTurnInputCaptures)
    .innerJoin(runs, eq(runs.id, scratchTurnInputCaptures.runId))
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .where(
      and(
        inArray(scratchTurnInputCaptures.state, ["staged", "publishing"]),
        expiredCapture(now),
        or(
          ne(scratchTurnInputCaptures.turnScopeKey, "launch"),
          eq(scratchRuns.preCreateStage, "blocked"),
          sql`${runs.endedAt} is not null`,
        ),
      ),
    )
    .orderBy(
      asc(scratchTurnInputCaptures.deadlineAt),
      asc(scratchTurnInputCaptures.id),
    )
    .limit(SCRATCH_INPUT_PUBLICATION_BATCH_LIMIT);

  for (const { id } of expired) {
    await abandonScratchTurnInputCapture(
      db,
      id,
      "abandoned",
      "input_publication_expired",
      { expiredBefore: now, now },
    );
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
        or(
          isNull(scratchRuns.preCreateLeaseExpiresAt),
          lte(scratchRuns.preCreateLeaseExpiresAt, now),
        ),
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

  let progressed = false;

  for (const row of due) {
    if (row.deadlineAt.getTime() <= now.getTime()) {
      await abandonScratchTurnInputCapture(
        db,
        row.captureId,
        "blocked",
        "pre_create_deadline_exceeded",
        { executionHosts: opts.executionHosts, now, expiredBefore: now },
      );
      progressed = true;
      continue;
    }

    const leaseToken = randomUUID();

    try {
      const result = await publishScratchTurnInputCaptureById(
        db,
        row.captureId,
        { executionHosts: opts.executionHosts, now: opts.now, leaseToken },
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
      const nextAttempts = row.attemptCount + 1;

      if (
        definitive ||
        nextAttempts >= SCRATCH_INPUT_PUBLICATION_MAX_ATTEMPTS
      ) {
        const reason =
          isMaisterError(err) && typeof err.details?.reason === "string"
            ? err.details.reason
            : "transfer_interrupted";

        log.warn(
          {
            runId: row.runId,
            captureId: row.captureId,
            code: isMaisterError(err) ? err.code : "CRASH",
            reason,
            field: isMaisterError(err) ? err.details?.field : undefined,
          },
          "scratch input publication refused",
        );
        await abandonScratchTurnInputCapture(
          db,
          row.captureId,
          "blocked",
          reason,
          {
            executionHosts: opts.executionHosts,
            now,
            expectedLeaseToken: leaseToken,
          },
        );
        progressed = true;
        continue;
      }

      const backoffMs = computePublicationBackoffMs(nextAttempts);

      const rescheduled = await db.transaction(async (tx) => {
        await lockScratchRunRows(tx, row.runId);
        if (!(await lockPublicationOwner(tx, row.captureId, leaseToken)))
          return false;
        const [retry] = await tx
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
          .where(
            and(
              eq(scratchTurnInputCaptures.id, row.captureId),
              eq(scratchTurnInputCaptures.state, "publishing"),
              eq(scratchTurnInputCaptures.leaseToken, leaseToken),
              sql`${scratchTurnInputCaptures.leaseExpiresAt} > clock_timestamp()`,
            ),
          )
          .returning({ id: scratchTurnInputCaptures.id });

        return Boolean(retry);
      });

      if (!rescheduled) continue;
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
