import type { Db } from "../db";
import type { ExecutionHost } from "@/lib/db/schema";
import type { RealSupervisor } from "@/test-support/real-supervisor";

import { createHash, randomUUID } from "node:crypto";
import { rename, rm } from "node:fs/promises";

import { CreateBucketCommand, CreateMultipartUploadCommand, GetObjectCommand, PutBucketPolicyCommand,
  PutBucketVersioningCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { and, eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { openHostState } from "../../../../supervisor/src/host-state";
import { readSharedMediaProfiles } from "../../../../runtime/media-storage-profile";
import { s3MediaStore } from "../../../../runtime/s3-media-store";
import { executionRuntimeObjects, mediaPublications, mediaSharedLocations } from "@/lib/db/schema";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { startRealSupervisor, useRealSupervisorUrl as pinRealSupervisorUrl } from "@/test-support/real-supervisor";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { mintAssignment } from "../assignments";
import { createExecutionHosts } from "../client";
import { defaultTransport, pinnedExecutionHostTransport } from "../default-transport";
import { ingestRuntimeEvent } from "../events/ingest";
import { projectCanonicalRuntimeObjects } from "../events/runtime-object-projector";
import { bindMediaPublicationSeal, reserveMediaPublication } from "../media-publication-evidence";
import { ensureAdditionalExecutionHost, ensureLocalExecutionHost, resetRegistrarStateForTests } from "../registrar";
import { primeResolverForTests, resetResolverForTests } from "../resolver";
import { openRuntimeObjectContent, publishRuntimeObject, readRuntimeObjectContent } from "../runtime-objects";
import { queueSharedMediaMove, reconcileSharedMediaLocations } from "../shared-media-locations";

const endpoint = process.env.MAISTER_R3_S3_QUALIFICATION_URL;

async function register(db: Db, supervisor: RealSupervisor) {
  const restore = pinRealSupervisorUrl(supervisor.url);
  const health = await (await fetch(supervisor.url + "/health")).json() as { host: { hostKey: string } };
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", health.host.hostKey);
  resetRegistrarStateForTests();
  resetResolverForTests();
  const transport = defaultTransport();
  const registered = await ensureLocalExecutionHost({ db, transport });
  if (registered.status !== "registered") throw new Error("Fixture storage host registration failed");
  primeResolverForTests(registered.host);
  return { restore, transport, host: registered.host };
}

async function selectedRun(db: Db, host: ExecutionHost, runId: string) {
  const assignment = await db.transaction((tx) => mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }));
  return createExecutionHosts({ db, transport: defaultTransport() }).forAssignment(assignment);
}

