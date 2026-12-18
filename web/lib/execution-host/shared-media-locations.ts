import "server-only";

import type { SharedMediaProfile } from "../../../runtime/media-storage-profile";
import type { SharedMediaReceipt, SharedMediaSeal } from "../../../runtime/s3-media-store";
import type { ExecutionRuntimeObject } from "@/lib/db/schema";
import type { RuntimeObjectContentStream } from "./contracts";
import type { Db } from "./db";

import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";

import { and, asc, eq, gt, isNull, lte, ne, or, sql } from "drizzle-orm";
import pino from "pino";

import { executionHosts, executionRuntimeObjects, mediaPublications, mediaSharedLocations } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { FILESYSTEM_MEDIA_PROFILE, readSharedMediaProfiles } from "../../../runtime/media-storage-profile";
import { MAX_SHARED_MEDIA_BYTES, SharedMediaError, s3MediaStore } from "../../../runtime/s3-media-store";
import { MAX_ACTIVE_OBJECT_READS, MAX_LOGICAL_OBJECT_BYTES, MAX_OBJECT_RESPONSE_BYTES, objectDigest, objectEtag } from "../../../runtime/object-integrity";
import { transportForExecutionHost } from "./default-transport";
import { createVerifiedSpoolStream } from "./runtime-object-multi-range";
import { filesystemReplicaFault } from "./shared-media-catalog";

const log = pino({ name: "shared-media-locations", level: process.env.LOG_LEVEL ?? "info" });
type Publication = typeof mediaPublications.$inferSelect;
type Location = typeof mediaSharedLocations.$inferSelect;
type Primary = Readonly<{ id: string; profileId: string }>;
const JOBS_PER_WORKER = 32;
const RECONCILIATION_BUDGET_MS = 120_000;
const COPY_CLAIM_MS = 180_000;
const READER_BUDGET_MS = 30_000;
const READER_HOLD_MS = 45_000;
const SHARED_READ_WAIT_MS = 35_000;

type SharedSlotBudget = { used: number; limit: number };
type SharedReadReservation = Readonly<{
  releaseVerification: () => void;
  release: () => void;
}>;
type SharedReadGate = {
  verification: SharedSlotBudget;
  downloads: SharedSlotBudget;
  recordingChunks: SharedSlotBudget;
  changes: EventEmitter;
};

const SHARED_READ_GATE_KEY = Symbol.for(
  "maister.shared-media-locations.read-gate.v1",
);
const sharedReadScope = globalThis as typeof globalThis & {
  [SHARED_READ_GATE_KEY]?: SharedReadGate;
};

function sharedReadGate(): SharedReadGate {
  if (!sharedReadScope[SHARED_READ_GATE_KEY]) {
    const changes = new EventEmitter();
    changes.setMaxListeners(0);
    sharedReadScope[SHARED_READ_GATE_KEY] = {
      verification: { used: 0, limit: MAX_ACTIVE_OBJECT_READS },
      downloads: { used: 0, limit: MAX_ACTIVE_OBJECT_READS },
      recordingChunks: { used: 0, limit: MAX_ACTIVE_OBJECT_READS },
      changes,
    };
  }

  return sharedReadScope[SHARED_READ_GATE_KEY];
}

function sharedReadAbortError(cause?: unknown): MaisterError {
  return new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "runtime object response was cancelled",
    {
      ...(cause instanceof Error ? { cause } : {}),
      details: { reason: "aborted" },
    },
  );
}

function hasSharedReadCapacity(
  gate: SharedReadGate,
  delivery: SharedSlotBudget,
): boolean {
  return (
    gate.verification.used < gate.verification.limit &&
    delivery.used < delivery.limit
  );
}

function reserveSharedSlot(
  gate: SharedReadGate,
  slot: SharedSlotBudget,
): () => void {
  let released = false;
  slot.used += 1;

  return () => {
    if (released) return;
    released = true;
    slot.used = Math.max(0, slot.used - 1);
    gate.changes.emit("released");
  };
}

function claimSharedRead(
  gate: SharedReadGate,
  delivery: SharedSlotBudget,
  signal?: AbortSignal,
): SharedReadReservation {
  if (signal?.aborted) throw sharedReadAbortError(signal.reason);
  if (!hasSharedReadCapacity(gate, delivery)) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "runtime object response verification is busy; retry the read",
      { details: { reason: "command_in_progress" } },
    );
  }
  const releaseVerification = reserveSharedSlot(gate, gate.verification);
  const releaseDelivery = reserveSharedSlot(gate, delivery);

  return {
    releaseVerification,
    release() {
      releaseVerification();
      releaseDelivery();
    },
  };
}

