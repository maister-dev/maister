import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { BoundClient, ExecutionHosts } from "@/lib/execution-host";
import type { PublicationClaim } from "./publication-owner";

import { randomUUID } from "node:crypto";

import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import pino from "pino";

import { SCRATCH_PRE_CREATE_LEASE_MS } from "./launch-commit";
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
  workspaces,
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
const DEFINITIVE_PUBLICATION_PRECONDITION_REASONS = new Set<string>([
  "run_unavailable",
  "knowledge_reference_unavailable",
  "workspace_preparation_changed",
  "runtime_object_missing",
]);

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
  /**
   * Whether `publishScratchTurnInputCaptureById` unconditionally expires its
   * own lease in `finally` when an error is thrown (default `true` for
   * foreground callers). Background retry loops pass `false` so their `catch`
   * reschedule transaction can still prove lease ownership, while Stop/inactive
   * preemption still yields the lease immediately and the caller's `finally`
   * expires any unsettled lease.
   */
  expireLeaseOnThrow?: boolean;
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

function computePublicationBackoffMs(
  attempts: number,
  jitterRatio: number = Math.random(),
): number {
  const safe = Math.max(1, Math.floor(attempts));
  const raw = Math.min(
    MAX_BACKOFF_MS,
    BASE_BACKOFF_MS * Math.pow(2, Math.min(safe - 1, 5)),
  );
  const clampedJitter = Math.min(1, Math.max(0, jitterRatio));
  const factor = 0.8 + 0.4 * clampedJitter;

  return Math.max(500, Math.min(MAX_BACKOFF_MS, Math.round(raw * factor)));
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
  now: Date | undefined,
  leaseToken: string,
  foregroundLeaseToken?: string,
): Promise<PublicationClaim | null> {
  const nowExpr = now ? sql`${now}` : sql`clock_timestamp()`;
  const leaseExpiresAt = sql`(${nowExpr})::timestamptz + ${SCRATCH_INPUT_PUBLICATION_LEASE_MS} * interval '1 millisecond'`;

  return db.transaction(async (tx) => {
    const [source] = await tx
      .select({ runId: scratchTurnInputCaptures.runId })
      .from(scratchTurnInputCaptures)
      .where(eq(scratchTurnInputCaptures.id, captureId));

    if (!source) return null;
    await lockScratchRunRows(tx, source.runId);
    const [capRow] = await tx
      .select({
        capture: scratchTurnInputCaptures,
        leaseActive: sql<boolean>`${scratchTurnInputCaptures.leaseExpiresAt} IS NOT NULL AND ${scratchTurnInputCaptures.leaseExpiresAt} > ${nowExpr}`,
      })
      .from(scratchTurnInputCaptures)
      .where(
        and(
          eq(scratchTurnInputCaptures.id, captureId),
          sql`${scratchTurnInputCaptures.deadlineAt} > ${nowExpr}`,
        ),
      )
      .for("update");

    if (!capRow) return null;
    const cap = capRow.capture;

    if (cap.state !== "staged" && cap.state !== "publishing") return null;
    if (cap.state === "publishing" && capRow.leaseActive) {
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
            : cap.turnScopeKey === "launch"
              ? or(
                  isNull(scratchRuns.preCreateLeaseExpiresAt),
                  sql`${scratchRuns.preCreateLeaseExpiresAt} <= ${nowExpr}`,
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

    if (foregroundLeaseToken && cap.turnScopeKey === "launch") {
      const [renewedPreCreate] = await tx
        .update(scratchRuns)
        .set({
          preCreateLeaseExpiresAt: sql`clock_timestamp() + ${SCRATCH_PRE_CREATE_LEASE_MS} * interval '1 millisecond'`,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(scratchRuns.runId, cap.runId),
            eq(scratchRuns.preCreateStage, "pending_inputs"),
            eq(scratchRuns.preCreateLeaseToken, foregroundLeaseToken),
            sql`${scratchRuns.preCreateLeaseExpiresAt} > clock_timestamp()`,
          ),
        )
        .returning({ runId: scratchRuns.runId });

      if (!renewedPreCreate) return null;
    }

    const [claimed] = await tx
      .update(scratchTurnInputCaptures)
      .set({
        state: "publishing",
        leaseToken,
        leaseExpiresAt,
        executionAssignmentId: owner.executionAssignmentId,
        assignmentEpoch: owner.assignmentEpoch,
        attemptCount: sql`${scratchTurnInputCaptures.attemptCount} + 1`,
        updatedAt: sql`clock_timestamp()`,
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
  foregroundLeaseToken?: string,
): Promise<void> {
  const [renewed] = await tx
    .update(scratchTurnInputCaptures)
    .set({
      leaseExpiresAt: sql`clock_timestamp() + ${SCRATCH_INPUT_PUBLICATION_LEASE_MS} * interval '1 millisecond'`,
      updatedAt: sql`clock_timestamp()`,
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

  if (foregroundLeaseToken && claim.capture.turnScopeKey === "launch") {
    const [renewedPreCreate] = await tx
      .update(scratchRuns)
      .set({
        preCreateLeaseExpiresAt: sql`clock_timestamp() + ${SCRATCH_PRE_CREATE_LEASE_MS} * interval '1 millisecond'`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(scratchRuns.runId, claim.capture.runId),
          eq(scratchRuns.preCreateStage, "pending_inputs"),
          eq(scratchRuns.preCreateLeaseToken, foregroundLeaseToken),
          sql`${scratchRuns.preCreateLeaseExpiresAt} > clock_timestamp()`,
        ),
      )
      .returning({ runId: scratchRuns.runId });

    if (!renewedPreCreate) throw publicationFenced();
  }
}

async function recordObjectBinding(
  tx: Db,
  claim: PublicationClaim,
  itemId: string,
  objectId: string,
  generation: number,
  publicationState: "reserved" | "uploaded",
  foregroundLeaseToken?: string,
): Promise<void> {
  const [updated] = await tx
    .update(scratchTurnInputItems)
    .set({
      value: objectId,
      runtimeObjectId: objectId,
      runtimeObjectGeneration: generation,
      publicationState,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(scratchTurnInputItems.id, itemId),
        eq(scratchTurnInputItems.captureId, claim.capture.id),
      ),
    )
    .returning({ id: scratchTurnInputItems.id });

  if (!updated) throw publicationFenced();
  await renewPublication(tx, claim, foregroundLeaseToken);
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
  const claimed = await claimCaptureLease(
    db,
    captureId,
    opts.now,
    opts.leaseToken ?? randomUUID(),
    opts.foregroundLeaseToken,
  );

  if (!claimed) {
    return { outcome: "skipped", reason: "not_claimable" };
  }

  let threw = false;

  try {
    return await publishClaimedCapture(db, claimed, opts);
  } catch (err) {
    threw = true;
    throw err;
  } finally {
    // A stopped, inactive, blocked, or failed foreground publisher cannot link
    // any further inputs. Yield only its own lease immediately so Stop/settlement
    // never deadlocks waiting out the 2-minute lease TTL. Background retry loops
    // set `expireLeaseOnThrow: false` so transient errors keep the lease alive
    // long enough for their `catch` reschedule transaction (while Stop/inactive
    // preemption below still expires the lease immediately). Stop still waits for
    // any physical reserve/upload receipts.
    const forceExpireOnExit = threw && (opts.expireLeaseOnThrow ?? true);
    const launchBlockedOrFenced =
      claimed.capture.turnScopeKey === "launch"
        ? sql`OR EXISTS (SELECT 1 FROM ${scratchRuns} sr
            WHERE sr.run_id = ${claimed.capture.runId}
              AND (
                sr.pre_create_stage = 'blocked'
                ${
                  opts.foregroundLeaseToken
                    ? sql`OR sr.pre_create_lease_token IS DISTINCT FROM ${opts.foregroundLeaseToken}`
                    : sql``
                }
              ))`
        : sql``;

    await db
      .update(scratchTurnInputCaptures)
      .set({ leaseExpiresAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(scratchTurnInputCaptures.id, captureId),
          eq(scratchTurnInputCaptures.state, "publishing"),
          eq(scratchTurnInputCaptures.leaseToken, claimed.leaseToken),
          forceExpireOnExit
            ? undefined
            : sql`(
                EXISTS (SELECT 1 FROM ${executionAssignments} a
                  WHERE a.id = ${claimed.assignmentId}
                    AND (a.addressed_stop_requested_at IS NOT NULL OR a.state <> 'active'))
                ${launchBlockedOrFenced}
              )`,
        ),
      );
  }
}

async function publishClaimedCapture(
  db: Db,
  claimed: PublicationClaim,
  opts: ScratchInputPublicationHooks,
): Promise<PublishScratchCaptureResult> {
  const { capture, leaseToken, assignmentId, assignmentEpoch } = claimed;
  const captureId = capture.id;
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  const client =
    opts.client ?? (await hosts.forAssignment({ id: assignmentId }));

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

      const assertOwner = async (tx: Db) => {
        await lockScratchRunRows(tx, capture.runId);
        await assertScratchPublicationOwner(tx, captureId, leaseToken);
      };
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
          assertCommit: assertOwner,
          allowScratchUploadPrefix: true,
          // Keep the provisional hold even if the reserve response never returns.
          onIntent: (tx) =>
            recordObjectBinding(
              tx,
              claimed,
              item.id,
              objectId,
              1,
              "reserved",
              opts.foregroundLeaseToken,
            ),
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
        const uploadedMeta = await client.uploadRuntimeObject(
          {
            objectId,
            generation,
            sha256,
            sizeBytes: byteSize,
            readWindow: (offset, length) =>
              withPublicationOwner(db, claimed, async (tx) => {
                await renewPublication(tx, claimed, opts.foregroundLeaseToken);

                return readStagedTurnInputWindow(tx, item.id, offset, length);
              }),
          },
          { assertCommit: assertOwner },
        );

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
          opts.foregroundLeaseToken,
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

    const doneAt = sql`clock_timestamp()`;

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
      const [workspaceRow] = await tx
        .select({
          id: workspaces.id,
          workspaceGeneration: workspaces.workspaceGeneration,
        })
        .from(workspaces)
        .where(
          and(
            eq(workspaces.runId, capture.runId),
            isNull(workspaces.removedAt),
          ),
        )
        .limit(1);

      await verifyScratchLaunchManifest(
        tx,
        capture.runId,
        capture.messageId,
        capture.manifestDigest,
        {
          assignment: {
            id: assignmentId,
            epoch: assignmentEpoch,
            executionHostId: owner.executionHostId,
          },
          workspace: workspaceRow
            ? {
                id: workspaceRow.id,
                workspaceGeneration: workspaceRow.workspaceGeneration,
              }
            : null,
          actorUserId: owner.createdByUserId ?? owner.capture.actorUserId,
        },
      );
      const step2NowExpr = opts.now ? sql`${opts.now}` : sql`clock_timestamp()`;
      const [advanced] = await tx
        .update(scratchRuns)
        .set({
          preCreateStage: "ready_for_create",
          preCreateNextAttemptAt: doneAt,
          ...(opts.foregroundLeaseToken
            ? {
                preCreateLeaseExpiresAt: sql`clock_timestamp() + ${SCRATCH_PRE_CREATE_LEASE_MS} * interval '1 millisecond'`,
              }
            : {
                preCreateLeaseToken: null,
                preCreateLeaseExpiresAt: null,
              }),
          updatedAt: doneAt,
        })
        .where(
          and(
            eq(scratchRuns.runId, capture.runId),
            eq(scratchRuns.preCreateStage, "pending_inputs"),
            opts.foregroundLeaseToken
              ? and(
                  eq(
                    scratchRuns.preCreateLeaseToken,
                    opts.foregroundLeaseToken,
                  ),
                  sql`${scratchRuns.preCreateLeaseExpiresAt} > clock_timestamp()`,
                )
              : or(
                  isNull(scratchRuns.preCreateLeaseExpiresAt),
                  sql`${scratchRuns.preCreateLeaseExpiresAt} <= ${step2NowExpr}`,
                ),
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
      "stale scratch publication yielded",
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
    "scratch inputs published and staging retired",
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
    onlyIfExpired?: boolean;
    preserveAvailable?: boolean;
  }> = {},
): Promise<boolean> {
  const now = opts.now ?? new Date();
  const leaseCheckNowExpr = opts.expiredBefore
    ? sql`${opts.expiredBefore}`
    : sql`clock_timestamp()`;
  const expiredExpr = opts.expiredBefore
    ? expiredCapture(sql`${opts.expiredBefore}`)
    : opts.onlyIfExpired
      ? expiredCapture(sql`clock_timestamp()`)
      : undefined;
  let updated = false;
  const batches = await db.transaction(async (tx) => {
    const [source] = await tx
      .select({ runId: scratchTurnInputCaptures.runId })
      .from(scratchTurnInputCaptures)
      .where(eq(scratchTurnInputCaptures.id, captureId));

    if (!source) return [];
    await lockScratchRunRows(tx, source.runId);
    // When `expectedLeaseToken` is supplied, matching `(id, state='publishing',
    // leaseToken=expectedLeaseToken)` under the Run lock already proves no
    // successor has claimed the capture — even if the Run has since been
    // stopped, parked, fenced, or marked terminal. Only preservation to
    // `staged` requires an active unstopped publication owner.
    const [cap] = await tx
      .select()
      .from(scratchTurnInputCaptures)
      .where(
        and(
          eq(scratchTurnInputCaptures.id, captureId),
          opts.expectedLeaseToken
            ? and(
                eq(scratchTurnInputCaptures.state, "publishing"),
                eq(
                  scratchTurnInputCaptures.leaseToken,
                  opts.expectedLeaseToken,
                ),
              )
            : inArray(scratchTurnInputCaptures.state, ["staged", "publishing"]),
          expiredExpr,
          opts.expectedLeaseToken
            ? undefined
            : or(
                isNull(scratchTurnInputCaptures.leaseExpiresAt),
                sql`${scratchTurnInputCaptures.leaseExpiresAt} <= ${leaseCheckNowExpr}`,
              ),
        ),
      )
      .for("update");

    if (!cap) return [];

    if (
      opts.preserveAvailable === true &&
      cap.executionAssignmentId !== null &&
      cap.assignmentEpoch !== null &&
      (!opts.expectedLeaseToken ||
        (await lockPublicationOwner(tx, captureId, opts.expectedLeaseToken)) !==
          undefined)
    ) {
      const items = await tx
        .select({
          kind: scratchTurnInputItems.kind,
          runtimeObjectId: scratchTurnInputItems.runtimeObjectId,
        })
        .from(scratchTurnInputItems)
        .where(eq(scratchTurnInputItems.captureId, cap.id));
      const uploadItems = items.filter((item) => item.kind === "uploaded_file");
      const objectIds = uploadItems
        .map((item) => item.runtimeObjectId)
        .filter((id): id is string => id !== null);

      if (uploadItems.length > 0 && objectIds.length === uploadItems.length) {
        const objects = await tx
          .select({
            id: executionRuntimeObjects.id,
            state: executionRuntimeObjects.state,
            sealedAt: executionRuntimeObjects.sealedAt,
          })
          .from(executionRuntimeObjects)
          .where(
            and(
              eq(executionRuntimeObjects.runId, cap.runId),
              eq(
                executionRuntimeObjects.executionAssignmentId,
                cap.executionAssignmentId,
              ),
              eq(executionRuntimeObjects.assignmentEpoch, cap.assignmentEpoch),
              inArray(executionRuntimeObjects.id, objectIds),
            ),
          );
        const byId = new Map(objects.map((obj) => [obj.id, obj]));
        const allPreservable = objectIds.every((id) => {
          const obj = byId.get(id);

          return (
            obj !== undefined &&
            (obj.state === "available" ||
              (obj.state === "pending" && obj.sealedAt !== null))
          );
        });

        if (allPreservable) {
          await tx
            .update(scratchTurnInputCaptures)
            .set({
              state: "staged",
              leaseToken: null,
              leaseExpiresAt: null,
              nextAttemptAt: null,
              lastErrorCode: reasonCode,
              updatedAt: opts.now ?? sql`clock_timestamp()`,
            })
            .where(eq(scratchTurnInputCaptures.id, cap.id));
          updated = true;

          return [];
        }
      }
    }

    updated = true;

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

  return updated;
}

function expiredCapture(nowExpr: SQL = sql`clock_timestamp()`) {
  return and(
    sql`${scratchTurnInputCaptures.deadlineAt} <= ${nowExpr}`,
    or(
      isNull(scratchTurnInputCaptures.leaseExpiresAt),
      sql`${scratchTurnInputCaptures.leaseExpiresAt} <= ${nowExpr}`,
    ),
  );
}

/** Foreground sends and rebinds can be interrupted while the launch queue is empty. */
export async function expireOrphanedScratchCaptures(db: Db): Promise<number> {
  const expired = await db
    .select({ id: scratchTurnInputCaptures.id })
    .from(scratchTurnInputCaptures)
    .innerJoin(runs, eq(runs.id, scratchTurnInputCaptures.runId))
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .where(
      and(
        inArray(scratchTurnInputCaptures.state, ["staged", "publishing"]),
        expiredCapture(sql`clock_timestamp()`),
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

  let retired = 0;

  for (const { id } of expired) {
    try {
      const abandoned = await abandonScratchTurnInputCapture(
        db,
        id,
        "abandoned",
        "input_publication_expired",
        { onlyIfExpired: true },
      );

      if (abandoned) retired += 1;
    } catch (err) {
      log.warn(
        {
          captureId: id,
          code: isMaisterError(err) ? err.code : "CRASH",
        },
        "failed to expire orphaned scratch capture",
      );
    }
  }

  return retired;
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
  const nowExpr = opts.now ? sql`${opts.now}` : sql`clock_timestamp()`;
  const limit = opts.limit ?? SCRATCH_INPUT_PUBLICATION_BATCH_LIMIT;
  const maxScanned = Math.max(limit * 8, 64);
  const seenIds: string[] = [];
  let processed = 0;
  let progressed = false;

  while (processed < limit && seenIds.length < maxScanned) {
    const due = await db
      .select({
        captureId: scratchTurnInputCaptures.id,
        runId: scratchTurnInputCaptures.runId,
        attemptCount: scratchTurnInputCaptures.attemptCount,
        isExpired: sql<boolean>`${scratchTurnInputCaptures.deadlineAt} <= ${nowExpr}`,
      })
      .from(scratchTurnInputCaptures)
      .innerJoin(runs, eq(runs.id, scratchTurnInputCaptures.runId))
      .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
      .innerJoin(
        executionAssignments,
        and(
          eq(executionAssignments.id, runs.executionAssignmentId),
          eq(
            executionAssignments.id,
            scratchTurnInputCaptures.executionAssignmentId,
          ),
          eq(
            executionAssignments.epoch,
            scratchTurnInputCaptures.assignmentEpoch,
          ),
        ),
      )
      .where(
        and(
          eq(runs.runKind, "scratch"),
          inArray(runs.status, ["Pending", "Running"]),
          eq(executionAssignments.state, "active"),
          isNull(executionAssignments.addressedStopRequestedAt),
          eq(scratchTurnInputCaptures.turnScopeKey, "launch"),
          eq(scratchRuns.preCreateStage, "pending_inputs"),
          or(
            isNull(scratchRuns.preCreateLeaseExpiresAt),
            sql`${scratchRuns.preCreateLeaseExpiresAt} <= ${nowExpr}`,
          ),
          inArray(scratchTurnInputCaptures.state, ["staged", "publishing"]),
          or(
            isNull(scratchTurnInputCaptures.leaseExpiresAt),
            sql`${scratchTurnInputCaptures.leaseExpiresAt} <= ${nowExpr}`,
          ),
          or(
            isNull(scratchTurnInputCaptures.nextAttemptAt),
            sql`${scratchTurnInputCaptures.nextAttemptAt} <= ${nowExpr}`,
          ),
          seenIds.length > 0
            ? notInArray(scratchTurnInputCaptures.id, seenIds)
            : undefined,
        ),
      )
      .orderBy(
        sql`coalesce(${scratchTurnInputCaptures.nextAttemptAt}, ${scratchTurnInputCaptures.createdAt}) ASC`,
        asc(scratchTurnInputCaptures.id),
      )
      .limit(limit);

    if (due.length === 0) break;

    for (const row of due) {
      seenIds.push(row.captureId);
      if (processed >= limit) break;

      if (row.isExpired) {
        const abandoned = await abandonScratchTurnInputCapture(
          db,
          row.captureId,
          "blocked",
          "pre_create_deadline_exceeded",
          {
            executionHosts: opts.executionHosts,
            ...(opts.now
              ? { now: opts.now, expiredBefore: opts.now }
              : { onlyIfExpired: true }),
          },
        );
        if (abandoned) {
          progressed = true;
          processed += 1;
        }
        continue;
      }

      const leaseToken = randomUUID();

      try {
        const result = await publishScratchTurnInputCaptureById(
          db,
          row.captureId,
          {
            executionHosts: opts.executionHosts,
            now: opts.now,
            leaseToken,
            expireLeaseOnThrow: false,
          },
        );

        if (result.outcome === "published") {
          progressed = true;
          processed += 1;
        }
      } catch (err) {
        let leaseSettled = false;

        try {
          if (isFencedError(err)) continue;
          const errReason =
            isMaisterError(err) && typeof err.details?.reason === "string"
              ? err.details.reason
              : null;
          const definitive =
            isMaisterError(err) &&
            (err.code === "CONFLICT" ||
              err.code === "CONFIG" ||
              err.code === "UNAUTHORIZED" ||
              err.code === "ACCOUNT_INACTIVE" ||
              err.code === "PASSWORD_CHANGE_REQUIRED" ||
              (err.code === "PRECONDITION" &&
                errReason !== null &&
                DEFINITIVE_PUBLICATION_PRECONDITION_REASONS.has(errReason)));
          const nextAttempts = row.attemptCount + 1;

          if (
            definitive ||
            nextAttempts >= SCRATCH_INPUT_PUBLICATION_MAX_ATTEMPTS
          ) {
            const reason = errReason ?? "transfer_interrupted";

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
            const abandoned = await abandonScratchTurnInputCapture(
              db,
              row.captureId,
              "blocked",
              reason,
              {
                executionHosts: opts.executionHosts,
                now: opts.now,
                expectedLeaseToken: leaseToken,
              },
            );
            if (abandoned) {
              leaseSettled = true;
              progressed = true;
              processed += 1;
            }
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
                nextAttemptAt: sql`(${nowExpr})::timestamptz + ${backoffMs} * interval '1 millisecond'`,
                lastErrorCode: isMaisterError(err)
                  ? err.code
                  : "EXECUTOR_UNAVAILABLE",
                updatedAt: sql`clock_timestamp()`,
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
          leaseSettled = true;
          progressed = true;
          processed += 1;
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
        } finally {
          if (!leaseSettled) {
            await db
              .update(scratchTurnInputCaptures)
              .set({ leaseExpiresAt: sql`clock_timestamp()` })
              .where(
                and(
                  eq(scratchTurnInputCaptures.id, row.captureId),
                  eq(scratchTurnInputCaptures.state, "publishing"),
                  eq(scratchTurnInputCaptures.leaseToken, leaseToken),
                ),
              )
              .catch((releaseErr) => {
                log.warn(
                  {
                    runId: row.runId,
                    captureId: row.captureId,
                    errorType:
                      releaseErr instanceof Error
                        ? releaseErr.name
                        : typeof releaseErr,
                  },
                  "failed to expire scratch publication lease after retry error",
                );
              });
          }
        }
      }
    }

    if (due.length < limit) break;
  }

  return progressed;
}