it("IT-MP-05 IT-MP-06 IT-MP-07 IT-MP-08 reads a reconciled and migrated version after A stops and seals its bytes on B", async () => {
  if (!endpoint)
    throw new Error(
      "Set MAISTER_R3_S3_QUALIFICATION_URL to the versioned S3 fixture",
    );
  const root = await mkdtempReal("shared-media-qualification-");
  const database = await startMainPostgresTestDb({ databaseName: "r3_shared_media" });
  const db = database.db as unknown as Db;
  const bucket = `r3-${randomUUID()}`;
  const region = "us-east-1";
  const roles = {
    writer: { accessKeyId: "fixture-writer", secretAccessKey: "local-fixture-writer-secret" },
    reader: { accessKeyId: "fixture-reader", secretAccessKey: "local-fixture-reader-secret" },
    cleaner: { accessKeyId: "fixture-cleaner", secretAccessKey: "local-fixture-cleaner-secret" },
    managerWriter: { accessKeyId: "fixture-manager-writer", secretAccessKey: "local-fixture-manager-writer-secret" },
  };
  const admin = new S3Client({ endpoint, region, forcePathStyle: true,
    credentials: { accessKeyId: "fixture-root", secretAccessKey: "maister-r3-local-fixture-secret" } });
  const config = JSON.stringify({ version: 1, profiles: ["retained", "replacement", "degraded", "unauthorized", "retained-alias"].map((id) => ({
    id, backend: "s3", endpoint, bucket, region, prefix: id === "retained-alias" ? "retained" : id, forcePathStyle: true,
    credentials: {
      managerRead: { accessKeyIdEnv: "FIXTURE_READER_ID", secretAccessKeyEnv: "FIXTURE_READER_SECRET" },
      managerRetire: { accessKeyIdEnv: "FIXTURE_CLEANER_ID", secretAccessKeyEnv: "FIXTURE_CLEANER_SECRET" },
      managerWrite: { accessKeyIdEnv: "FIXTURE_MANAGER_WRITER_ID", secretAccessKeyEnv: "FIXTURE_MANAGER_WRITER_SECRET" },
      supervisorWrite: { accessKeyIdEnv: "FIXTURE_WRITER_ID", secretAccessKeyEnv: "FIXTURE_WRITER_SECRET" },
    },
  })) });
  const common = { MAISTER_MEDIA_STORAGE_PROFILES: config, MAISTER_MEDIA_S3_ALLOW_HTTP_LOCAL: "1" };
  let a: RealSupervisor | undefined;
  let b: RealSupervisor | undefined;
  let restoreA: (() => void) | undefined;
  try {
    await admin.send(new CreateBucketCommand({ Bucket: bucket }));
    await admin.send(new PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: "Enabled" } }));
    const resource = `arn:aws:s3:::${bucket}`;
    const objects = [`${resource}/retained/*`, `${resource}/replacement/*`, `${resource}/degraded/*`];
    await admin.send(new PutBucketPolicyCommand({ Bucket: bucket, Policy: JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        { Effect: "Allow", Principal: { AWS: roles.writer.accessKeyId },
          Action: ["s3:GetBucketVersioning"], Resource: resource },
        { Effect: "Allow", Principal: { AWS: roles.writer.accessKeyId },
          Action: ["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject", "s3:AbortMultipartUpload"], Resource: objects },
        { Effect: "Allow", Principal: { AWS: roles.managerWriter.accessKeyId },
          Action: ["s3:GetBucketVersioning"], Resource: resource },
        { Effect: "Allow", Principal: { AWS: roles.managerWriter.accessKeyId },
          Action: ["s3:GetObject", "s3:GetObjectVersion", "s3:PutObject", "s3:AbortMultipartUpload"],
          Resource: objects },
        { Effect: "Allow", Principal: { AWS: roles.reader.accessKeyId },
          Action: ["s3:GetObject", "s3:GetObjectVersion"], Resource: objects },
        { Effect: "Allow", Principal: { AWS: roles.reader.accessKeyId },
          Action: ["s3:ListBucket"], Resource: resource,
          Condition: { StringLike: { "s3:prefix": ["retained/*", "replacement/*", "degraded/*"] } } },
        { Effect: "Allow", Principal: { AWS: roles.cleaner.accessKeyId },
          Action: ["s3:DeleteObjectVersion", "s3:AbortMultipartUpload"], Resource: objects },
        { Effect: "Allow", Principal: { AWS: roles.cleaner.accessKeyId },
          Action: ["s3:ListBucketMultipartUploads"], Resource: resource },
      ],
    }) }));
    for (const [key, value] of Object.entries({
      ...common, MAISTER_MEDIA_DEFAULT_SHARED_PROFILE: "retained",
      FIXTURE_READER_ID: roles.reader.accessKeyId, FIXTURE_READER_SECRET: roles.reader.secretAccessKey,
      FIXTURE_CLEANER_ID: roles.cleaner.accessKeyId, FIXTURE_CLEANER_SECRET: roles.cleaner.secretAccessKey,
      FIXTURE_MANAGER_WRITER_ID: roles.managerWriter.accessKeyId, FIXTURE_MANAGER_WRITER_SECRET: roles.managerWriter.secretAccessKey,
    })) vi.stubEnv(key, value);
    const approvedDirectory = JSON.stringify({ qualification: root });
    a = await startRealSupervisor({ env: { ...common, MAISTER_WORKSPACE_DIRECTORIES: approvedDirectory,
      FIXTURE_WRITER_ID: roles.writer.accessKeyId, FIXTURE_WRITER_SECRET: roles.writer.secretAccessKey,
    } });
    const registered = await register(db, a);
    restoreA = registered.restore;
    const readiness = await (await fetch(a.url + "/runtime-object-storage-profiles")).json();
    expect(readiness).toMatchObject({ defaultProfile: "host-filesystem",
      profiles: expect.arrayContaining([{ id: "retained", state: "ready" }]) });
    const project = await seedProjectRow(database.db);
    const runId = await seedRun(database.db, { projectId: project.id });
    const client = await selectedRun(db, registered.host, runId);
    const bytes = Buffer.from(JSON.stringify({ exact: randomUUID() }));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    let cursor: string | undefined;
    async function projectObjectEvent(eventType: "runtime_object.available" | "runtime_object.state") {
      for await (const envelope of registered.transport.streamRuntimeEvents({ afterSequence: cursor, signal: AbortSignal.timeout(10_000) })) {
        await ingestRuntimeEvent({ db, executionHostId: registered.host.id, envelope });
        await projectCanonicalRuntimeObjects({ db, runId });
        cursor = envelope.sequence;
        if (envelope.eventType === eventType) break;
      }
    }
    async function sealPublication(intentKey: string) {
      const publication = await reserveMediaPublication(db, {
        runId, producerScope: "fixture", intentKey, requestDigest: sha256,
        source: { kind: "named_output", attemptId: randomUUID(), outputName: "evidence", displayName: "evidence.json" },
      });
      await publishRuntimeObject({ client, objectId: publication.reservedObjectId, kind: "generated_artifact",
        mimeType: "application/json", logicalName: "evidence.json", retentionClass: "run", bytes });
      await projectObjectEvent("runtime_object.available");
      await db.transaction((tx) => bindMediaPublicationSeal(tx, publication, {
        generation: 1, sha256, sizeBytes: BigInt(bytes.length), verifiedMediaType: "application/json",
      }));
      return publication;
    }
    const publication = await sealPublication("offline-proof");
    const queuedSibling = await sealPublication("backlog-proof");
    const queued = await db.query.mediaSharedLocations.findFirst({ where: eq(mediaSharedLocations.publicationId, publication.id) });
    expect(queued?.state).toBe("queued");
    const beforeCopy = await db.query.mediaPublications.findFirst({ where: eq(mediaPublications.id, publication.id) });
    expect(beforeCopy?.storageProfile).toBe("host-filesystem");
    expect(Buffer.from((await readRuntimeObjectContent({ db, runId, objectId: publication.reservedObjectId })).content.bytes)).toEqual(bytes);
    if (!queued || !registered.transport.writeSharedMedia)
      throw new Error("Shared publication fixture did not reach the host writer");
    const firstReceipt = await registered.transport.writeSharedMedia({
      objectId: publication.reservedObjectId, runId, assignmentId: client.assignment.id,
      assignmentEpoch: client.assignment.epoch, generation: 1, sha256, sizeBytes: bytes.length,
      profileId: queued.profileId, fingerprint: queued.fingerprint,
    });
    await reconcileSharedMediaLocations(db);
    const published = await db.query.mediaSharedLocations.findFirst({ where: eq(mediaSharedLocations.publicationId, publication.id) });
    expect(published).toMatchObject({ state: "available", profileId: "retained", sha256, versionId: firstReceipt.versionId });
    const sibling = await db.query.mediaSharedLocations.findFirst({ where: eq(mediaSharedLocations.publicationId, queuedSibling.id) });
    expect.soft(sibling).toMatchObject({ state: "available", profileId: "retained", sha256 });
    const alias = readSharedMediaProfiles(process.env).get("retained-alias");
    if (!sibling?.versionId || !alias) throw new Error("No alias retirement fixture");
    await expect.soft(queueSharedMediaMove(db, queuedSibling.id, alias.id)).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: "shared_media_namespace_alias" },
    });
    const aliasLocation = and(eq(mediaSharedLocations.publicationId, queuedSibling.id), eq(mediaSharedLocations.profileId, alias.id));
    await db.insert(mediaSharedLocations).values({
      ...sibling, profileId: alias.id, priorProfileId: "retained", fingerprint: alias.fingerprint,
      state: "queued", versionId: null, nextAttemptAt: new Date(0),
    }).onConflictDoNothing();
    await reconcileSharedMediaLocations(db);
    expect.soft(await db.query.mediaPublications.findFirst({ where: eq(mediaPublications.id, queuedSibling.id) }))
      .toMatchObject({ storageProfile: "retained" });
    await db.insert(mediaSharedLocations).values({
      ...sibling, profileId: alias.id, priorProfileId: "retained", fingerprint: alias.fingerprint,
      state: "retiring", nextAttemptAt: new Date(0),
    }).onConflictDoUpdate({
      target: [mediaSharedLocations.publicationId, mediaSharedLocations.profileId],
      set: { state: "retiring", versionId: sibling.versionId, nextAttemptAt: new Date(0) },
    });
    await reconcileSharedMediaLocations(db);
    await expect.soft(admin.send(new GetObjectCommand({ Bucket: bucket,
      Key: `retained/v1/${sibling.objectId}/${sibling.generation}`, VersionId: sibling.versionId,
    }))).resolves.toMatchObject({ VersionId: sibling.versionId });
    expect(await db.query.mediaSharedLocations.findFirst({ where: aliasLocation })).toMatchObject({ state: "retired" });
    const oldKey = `retained/v1/${publication.reservedObjectId}/1`;
    const newer = await admin.send(new PutObjectCommand({ Bucket: bucket,
      Key: oldKey, Body: Buffer.from("an unrelated provider version"),
    }));
    expect(newer.VersionId).toBeDefined();
    expect(newer.VersionId).not.toBe(firstReceipt.versionId);
    const retained = await db.query.mediaPublications.findFirst({ where: eq(mediaPublications.id, publication.id) });
    expect(retained?.storageProfile).toBe("retained");
    await queueSharedMediaMove(db, publication.id, "unauthorized");
    await queueSharedMediaMove(db, publication.id, "replacement");
    const beforeSwitch = await readRuntimeObjectContent({ db, runId, objectId: publication.reservedObjectId });
    expect(Buffer.from(beforeSwitch.content.bytes)).toEqual(bytes);
    await reconcileSharedMediaLocations(db);
    const failedMove = await db.query.mediaSharedLocations.findFirst({ where: (locations, { and }) =>
      and(eq(locations.publicationId, publication.id), eq(locations.profileId, "unauthorized")) });
    expect(failedMove).toMatchObject({ state: "queued", attempts: 1, versionId: null });
    const migrated = await db.query.mediaPublications.findFirst({ where: eq(mediaPublications.id, publication.id) });
    expect(migrated?.storageProfile).toBe("replacement");
    const retiredLocation = and(eq(mediaSharedLocations.publicationId, publication.id), eq(mediaSharedLocations.profileId, "retained"));
    const pendingRetirement = await db.query.mediaSharedLocations.findFirst({ where: retiredLocation });
    expect(pendingRetirement).toMatchObject({ state: "retiring", versionId: firstReceipt.versionId });
    await reconcileSharedMediaLocations(db);
    expect((await admin.send(new GetObjectCommand({ Bucket: bucket, Key: oldKey, VersionId: firstReceipt.versionId }))).VersionId)
      .toBe(firstReceipt.versionId);
    // The completed test reader no longer needs its grace. Advance just that deadline.
    await db.update(mediaSharedLocations).set({ nextAttemptAt: new Date(0) }).where(retiredLocation);
    await reconcileSharedMediaLocations(db);
    await expect(admin.send(new GetObjectCommand({ Bucket: bucket, Key: oldKey, VersionId: firstReceipt.versionId })))
      .rejects.toMatchObject({ name: "NoSuchVersion" });
    const unchanged = await admin.send(new GetObjectCommand({ Bucket: bucket, Key: oldKey, VersionId: newer.VersionId }));
    expect(await unchanged.Body?.transformToString()).toBe("an unrelated provider version");
    const profile = readSharedMediaProfiles(process.env).get("replacement");
    if (!profile) throw new Error("No multipart qualification profile");
    const writer = s3MediaStore(profile, "supervisorWrite", {
      FIXTURE_WRITER_ID: roles.writer.accessKeyId, FIXTURE_WRITER_SECRET: roles.writer.secretAccessKey,
    });
    const reader = s3MediaStore(profile, "managerRead", process.env);
    const cleaner = s3MediaStore(profile, "managerRetire", process.env);
    const chunked = Buffer.alloc(9 * 1024 * 1024, 71);
    const chunkedSeal = { objectId: randomUUID(), generation: 1, sizeBytes: chunked.length,
      sha256: createHash("sha256").update(chunked).digest("hex") };
    try {
      await admin.send(new CreateMultipartUploadCommand({
        Bucket: bucket, Key: `replacement/v1/${chunkedSeal.objectId}/1`,
      }));
      expect(await reader.recover(chunkedSeal)).toBeNull();
      expect(await cleaner.retirePartialUploads(chunkedSeal, new Date(Date.now() + 1000)))
        .toEqual({ retired: 1, pending: 0, more: false });
      const multipart = await writer.publish(chunkedSeal, chunked);
      const retainedBytes = await reader.read(multipart);
      expect(createHash("sha256").update(retainedBytes).digest("hex")).toBe(chunkedSeal.sha256);
    } finally {
      writer.close();
      reader.close();
      cleaner.close();
    }
    const source = openHostState({ stateDir: a.stateDir, pinnedKey: registered.host.hostKey });
    const sourcePath = source.getRuntimeObject(publication.reservedObjectId)?.privatePath;
    source.close();
    if (!sourcePath) throw new Error("Shared publication fixture has no original file");
    await rename(sourcePath, `${sourcePath}.missing`);
    await expect(registered.transport.getRuntimeObjectContent(publication.reservedObjectId)).rejects.toMatchObject({
      details: { reason: "runtime_object_missing" },
    });
    await projectObjectEvent("runtime_object.state");
    await reconcileSharedMediaLocations(db);
    const current = await db.query.mediaSharedLocations.findFirst({ where: and(
      eq(mediaSharedLocations.publicationId, publication.id), eq(mediaSharedLocations.profileId, "replacement"),
    ) });
    expect(current).toMatchObject({ state: "available", sha256 });
    const catalogue = await db.query.executionRuntimeObjects.findFirst({ where: eq(executionRuntimeObjects.id, publication.reservedObjectId) });
    expect(catalogue).toMatchObject({ state: "available", lastError: { replica: "host-filesystem", reason: "runtime_object_missing" } });
    b = await startRealSupervisor({ env: { MAISTER_WORKSPACE_DIRECTORIES: approvedDirectory } });
    const health = await (await fetch(b.url + "/health")).json() as { host: { hostKey: string } };
    const peer = { url: b.url, hostKey: health.host.hostKey, displayName: "Destination B" };
    vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", JSON.stringify([peer]));
    const bTransport = pinnedExecutionHostTransport(peer);
    const next = await ensureAdditionalExecutionHost(peer, { db, transport: bTransport });
    if (next.status !== "registered") throw new Error(`Recipient supervisor registration failed: ${next.status}`);
    await a.stop();
    await expect(fetch(a.url + "/health")).rejects.toThrow();
    await queueSharedMediaMove(db, publication.id, "degraded");
    await reconcileSharedMediaLocations(db);
    const rotated = await db.query.mediaPublications.findFirst({ where: eq(mediaPublications.id, publication.id) });
    expect.soft(rotated?.storageProfile).toBe("degraded");
    const loaded = await readRuntimeObjectContent({ db, runId, objectId: publication.reservedObjectId });
    expect(Buffer.from(loaded.content.bytes)).toEqual(bytes);
    const restored = await db.query.mediaSharedLocations.findFirst({ where: (locations, { and }) =>
      and(eq(locations.publicationId, publication.id), eq(locations.profileId, "degraded")) });
    if (!restored) throw new Error("No exact version in the backup fixture");
    await db.transaction(async (tx) => {
      await tx.delete(mediaSharedLocations).where(and(eq(mediaSharedLocations.publicationId, publication.id), eq(mediaSharedLocations.profileId, "degraded")));
      await tx.insert(mediaSharedLocations).values(restored);
    });
    expect(Buffer.from((await readRuntimeObjectContent({ db, runId, objectId: publication.reservedObjectId })).content.bytes)).toEqual(bytes);
    expect(next.host.id).not.toBe(registered.host.id);
    const selected = { db, runId, objectId: publication.reservedObjectId };
    const sends = vi.spyOn(S3Client.prototype, "send");
    const active: ReadableStream<Uint8Array>[] = [];
    try {
      for (let index = 0; index < 2; index++) {
        const read = await openRuntimeObjectContent(selected);
        active.push(read.content.body);
      }
      const providerReads = () => sends.mock.calls.filter(([command]) => command instanceof GetObjectCommand).length;
      const before = providerReads();
      await expect(openRuntimeObjectContent(selected)).rejects.toMatchObject({
        details: { reason: "command_in_progress" },
      });
      expect.soft(providerReads()).toBe(before);
    } finally {
      await Promise.all(active.map((body) => body.cancel()));
      sends.mockRestore();
    }
    expect(Buffer.from((await readRuntimeObjectContent(selected)).content.bytes)).toEqual(bytes);

    // Return to a retired profile whose provider key has no competing version.
    await queueSharedMediaMove(db, queuedSibling.id, "replacement");
    await reconcileSharedMediaLocations(db);
    const siblingOriginal = and(eq(mediaSharedLocations.publicationId, queuedSibling.id),
      eq(mediaSharedLocations.profileId, "retained"));
    await db.update(mediaSharedLocations).set({ nextAttemptAt: new Date(0) }).where(siblingOriginal);
    await reconcileSharedMediaLocations(db);
    expect(await db.query.mediaSharedLocations.findFirst({ where: siblingOriginal })).toMatchObject({ state: "retired" });
    await queueSharedMediaMove(db, queuedSibling.id, "retained");
    await reconcileSharedMediaLocations(db);
    const returned = await db.query.mediaSharedLocations.findFirst({ where: siblingOriginal });
    expect(returned).toMatchObject({ state: "available", sha256 });
    expect(returned?.versionId).not.toBe(sibling.versionId);
    expect(Buffer.from((await readRuntimeObjectContent({
      db, runId, objectId: queuedSibling.reservedObjectId,
    })).content.bytes)).toEqual(bytes);

    const recipientRunId = await seedRun(database.db, { projectId: project.id });
    const recipient = await selectedRun(db, next.host, recipientRunId);
    const delivered = await publishRuntimeObject({ client: recipient, objectId: randomUUID(),
      kind: "attachment", logicalName: "evidence.json", mimeType: "application/json", retentionClass: "run",
      bytes: loaded.content.bytes });
    const onB = await bTransport.getRuntimeObjectContent(delivered.objectId);
    expect(Buffer.from(onB.bytes)).toEqual(bytes);
    expect(delivered.metadata.sha256).toBe(sha256);
  } finally {
    restoreA?.();
    resetResolverForTests();
    resetRegistrarStateForTests();
    await b?.stop();
    await a?.stop();
    admin.destroy();
    vi.unstubAllEnvs();
    await database.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