async function acquireSharedMediaRead(
  queued: boolean,
  signal?: AbortSignal,
): Promise<SharedReadReservation> {
  const gate = sharedReadGate();
  if (!queued) return claimSharedRead(gate, gate.downloads, signal);
  const deadline = AbortSignal.timeout(SHARED_READ_WAIT_MS);
  const waitSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    while (!hasSharedReadCapacity(gate, gate.recordingChunks)) {
      await once(gate.changes, "released", { signal: waitSignal });
    }
    waitSignal.throwIfAborted();
  } catch (error) {
    if (deadline.aborted && !signal?.aborted) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "runtime object verification capacity did not become available before the deadline",
        { details: { reason: "runtime_object_read_busy" }, cause: error },
      );
    }
    throw sharedReadAbortError(signal?.reason ?? error);
  }

  return claimSharedRead(gate, gate.recordingChunks, waitSignal);
}

function unavailable(): MaisterError {
  return new MaisterError("EXECUTOR_UNAVAILABLE", "The publication's verified shared storage is unavailable", {
    details: { reason: "shared_media_unavailable" },
  });
}

function selectedProfile(id: string, fingerprint?: string) {
  const profile = readSharedMediaProfiles(process.env).get(id);
  if (!profile || (fingerprint && profile.fingerprint !== fingerprint)) throw unavailable();
  return profile;
}

function sameNamespace(left: SharedMediaProfile, right: SharedMediaProfile): boolean {
  // Separate endpoints may address the same bucket. Require distinct object keys.
  return left.bucket === right.bucket && left.prefix === right.prefix;
}

function receipt(location: Location): SharedMediaReceipt {
  if (!location.versionId) throw unavailable();
  return {
    objectId: location.objectId, generation: location.generation, sha256: location.sha256,
    sizeBytes: location.sizeBytes, profileId: location.profileId, fingerprint: location.fingerprint,
    versionId: location.versionId,
  };
}

function matches(loc: SharedMediaSeal, object: ExecutionRuntimeObject): boolean {
  return loc.objectId === object.id && loc.generation === object.generation &&
    loc.sha256 === object.sha256 && BigInt(loc.sizeBytes) === object.sizeBytes;
}

function seal(location: Location): SharedMediaSeal {
  return { objectId: location.objectId, generation: location.generation, sha256: location.sha256,
    sizeBytes: location.sizeBytes };
}

