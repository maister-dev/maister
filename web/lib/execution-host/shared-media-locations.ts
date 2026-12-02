import "server-only";

import type { SharedMediaReceipt, SharedMediaSeal } from "../../../runtime/s3-media-store";
import type { ExecutionRuntimeObject } from "@/lib/db/schema";
import type { RuntimeObjectContentStream } from "./contracts";
import type { Db } from "./db";

import { createHash } from "node:crypto";

import { and, asc, eq, lte, or, sql } from "drizzle-orm";
import pino from "pino";

import { executionHosts, executionRuntimeObjects, mediaPublications, mediaSharedLocations } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { FILESYSTEM_MEDIA_PROFILE, readSharedMediaProfiles } from "../../../runtime/media-storage-profile";
import { MAX_SHARED_MEDIA_BYTES, SharedMediaError, s3MediaStore } from "../../../runtime/s3-media-store";
import { MAX_OBJECT_RESPONSE_BYTES, objectDigest, objectEtag } from "../../../runtime/object-integrity";
import { transportForExecutionHost } from "./default-transport";

const log = pino({ name: "shared-media-locations", level: process.env.LOG_LEVEL ?? "info" });
type Publication = typeof mediaPublications.$inferSelect;
type Location = typeof mediaSharedLocations.$inferSelect;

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