/** A new location stays invisible until its chosen version passes independent verification. */
export async function queueSharedMediaLocation(tx: Db, publication: Publication, profileId: string): Promise<void> {
  if (publication.state !== "available" || !publication.objectId || !publication.generation ||
      !publication.sha256 || publication.sizeBytes === null || publication.sizeBytes > BigInt(MAX_SHARED_MEDIA_BYTES))
    throw new MaisterError("PRECONDITION", "A sealed compatible media generation is required");
  if (publication.storageProfile === profileId) return;
  const profile = selectedProfile(profileId);
  if (publication.storageProfile !== FILESYSTEM_MEDIA_PROFILE) {
    const source = selectedProfile(publication.storageProfile);
    if (sameNamespace(profile, source))
      throw new MaisterError("CONFLICT", "A shared storage move requires a distinct bucket or prefix", {
        details: { reason: "shared_media_namespace_alias" },
      });
    if (!profile.credentials.managerWrite)
      throw new MaisterError("PRECONDITION", "The destination requires a manager write credential reference", {
        details: { reason: "shared_media_manager_write_required" },
      });
  }
  const [row] = await tx.insert(mediaSharedLocations).values({
    publicationId: publication.id, livePublicationId: publication.id, profileId,
    priorProfileId: publication.storageProfile, fingerprint: profile.fingerprint,
    objectId: publication.objectId, generation: publication.generation, sha256: publication.sha256,
    sizeBytes: Number(publication.sizeBytes), state: "queued",
  }).onConflictDoUpdate({
    target: [mediaSharedLocations.publicationId, mediaSharedLocations.profileId],
    set: {
      livePublicationId: publication.id,
      priorProfileId: publication.storageProfile,
      fingerprint: profile.fingerprint,
      versionId: null,
      state: "queued",
      nextAttemptAt: sql`clock_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    },
    setWhere: and(
      eq(mediaSharedLocations.state, "retired"),
      eq(mediaSharedLocations.objectId, publication.objectId),
      eq(mediaSharedLocations.generation, publication.generation),
      eq(mediaSharedLocations.sha256, publication.sha256),
      eq(mediaSharedLocations.sizeBytes, Number(publication.sizeBytes)),
    ),
  }).returning();
  if (!row) {
    const [existing] = await tx.select().from(mediaSharedLocations)
      .where(and(eq(mediaSharedLocations.publicationId, publication.id), eq(mediaSharedLocations.profileId, profileId)));
    if (!existing || existing.state !== "queued" || existing.priorProfileId !== publication.storageProfile ||
        existing.fingerprint !== profile.fingerprint || existing.generation !== publication.generation ||
        existing.sha256 !== publication.sha256)
      throw new MaisterError("CONFLICT", "Shared storage move conflicts with an existing location");
  }
}

export async function queueSharedMediaMove(db: Db, publicationId: string, profileId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [publication] = await tx.select().from(mediaPublications)
      .where(eq(mediaPublications.id, publicationId)).for("update");
    if (!publication) throw new MaisterError("PRECONDITION", "Media publication is unavailable");
    await queueSharedMediaLocation(tx, publication, profileId);
  });
}

async function verifySharedReceipt(result: SharedMediaReceipt, signal?: AbortSignal): Promise<Buffer> {
  const store = s3MediaStore(selectedProfile(result.profileId, result.fingerprint), "managerRead", process.env);
  try {
    return await store.read(result, signal);
  } finally {
    store.close();
  }
}

async function loadSharedPrimary(tx: Db, object: ExecutionRuntimeObject): Promise<Primary> {
  const [primary] = await tx.select({ id: mediaPublications.id, profileId: mediaPublications.storageProfile })
    .from(mediaPublications).where(and(eq(mediaPublications.objectId, object.id),
      eq(mediaPublications.reservedObjectId, object.id),
      eq(mediaPublications.runId, object.runId), eq(mediaPublications.generation, object.generation),
      eq(mediaPublications.state, "available")))
    .limit(1).for("share");
  if (!primary || primary.profileId === FILESYSTEM_MEDIA_PROFILE) throw unavailable();
  return primary;
}

async function pinSharedLocation(tx: Db, primary: Primary, object: ExecutionRuntimeObject): Promise<Location> {
  const [location] = await tx.update(mediaSharedLocations).set({
    nextAttemptAt: sql`greatest(${mediaSharedLocations.nextAttemptAt}, clock_timestamp() + ${READER_HOLD_MS} * interval '1 millisecond')`,
  }).where(and(eq(mediaSharedLocations.publicationId, primary.id), eq(mediaSharedLocations.profileId, primary.profileId),
    eq(mediaSharedLocations.state, "available"))).returning();
  if (!location || !matches(location, object)) throw unavailable();
  return location;
}

async function copyFromSharedPrimary(
  db: Db, object: ExecutionRuntimeObject, location: Location, signal: AbortSignal,
): Promise<SharedMediaReceipt> {
  const source = await db.transaction(async (tx) => {
    const primary = await loadSharedPrimary(tx, object);
    if (primary.profileId !== location.priorProfileId) throw unavailable();
    return pinSharedLocation(tx, primary, object);
  });
  const bytes = await verifySharedReceipt(receipt(source), signal);
  const writer = s3MediaStore(selectedProfile(location.profileId, location.fingerprint), "managerWrite", process.env);
  try {
    return await writer.publish(seal(location), bytes, signal);
  } finally {
    writer.close();
  }
}

function locationKey(location: Location) {
  return and(eq(mediaSharedLocations.publicationId, location.publicationId),
    eq(mediaSharedLocations.profileId, location.profileId));
}

function locationClaim(location: Location) {
  return and(locationKey(location), eq(mediaSharedLocations.state, location.state),
    eq(mediaSharedLocations.nextAttemptAt, location.nextAttemptAt),
    gt(mediaSharedLocations.nextAttemptAt, sql`clock_timestamp()`),
    eq(mediaSharedLocations.attempts, location.attempts));
}

async function aliasedVersionStates(tx: Db, stored: SharedMediaReceipt): Promise<Location["state"][]> {
  const others = await tx.select({ profileId: mediaSharedLocations.profileId,
    fingerprint: mediaSharedLocations.fingerprint, state: mediaSharedLocations.state })
    .from(mediaSharedLocations).where(and(eq(mediaSharedLocations.objectId, stored.objectId),
      eq(mediaSharedLocations.generation, stored.generation), eq(mediaSharedLocations.versionId, stored.versionId),
      ne(mediaSharedLocations.profileId, stored.profileId)));
  if (!others.length) return [];
  const profiles = readSharedMediaProfiles(process.env);
  const profile = selectedProfile(stored.profileId, stored.fingerprint);
  return others.filter((row) => {
    const other = profiles.get(row.profileId);
    // A stale or removed configuration cannot prove that this is a different version.
    return !other || other.fingerprint !== row.fingerprint || sameNamespace(profile, other);
  }).map(({ state }) => state);
}

function retirement(now: Date) {
  return {
    state: "retiring" as const,
    // A bounded reader may have pinned this version just before the pointer switched.
    nextAttemptAt: sql`greatest(${mediaSharedLocations.nextAttemptAt}, ${now.toISOString()}::timestamptz)`,
    updatedAt: now,
  };
}

async function claimLocation(db: Db): Promise<Location | undefined> {
  return db.transaction(async (tx) => {
    const [location] = await tx.select().from(mediaSharedLocations)
      .where(and(lte(mediaSharedLocations.nextAttemptAt, sql`clock_timestamp()`), or(eq(mediaSharedLocations.state, "retiring"),
        eq(mediaSharedLocations.state, "queued"))))
      .orderBy(asc(mediaSharedLocations.nextAttemptAt)).limit(1).for("update", { skipLocked: true });
    if (!location) return undefined;
    // The retry timestamp doubles as a lease. A later claim fences a late effect.
    const [claimed] = await tx.update(mediaSharedLocations).set({
      nextAttemptAt: sql`date_trunc('milliseconds', clock_timestamp()) + ${COPY_CLAIM_MS} * interval '1 millisecond'`,
      attempts: location.attempts + 1,
      updatedAt: new Date(),
    }).where(locationKey(location)).returning();
    return claimed;
  });
}

async function retireVersion(db: Db, location: Location, signal: AbortSignal): Promise<void> {
  const stored = receipt(location);
  const mayRetire = await db.transaction(async (tx) => {
    // Publication deletion can remove the parent row while retiring aliases still exist.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${location.publicationId}, 602347))`);
    await tx.select({ id: mediaPublications.id }).from(mediaPublications)
      .where(eq(mediaPublications.id, location.publicationId)).for("update");
    const [claimed] = await tx.select({ attempts: mediaSharedLocations.attempts })
      .from(mediaSharedLocations).where(locationClaim(location)).for("update");
    if (!claimed) return false;
    const others = await aliasedVersionStates(tx, stored);
    if (others.some((state) => state === "available" || state === "retiring")) {
      // The remaining location keeps its own hold and retirement obligation.
      await tx.update(mediaSharedLocations).set({ state: "retired", updatedAt: new Date() }).where(locationClaim(location));
      log.warn({ publicationId: location.publicationId, profileId: location.profileId,
        generation: location.generation }, "shared-media-aliased-version-retained");
      return false;
    }
    return true;
  });
  if (!mayRetire) return;
  const store = s3MediaStore(selectedProfile(stored.profileId, stored.fingerprint), "managerRetire", process.env);
  try {
    await store.retire(stored, signal);
  } finally {
    store.close();
  }
  await db.update(mediaSharedLocations).set({ state: "retired", updatedAt: new Date() }).where(locationClaim(location));
}

async function recoverDestination(location: Location, signal: AbortSignal): Promise<SharedMediaReceipt | null> {
  const profile = selectedProfile(location.profileId, location.fingerprint);
  if (location.sizeBytes > MAX_OBJECT_RESPONSE_BYTES &&
      (location.attempts > 1 || !location.livePublicationId)) {
    const cleanup = s3MediaStore(profile, "managerRetire", process.env);
    try {
      const partial = await cleanup.retirePartialUploads(seal(location), new Date(Date.now() - COPY_CLAIM_MS), signal);
      log.info({ publicationId: location.publicationId, profileId: location.profileId, ...partial }, "shared-media-partial-upload-sweep");
      if (!location.livePublicationId && (partial.pending || partial.more)) throw unavailable();
    } finally {
      cleanup.close();
    }
  }
  const reader = s3MediaStore(profile, "managerRead", process.env);
  try {
    return await reader.recover(seal(location), signal);
  } finally {
    reader.close();
  }
}

async function disposeUnpublishedCopy(
  tx: Db, location: Location, stored: SharedMediaReceipt | null,
): Promise<void> {
  if (!stored) {
    await tx.delete(mediaSharedLocations).where(locationClaim(location));
    return;
  }
  const now = new Date();
  await tx.update(mediaSharedLocations).set({
    state: "retiring", versionId: stored.versionId, nextAttemptAt: now, updatedAt: now,
  }).where(locationClaim(location));
}