/** A new location stays invisible until its chosen version passes independent verification. */
export async function queueSharedMediaLocation(tx: Db, publication: Publication, profileId: string): Promise<void> {
  if (publication.state !== "available" || !publication.objectId || !publication.generation ||
      !publication.sha256 || publication.sizeBytes === null || publication.sizeBytes > BigInt(MAX_SHARED_MEDIA_BYTES))
    throw new MaisterError("PRECONDITION", "A sealed compatible media generation is required");
  if (publication.storageProfile === profileId) return;
  const profile = selectedProfile(profileId);
  const [row] = await tx.insert(mediaSharedLocations).values({
    publicationId: publication.id, livePublicationId: publication.id, profileId,
    priorProfileId: publication.storageProfile, fingerprint: profile.fingerprint,
    objectId: publication.objectId, generation: publication.generation, sha256: publication.sha256,
    sizeBytes: Number(publication.sizeBytes), state: "queued",
  }).onConflictDoNothing().returning();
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

async function reconcileLocation(tx: Db, location: Location): Promise<void> {
  if (location.state === "retiring") {
    const stored = receipt(location);
    const store = s3MediaStore(selectedProfile(stored.profileId, stored.fingerprint), "managerRetire", process.env);
    try {
      await store.retire(stored);
    } finally {
      store.close();
    }
    await tx.update(mediaSharedLocations).set({ state: "retired", updatedAt: new Date() })
      .where(and(eq(mediaSharedLocations.publicationId, location.publicationId), eq(mediaSharedLocations.profileId, location.profileId)));
    return;
  }

  const reader = s3MediaStore(selectedProfile(location.profileId, location.fingerprint), "managerRead", process.env);
  let recovered: SharedMediaReceipt | null;
  const seal = {
    objectId: location.objectId, generation: location.generation, sha256: location.sha256,
    sizeBytes: location.sizeBytes,
  };
  if (location.sizeBytes > MAX_OBJECT_RESPONSE_BYTES &&
      (location.attempts > 0 || !location.livePublicationId)) {
    const cleanup = s3MediaStore(selectedProfile(location.profileId, location.fingerprint), "managerRetire", process.env);
    try {
      const partial = await cleanup.retirePartialUploads(seal, new Date(Date.now() - 120_000));
      log.info({ publicationId: location.publicationId, profileId: location.profileId, ...partial }, "shared-media-partial-upload-sweep");
      if (!location.livePublicationId && (partial.pending || partial.more)) throw unavailable();
    } finally {
      cleanup.close();
    }
  }
  try {
    recovered = await reader.recover(seal);
  } finally {
    reader.close();
  }
  if (!location.livePublicationId) {
    if (!recovered) {
      await tx.delete(mediaSharedLocations)
        .where(and(eq(mediaSharedLocations.publicationId, location.publicationId), eq(mediaSharedLocations.profileId, location.profileId)));
      return;
    }
    await tx.update(mediaSharedLocations).set({
      state: "retiring", versionId: recovered.versionId, updatedAt: new Date(), nextAttemptAt: new Date(),
    }).where(and(eq(mediaSharedLocations.publicationId, location.publicationId), eq(mediaSharedLocations.profileId, location.profileId)));
    return;
  }
  const [source] = await tx.select({ object: executionRuntimeObjects, host: executionHosts, publication: mediaPublications })
    .from(mediaPublications)
    .innerJoin(executionRuntimeObjects, and(eq(executionRuntimeObjects.id, mediaPublications.objectId),
      eq(executionRuntimeObjects.runId, mediaPublications.runId)))
    .innerJoin(executionHosts, eq(executionHosts.id, executionRuntimeObjects.executionHostId))
    .where(eq(mediaPublications.id, location.livePublicationId)).for("update", { of: mediaPublications });
  if (!source || source.publication.state !== "available" || source.object.state !== "available" ||
      !source.object.executionAssignmentId || source.object.assignmentEpoch === null ||
      source.publication.storageProfile !== location.priorProfileId || !matches(location, source.object))
    throw unavailable();
  const result = recovered ?? await transportForExecutionHost(source.host).writeSharedMedia?.({
    ...seal,
    runId: source.object.runId, assignmentId: source.object.executionAssignmentId, assignmentEpoch: source.object.assignmentEpoch,
    profileId: location.profileId, fingerprint: location.fingerprint,
  });
  if (!result || !matches(result, source.object) || result.profileId !== location.profileId || result.fingerprint !== location.fingerprint)
    throw new SharedMediaError("shared_media_integrity");
  if (!recovered) await verifySharedReceipt(result);
  await tx.update(mediaSharedLocations).set({ state: "available", versionId: result.versionId, updatedAt: new Date() })
    .where(and(eq(mediaSharedLocations.publicationId, location.publicationId), eq(mediaSharedLocations.profileId, location.profileId)));
  await tx.update(mediaPublications).set({ storageProfile: location.profileId })
    .where(and(eq(mediaPublications.id, location.publicationId), eq(mediaPublications.storageProfile, location.priorProfileId)));
  if (location.priorProfileId !== FILESYSTEM_MEDIA_PROFILE) {
    await tx.update(mediaSharedLocations).set({ state: "retiring", nextAttemptAt: new Date(), updatedAt: new Date() })
      .where(and(eq(mediaSharedLocations.publicationId, location.publicationId),
        eq(mediaSharedLocations.profileId, location.priorProfileId), eq(mediaSharedLocations.state, "available")));
  }
  log.info({ publicationId: location.publicationId, profileId: location.profileId, generation: location.generation,
    sizeBytes: location.sizeBytes }, "shared-media-location-published");
}

export async function reconcileSharedMediaLocations(db: Db): Promise<void> {
  // Deployments without shared media have no storage credentials or network activity.
  if (!process.env.MAISTER_MEDIA_STORAGE_PROFILES) return;
  await db.transaction(async (tx) => {
    await tx.update(mediaSharedLocations).set({ state: "retiring", nextAttemptAt: new Date(), updatedAt: new Date() })
      .where(and(eq(mediaSharedLocations.state, "available"), or(sql`${mediaSharedLocations.livePublicationId} is null`,
        sql`exists (select 1 from ${executionRuntimeObjects}
          where ${executionRuntimeObjects.id} = ${mediaSharedLocations.objectId}
            and ${executionRuntimeObjects.generation} = ${mediaSharedLocations.generation}
            and ${executionRuntimeObjects.state} in ('deleted', 'corrupt', 'missing'))`)));
    const [location] = await tx.select().from(mediaSharedLocations)
      .where(and(lte(mediaSharedLocations.nextAttemptAt, new Date()), or(eq(mediaSharedLocations.state, "retiring"),
        eq(mediaSharedLocations.state, "queued"))))
      .orderBy(asc(mediaSharedLocations.nextAttemptAt)).limit(1).for("update", { skipLocked: true });
    if (!location) return;
    try {
      await tx.transaction((attempt) => reconcileLocation(attempt, location));
    } catch (error) {
      const reason = error instanceof SharedMediaError ? error.reason : "shared_media_unavailable";
      const attempts = location.attempts + 1;
      await tx.update(mediaSharedLocations).set({
        attempts, nextAttemptAt: new Date(Date.now() + Math.min(3600, 15 * 2 ** Math.min(8, attempts)) * 1000),
        updatedAt: new Date(),
      }).where(and(eq(mediaSharedLocations.publicationId, location.publicationId), eq(mediaSharedLocations.profileId, location.profileId)));
      log.warn({ publicationId: location.publicationId, profileId: location.profileId, attempts, reason }, "shared-media-reconcile-delayed");
    }
  });
}

export async function openSharedMediaContent(
  db: Db, object: ExecutionRuntimeObject,
  range?: { start: number; end?: number }, signal?: AbortSignal,
): Promise<RuntimeObjectContentStream | null> {
  return db.transaction(async (tx) => {
    const [primary] = await tx.select({ id: mediaPublications.id, profileId: mediaPublications.storageProfile })
      .from(mediaPublications).where(and(eq(mediaPublications.objectId, object.id),
        eq(mediaPublications.reservedObjectId, object.id),
        eq(mediaPublications.runId, object.runId), eq(mediaPublications.generation, object.generation),
        eq(mediaPublications.state, "available")))
      .limit(1).for("share");
    if (!primary || primary.profileId === FILESYSTEM_MEDIA_PROFILE) return null;
    const [location] = await tx.select().from(mediaSharedLocations)
      .where(and(eq(mediaSharedLocations.publicationId, primary.id), eq(mediaSharedLocations.profileId, primary.profileId),
        eq(mediaSharedLocations.state, "available"))).for("share");
    if (!location || !matches(location, object)) throw unavailable();
    const start = range?.start ?? 0;
    const end = range?.end ?? location.sizeBytes - 1;
    const length = end - start + 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end >= location.sizeBytes ||
        length < 0 || (range && length < 1) || length > MAX_OBJECT_RESPONSE_BYTES)
      throw new MaisterError("PRECONDITION", "Runtime object range is invalid", { details: { reason: "runtime_object_range_invalid" } });
    let bytes: Buffer;
    try {
      bytes = await verifySharedReceipt(receipt(location), signal);
    } catch (error) {
      if (error instanceof SharedMediaError && error.reason === "shared_media_integrity")
        throw new MaisterError("CONFLICT", "Shared publication failed integrity verification",
          { details: { reason: "runtime_object_integrity_mismatch" } });
      signal?.throwIfAborted();
      throw unavailable();
    }
    const selected = bytes.subarray(start, end + 1);
    return {
      body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(selected)); controller.close(); } }),
      contentLength: length, contentRange: range ? `bytes ${start}-${end}/${location.sizeBytes}` : null,
      contentDigest: objectDigest(createHash("sha256").update(selected).digest("hex")),
      reprDigest: objectDigest(location.sha256), etag: objectEtag(location.generation, location.sha256),
    };
  });
}