function validCopySource(publication: Publication, object: ExecutionRuntimeObject, location: Location): boolean {
  return publication.state === "available" && publication.storageProfile === location.priorProfileId &&
    publication.objectId === object.id && publication.reservedObjectId === object.id && publication.runId === object.runId &&
    publication.generation === object.generation && publication.sha256 === object.sha256 && publication.sizeBytes === object.sizeBytes &&
    (object.state === "available" || object.state === "missing" || object.state === "corrupt") && matches(location, object);
}

async function publishVerifiedCopy(db: Db, location: Location, stored: SharedMediaReceipt): Promise<void> {
  const changed = await db.transaction(async (tx) => {
    // Follow seal/retention lock order: object, publication, then location.
    const [object] = await tx.select().from(executionRuntimeObjects)
      .where(eq(executionRuntimeObjects.id, location.objectId)).for("update");
    const [publication] = await tx.select().from(mediaPublications)
      .where(eq(mediaPublications.id, location.publicationId)).for("update");
    const [claimed] = await tx.select().from(mediaSharedLocations).where(locationClaim(location)).for("update");
    if (!claimed) return false;
    // A retiring row fences provider deletion even after its claim transaction ends.
    if ((await aliasedVersionStates(tx, stored)).length) {
      await disposeUnpublishedCopy(tx, location, null);
      log.warn({ publicationId: location.publicationId, profileId: location.profileId,
        generation: location.generation }, "shared-media-aliased-version-refused");
      return false;
    }
    if (!claimed.livePublicationId || !publication || !object || !validCopySource(publication, object, location)) {
      await disposeUnpublishedCopy(tx, location, stored);
      return false;
    }

    const now = new Date();
    await tx.update(mediaSharedLocations).set({
      state: "available", versionId: stored.versionId, nextAttemptAt: now, updatedAt: now,
    }).where(locationClaim(location));
    await tx.update(mediaPublications).set({ storageProfile: location.profileId })
      .where(eq(mediaPublications.id, location.publicationId));
    if (object.state === "corrupt" || object.state === "missing") {
      await tx.update(executionRuntimeObjects).set({
        state: "available",
        lastError: filesystemReplicaFault(object.state),
      }).where(eq(executionRuntimeObjects.id, object.id));
    }
    if (location.priorProfileId !== FILESYSTEM_MEDIA_PROFILE) {
      await tx.update(mediaSharedLocations).set(retirement(now))
        .where(and(eq(mediaSharedLocations.publicationId, location.publicationId),
          eq(mediaSharedLocations.profileId, location.priorProfileId), eq(mediaSharedLocations.state, "available")));
    }
    return true;
  });
  if (changed) log.info({
    publicationId: location.publicationId, profileId: location.profileId, generation: location.generation,
    sizeBytes: location.sizeBytes,
  }, "shared-media-location-published");
}

async function copyFromSupervisor(
  object: ExecutionRuntimeObject, host: typeof executionHosts.$inferSelect | null, location: Location, signal: AbortSignal,
): Promise<SharedMediaReceipt | undefined> {
  if (!host || object.state !== "available" || !object.executionAssignmentId || object.assignmentEpoch === null ||
      object.lastError?.replica === FILESYSTEM_MEDIA_PROFILE) throw unavailable();
  return transportForExecutionHost(host).writeSharedMedia?.({
    ...seal(location), runId: object.runId, assignmentId: object.executionAssignmentId, assignmentEpoch: object.assignmentEpoch,
    profileId: location.profileId, fingerprint: location.fingerprint,
  }, signal);
}

async function reconcileLocation(db: Db, location: Location, signal: AbortSignal): Promise<void> {
  if (location.state === "retiring") return retireVersion(db, location, signal);

  const [source] = await db.select({ object: executionRuntimeObjects, host: executionHosts, publication: mediaPublications })
    .from(mediaPublications)
    .innerJoin(executionRuntimeObjects, and(eq(executionRuntimeObjects.id, mediaPublications.objectId),
      eq(executionRuntimeObjects.runId, mediaPublications.runId)))
    .leftJoin(executionHosts, eq(executionHosts.id, executionRuntimeObjects.executionHostId))
    .where(eq(mediaPublications.id, location.publicationId));
  const recovered = await recoverDestination(location, signal);
  if (!location.livePublicationId || !source || !validCopySource(source.publication, source.object, location)) {
    await disposeUnpublishedCopy(db, location, recovered);
    return;
  }

  const { object } = source;
  if (recovered) return publishVerifiedCopy(db, location, recovered);
  const result = location.priorProfileId === FILESYSTEM_MEDIA_PROFILE
    ? await copyFromSupervisor(object, source.host, location, signal)
    : await copyFromSharedPrimary(db, object, location, signal);
  if (!result || !matches(result, object) || result.profileId !== location.profileId || result.fingerprint !== location.fingerprint)
    throw new SharedMediaError("shared_media_integrity");
  await verifySharedReceipt(result, signal);
  signal.throwIfAborted();
  await publishVerifiedCopy(db, location, result);
}

export async function reconcileSharedMediaLocations(db: Db, signal?: AbortSignal): Promise<void> {
  if (!process.env.MAISTER_MEDIA_STORAGE_PROFILES || signal?.aborted) return;
  // Only explicit retention or removal retires an active version. A failed
  // supervisor replica cannot revoke the separately verified provider receipt.
  await db.update(mediaSharedLocations).set(retirement(new Date()))
    .where(and(eq(mediaSharedLocations.state, "available"), or(isNull(mediaSharedLocations.livePublicationId),
      sql`exists (select 1 from ${executionRuntimeObjects}
        where ${executionRuntimeObjects.id} = ${mediaSharedLocations.objectId}
          and ${executionRuntimeObjects.generation} = ${mediaSharedLocations.generation}
          and ${executionRuntimeObjects.state} = 'deleted')`)));

  // A drain may consist entirely of one supervisor's recording chunks.
  const workers = await Promise.allSettled(Array.from({ length: MAX_ACTIVE_OBJECT_READS }, async () => {
    for (let index = 0; index < JOBS_PER_WORKER && !signal?.aborted; index++) {
      const location = await claimLocation(db);
      if (!location) return;
      try {
        const deadline = AbortSignal.timeout(RECONCILIATION_BUDGET_MS);
        await reconcileLocation(db, location, signal ? AbortSignal.any([signal, deadline]) : deadline);
      } catch (error) {
        const reason = error instanceof SharedMediaError ? error.reason : "shared_media_unavailable";
        await db.update(mediaSharedLocations).set({
          nextAttemptAt: sql`clock_timestamp() + ${Math.min(3600, 15 * 2 ** Math.min(8, location.attempts))} * interval '1 second'`,
          updatedAt: new Date(),
        }).where(locationClaim(location));
        log.warn({
          publicationId: location.publicationId, profileId: location.profileId, attempts: location.attempts, reason,
          ...(error instanceof MaisterError && { transportCode: error.code }),
        }, "shared-media-reconcile-delayed");
      }
    }
  }));
  const failure = workers.find((worker) => worker.status === "rejected");
  if (failure) throw failure.reason;
}

export async function openSharedMediaContent(
  db: Db, object: ExecutionRuntimeObject,
  range?: { start: number; end?: number }, signal?: AbortSignal,
  opts?: { queued?: boolean },
): Promise<RuntimeObjectContentStream> {
  if (signal?.aborted) throw sharedReadAbortError(signal.reason);
  const reservation = await acquireSharedMediaRead(opts?.queued === true, signal);
  let handedOff = false;
  try {
    const { location, start, end, length } = await db.transaction(async (tx) => {
      const primary = await loadSharedPrimary(tx, object);
      const location = await pinSharedLocation(tx, primary, object);
      const start = range?.start ?? 0;
      const end = range?.end ?? location.sizeBytes - 1;
      const length = end - start + 1;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end >= location.sizeBytes ||
          length < 0 || (range && length < 1) || length > MAX_LOGICAL_OBJECT_BYTES)
        throw new MaisterError("PRECONDITION", "Runtime object range is invalid", { details: { reason: "runtime_object_range_invalid" } });
      return { location, start, end, length };
    });
    const budget = AbortSignal.timeout(READER_BUDGET_MS);
    const effectiveSignal = signal ? AbortSignal.any([signal, budget]) : budget;
    const stored = receipt(location);
    const contentRange = range ? `bytes ${start}-${end}/${location.sizeBytes}` : null;
    const reprDigest = objectDigest(location.sha256);
    const etag = objectEtag(location.generation, location.sha256);

    const streamSinglePass = async (
      emitSlice: (slice: Uint8Array) => Promise<void> | void,
    ): Promise<string> => {
      const selectedHash = createHash("sha256");
      const store = s3MediaStore(selectedProfile(stored.profileId, stored.fingerprint), "managerRead", process.env);
      try {
        await store.readInto(stored, async (chunk, offset) => {
          if (length === 0) return;
          const chunkEnd = offset + chunk.byteLength - 1;
          if (chunkEnd < start || offset > end) return;
          const sliceStart = Math.max(start, offset) - offset;
          const sliceEnd = Math.min(end, chunkEnd) - offset + 1;
          const slice = chunk.subarray(sliceStart, sliceEnd);
          selectedHash.update(slice);
          await emitSlice(slice);
        }, effectiveSignal);
      } catch (error) {
        if (error instanceof SharedMediaError && error.reason === "shared_media_integrity")
          throw new MaisterError("CONFLICT", "Shared publication failed integrity verification",
            { details: { reason: "runtime_object_integrity_mismatch" } });
        if (error instanceof MaisterError) throw error;
        if (signal?.aborted) throw sharedReadAbortError(signal.reason);
        throw unavailable();
      } finally {
        store.close();
      }
      await db.transaction(async (tx) => {
        const primary = await loadSharedPrimary(tx, object);
        const current = await pinSharedLocation(tx, primary, object);
        if (current.publicationId !== location.publicationId || current.profileId !== location.profileId ||
            current.fingerprint !== location.fingerprint || current.versionId !== location.versionId)
          throw new MaisterError("UNAUTHORIZED", "The shared media source changed during transfer", {
            details: { reason: "source_access_revoked" },
          });
      });
      return objectDigest(selectedHash.digest("hex"));
    };

    if (length > MAX_OBJECT_RESPONSE_BYTES) {
      const stream = await createVerifiedSpoolStream({
        totalBytes: length,
        signal,
        onClose: () => reservation.release(),
        writeInto: async (writeChunk) => {
          const contentDigest = await streamSinglePass(async (slice) => {
            effectiveSignal.throwIfAborted();
            await writeChunk(slice);
          });
          return { contentDigest, reprDigest, etag, contentRange };
        },
      });
      reservation.releaseVerification();
      handedOff = true;
      return stream;
    }

    const selectedChunks: Buffer[] = [];
    const contentDigest = await streamSinglePass((slice) => {
      selectedChunks.push(Buffer.from(slice));
    });
    const selected = length === 0 ? Buffer.alloc(0) : Buffer.concat(selectedChunks, length);
    reservation.releaseVerification();
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
    let finished = false;
    let removeAbort: (() => void) | undefined;
    const finish = (): void => {
      removeAbort?.();
      removeAbort = undefined;
      reservation.release();
    };
    const onAbort = (): void => {
      if (finished) return;
      finished = true;
      try {
        controllerRef?.error(sharedReadAbortError(signal?.reason));
      } catch {
        // Stream may already be closed or errored.
      }
      finish();
    };
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controllerRef = controller;
        },
        pull(controller) {
          if (finished) return;
          if (signal?.aborted) {
            finished = true;
            finish();
            try {
              controller.error(sharedReadAbortError(signal.reason));
            } catch {
              // Stream may already be closed or errored.
            }
            return;
          }
          finished = true;
          if (selected.byteLength > 0) controller.enqueue(selected);
          finish();
          controller.close();
        },
        cancel() {
          if (finished) return;
          finished = true;
          finish();
        },
      },
      { highWaterMark: 0 },
    );
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
      removeAbort = () => signal.removeEventListener("abort", onAbort);
      if (signal.aborted) {
        removeAbort();
        removeAbort = undefined;
        throw sharedReadAbortError(signal.reason);
      }
    }
    handedOff = true;
    return {
      body,
      contentLength: length, contentRange, contentDigest, reprDigest, etag,
    };
  } finally {
    if (!handedOff) reservation.release();
  }
}
