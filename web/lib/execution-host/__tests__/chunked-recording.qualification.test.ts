import type { Db } from "../db";

import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { open, readFile, rename } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

import { CreateBucketCommand, DeleteBucketCommand, DeleteObjectCommand, DeleteObjectsCommand, ListObjectVersionsCommand,
  PutBucketVersioningCommand, S3Client } from "@aws-sdk/client-s3";
import { chromium } from "@playwright/test";
import { eq } from "drizzle-orm";
import { expect, it, onTestFinished, vi } from "vitest";

import { RECORDING_CHUNK_BYTES } from "../../../../runtime/recording-media";
import { openHostState } from "../../../../supervisor/src/host-state";
import { mediaSharedLocations, projectMembers, recordingChunks, users } from "@/lib/db/schema";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { startRealSupervisor, useRealSupervisorUrl } from "@/test-support/real-supervisor";
import { mintAssignment } from "../assignments";
import { chunkedRecordingDeclaration, publishChunkedRecording, streamChunkedRecording } from "../chunked-recordings";
import { createExecutionHosts } from "../client";
import { defaultTransport } from "../default-transport";
import { ingestRuntimeEvent } from "../events/ingest";
import { projectCanonicalRuntimeObjects } from "../events/runtime-object-projector";
import { bindMediaPublicationSeal, reserveMediaPublication } from "../media-publication-evidence";
import { ensureLocalExecutionHost, resetRegistrarStateForTests } from "../registrar";
import { primeResolverForTests, resetResolverForTests } from "../resolver";
import { openRuntimeObjectContent, publishRuntimeObject } from "../runtime-objects";
import { reconcileSharedMediaLocations } from "../shared-media-locations";

const recordingFixture = process.env.MAISTER_R3_LARGE_RECORDING;
const sharedEndpoint = process.env.MAISTER_R3_S3_QUALIFICATION_URL;
const WEB_BUFFER_GROWTH_LIMIT = 96 * 1024 * 1024;

async function meterProviderReads(endpoint: string) {
  const origin = new URL(endpoint);
  const request = origin.protocol === "https:" ? httpsRequest : httpRequest;
  let verifiedVersionBytes = 0;
  let gate: {
    remaining: number;
    reached: PromiseWithResolvers<void>;
    release: PromiseWithResolvers<void>;
  } | undefined;
  const proxy = createServer((incoming, outgoing) => {
    const url = new URL(incoming.url ?? "/", origin);
    const upstream = request(origin, {
      path: url.pathname + url.search, method: incoming.method, headers: incoming.headers,
    }, async (response) => {
      const status = response.statusCode ?? 502;
      const isVersionRead = incoming.method === "GET" && status === 200 && url.searchParams.has("versionId");
      if (isVersionRead && gate && gate.remaining > 0) {
        const current = gate;
        if (--current.remaining === 0) current.reached.resolve();
        await current.release.promise;
      }
      outgoing.writeHead(status, response.headers);
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          if (isVersionRead) verifiedVersionBytes += chunk.byteLength;
          callback(null, chunk);
        },
      });
      void pipeline(response, meter, outgoing).catch((error: Error) => outgoing.destroy(error));
    });
    void pipeline(incoming, upstream).catch((error: Error) => outgoing.destroy(error));
    outgoing.once("close", () => upstream.destroy());
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  onTestFinished(() => new Promise<void>((resolve, reject) => {
    proxy.close((error) => error ? reject(error) : resolve());
    proxy.closeAllConnections();
  }));
  const address = proxy.address();
  if (!address || typeof address === "string") throw new Error("S3 metering listener is unavailable");
  function holdTwoReads() {
    const current = { remaining: 2, reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    gate = current;
    return {
      reached: current.reached.promise,
      release: () => {
        gate = undefined;
        current.release.resolve();
      },
    };
  }
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    readBytes: () => Promise.resolve(verifiedVersionBytes),
    holdTwoReads,
  };
}

async function supervisorBytes(logFile: string, objectIds: ReadonlySet<string>): Promise<number> {
  const log = await readFile(logFile, "utf8");
  return log.split("\n").reduce((total, line) => {
    if (!line.endsWith("}") || !line.includes('"msg":"runtime-object-read-verified"')) return total;
    const entry = JSON.parse(line) as { objectId: string; observedBytes: number };
    return total + (objectIds.has(entry.objectId) ? entry.observedBytes : 0);
  }, 0);
}

async function configureStorage(endpoint: string) {
  const bucket = `r3-chunked-${randomUUID()}`;
  const region = "us-east-1";
  const credentials = { accessKeyId: "fixture-root", secretAccessKey: "maister-r3-local-fixture-secret" };
  const admin = new S3Client({ endpoint, region, forcePathStyle: true, credentials });
  await admin.send(new CreateBucketCommand({ Bucket: bucket }));
  onTestFinished(async () => {
    const versions = await admin.send(new ListObjectVersionsCommand({ Bucket: bucket }));
    const Objects = [...(versions.Versions ?? []), ...(versions.DeleteMarkers ?? [])]
      .map(({ Key, VersionId }) => ({ Key, VersionId }));
    if (Objects.length) {
      const deleted = await admin.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects } }));
      expect(deleted.Errors ?? []).toEqual([]);
    }
    await admin.send(new DeleteBucketCommand({ Bucket: bucket }));
    admin.destroy();
  });
  await admin.send(new PutBucketVersioningCommand({ Bucket: bucket, VersioningConfiguration: { Status: "Enabled" } }));
  const meter = await meterProviderReads(endpoint);
  const reference = { accessKeyIdEnv: "R3_FIXTURE_S3_ID", secretAccessKeyEnv: "R3_FIXTURE_S3_SECRET" };
  const env = {
    MAISTER_MEDIA_STORAGE_PROFILES: JSON.stringify({ version: 1, profiles: [{
      id: "recordings", backend: "s3", endpoint: meter.endpoint, bucket, region, prefix: "recordings", forcePathStyle: true,
      credentials: { managerRead: reference, managerRetire: reference, supervisorWrite: reference },
    }] }),
    MAISTER_MEDIA_DEFAULT_SHARED_PROFILE: "recordings",
    MAISTER_MEDIA_S3_ALLOW_HTTP_LOCAL: "1",
    R3_FIXTURE_S3_ID: credentials.accessKeyId,
    R3_FIXTURE_S3_SECRET: credentials.secretAccessKey,
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return { env, readBytes: meter.readBytes, holdTwoReads: meter.holdTwoReads, retire: (key: string, versionId: string) => admin.send(new DeleteObjectCommand({
    Bucket: bucket, Key: key, VersionId: versionId,
  })) };
}

it.for(["host-filesystem", "s3"] as const)("QL-MRV-09 IT-EDGE-MRV-01 qualifies seeks and cancellation over %s", { timeout: 180_000 }, async (storage) => {
  if (!recordingFixture) throw new Error("Set MAISTER_R3_LARGE_RECORDING to the finalized WebM fixture");
  if (storage === "s3" && !sharedEndpoint)
    throw new Error("Set MAISTER_R3_S3_QUALIFICATION_URL for the S3 recording case");
  const source = await open(recordingFixture, "r");
  onTestFinished(() => source.close());
  const { size } = await source.stat();
  expect(size).toBeGreaterThan(146 * 1024 * 1024);
  expect(size).toBeLessThanOrEqual(147 * 1024 * 1024);
  vi.stubEnv("MAISTER_CHUNKED_RECORDING_MAX_MIB", String(Math.ceil(size / 1024 / 1024)));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const sharedStore = storage === "s3" && sharedEndpoint ? await configureStorage(sharedEndpoint) : undefined;
  const database = await startMainPostgresTestDb({ databaseName: "r3_recording_chunks" });
  onTestFinished(() => database.stop());
  const db = database.db as unknown as Db;
  const supervisor = await startRealSupervisor({ env: { ...sharedStore?.env, LOG_LEVEL: "debug" } });
  const restore = useRealSupervisorUrl(supervisor.url);
  resetRegistrarStateForTests();
  resetResolverForTests();
  onTestFinished(async () => { restore(); resetResolverForTests(); resetRegistrarStateForTests(); await supervisor.stop(); });
  const transport = defaultTransport();
  const registration = await ensureLocalExecutionHost({ db, transport });
  if (registration.status !== "registered") throw new Error("Recording qualification supervisor did not register");
  primeResolverForTests(registration.host);
  const project = await seedProjectRow(database.db);
  const runId = await seedRun(database.db, { projectId: project.id, runKind: "flow" });
  const userId = randomUUID();
  await db.insert(users).values({ id: userId, email: "large-recording@example.test", accountStatus: "active" });
  await db.insert(projectMembers).values({ id: randomUUID(), projectId: project.id, userId, role: "member" });
  const assignment = await db.transaction((tx) => mintAssignment(tx, {
    runId, hostId: registration.host.id, reason: "launch",
  }));
  const client = await createExecutionHosts({ db, transport }).forAssignment(assignment);
  const chunks: string[] = [];
  const backendObjectIds = new Set<string>();
  let removeSecondChunk: (() => Promise<unknown>) | undefined;
  const hash = createHash("sha256");
  let cursor: string | undefined;
  for (let offset = 0; offset < size; offset += RECORDING_CHUNK_BYTES) {
    const chunk = Buffer.alloc(Math.min(size - offset, RECORDING_CHUNK_BYTES));
    expect((await source.read(chunk, 0, chunk.length, offset)).bytesRead).toBe(chunk.length);
    const sha256 = createHash("sha256").update(chunk).digest("hex");
    hash.update(chunk);
    const name = `segment-${offset}.bin`;
    const intent = await reserveMediaPublication(db, {
      runId, producerScope: "recorded-output", intentKey: name, requestDigest: sha256,
      source: { kind: "named_output", attemptId: randomUUID(), outputName: name, displayName: name },
    });
    backendObjectIds.add(intent.reservedObjectId);
    await publishRuntimeObject({ client, objectId: intent.reservedObjectId, kind: "generated_artifact",
      logicalName: name, mimeType: "application/octet-stream", retentionClass: "run", bytes: chunk });
    for await (const event of transport.streamRuntimeEvents({ afterSequence: cursor, signal: AbortSignal.timeout(5000) })) {
      await ingestRuntimeEvent({ db, executionHostId: registration.host.id, envelope: event });
      cursor = event.sequence;
      await projectCanonicalRuntimeObjects({ db, runId });
      if (event.eventType === "runtime_object.available") break;
    }
    await db.transaction((tx) => bindMediaPublicationSeal(tx, intent, {
      generation: 1, sha256, sizeBytes: BigInt(chunk.length), verifiedMediaType: "application/octet-stream",
    }));
    if (storage === "host-filesystem" && chunks.length === 1) {
      const state = openHostState({ stateDir: supervisor.stateDir, pinnedKey: registration.host.hostKey });
      const file = state.getRuntimeObject(intent.reservedObjectId)?.privatePath;
      state.close();
      if (!file) throw new Error("Qualified object had no sealed file");
      removeSecondChunk = () => rename(file, `${file}.missing`);
    }
    chunks.push(intent.id);
  }
  if (sharedStore) {
    const queued = await db.query.mediaSharedLocations.findMany({ where: eq(mediaSharedLocations.state, "queued") });
    expect(queued).toHaveLength(chunks.length);
    const started = performance.now();
    await reconcileSharedMediaLocations(db);
    const copies = await db.query.mediaSharedLocations.findMany({ where: eq(mediaSharedLocations.state, "available") });
    expect(copies.map(({ publicationId }) => publicationId).sort()).toEqual([...chunks].sort());
    const faultMember = copies.find(({ publicationId }) => publicationId === chunks[1]);
    if (!faultMember?.versionId) throw new Error("No verified shared recording member to remove");
    const { objectId, generation, versionId } = faultMember;
    removeSecondChunk = () => sharedStore.retire(`recordings/v1/${objectId}/${generation}`, versionId);
    process.stderr.write(JSON.stringify({
      event: "recording-shared-copy-drain", members: copies.length, elapsedMs: Math.round(performance.now() - started),
    }) + "\n");
  }
  const declaration = chunkedRecordingDeclaration.parse({ intentKey: "large-capture", name: "large-demo.webm",
    sha256: hash.digest("hex"), chunks });
  await expect(publishChunkedRecording(db, runId, { ...declaration, sha256: "0".repeat(64) },
    authorizeRunMediaReader(runId, userId), AbortSignal.timeout(60000))).rejects.toMatchObject({
    details: { reason: "invalid_media" },
  });
  if (storage === "host-filesystem") {
    const reordered = [0, 2, 1, ...chunks.slice(3).map((_, index) => index + 3)];
    const reorderedHash = createHash("sha256");
    for (const ordinal of reordered) {
      const offset = ordinal * RECORDING_CHUNK_BYTES;
      const bytes = Buffer.alloc(Math.min(size - offset, RECORDING_CHUNK_BYTES));
      expect((await source.read(bytes, 0, bytes.length, offset)).bytesRead).toBe(bytes.length);
      reorderedHash.update(bytes);
    }
    await expect(publishChunkedRecording(db, runId, {
      ...declaration, intentKey: "reordered-capture", chunks: reordered.map((ordinal) => chunks[ordinal]),
      sha256: reorderedHash.digest("hex"),
    }, authorizeRunMediaReader(runId, userId), AbortSignal.timeout(60000))).rejects.toMatchObject({
      message: "The recording is incomplete or has an unsupported codec",
      details: { reason: "invalid_media" },
    });
  }
  const { recording } = await publishChunkedRecording(db, runId, declaration, authorizeRunMediaReader(runId, userId),
    AbortSignal.timeout(60000));
  expect(recording).toMatchObject({ sizeBytes: size, sha256: declaration.sha256 });
  if (storage === "s3") await supervisor.stop();
  const requestRecording = (headers: HeadersInit = {}, original = false, signal?: AbortSignal) => streamChunkedRecording(db,
    new Request("http://localhost/demo.webm", { headers, signal }), runId, recording.id, userId, original);

  const cancelled = new AbortController();
  cancelled.abort();
  await expect(requestRecording({ Range: "bytes=0-127" }, false, cancelled.signal))
    .rejects.toMatchObject({ name: "AbortError" });

  // Hold both ordinary response bodies after verification, as slow downloads do.
  const [downloadObjectId] = backendObjectIds;
  const stalledDownloads: ReadableStream<Uint8Array>[] = [];
  try {
    for (let index = 0; index < 2; index++) {
      const { content } = await openRuntimeObjectContent({ db, runId, objectId: downloadObjectId });
      stalledDownloads.push(content.body);
    }
    const boundary = RECORDING_CHUNK_BYTES;
    const response = await requestRecording({ Range: `bytes=${boundary - 2}-${boundary + 8}` }, false,
      AbortSignal.timeout(5_000));
    expect(response.status).toBe(206);
    const expected = Buffer.alloc(11);
    await source.read(expected, 0, expected.length, boundary - 2);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(expected);
  } finally {
    await Promise.all(stalledDownloads.map((body) => body.cancel()));
  }

  const readBytes = sharedStore?.readBytes ?? (() => supervisorBytes(supervisor.logFile, backendObjectIds));
  const readsBeforeBoundarySeek = await readBytes();
  const started = performance.now();
  const edge = await requestRecording({ Range: `bytes=${RECORDING_CHUNK_BYTES - 2}-${RECORDING_CHUNK_BYTES + 8}` });
  expect(edge.status).toBe(206);
  const expected = Buffer.alloc(11);
  await source.read(expected, 0, expected.length, RECORDING_CHUNK_BYTES - 2);
  expect(Buffer.from(await edge.arrayBuffer())).toEqual(expected);
  const boundarySeekBackendBytes = await readBytes() - readsBeforeBoundarySeek;
  expect(boundarySeekBackendBytes).toBe(2 * RECORDING_CHUNK_BYTES);
  const rangeMs = Math.round(performance.now() - started);
  const readsBeforeSeeks = await readBytes();
  await Promise.all([0.65, 0.23].map(async (fraction) => {
    const offset = Math.floor(size * fraction);
    const response = await requestRecording({ Range: `bytes=${offset}-${offset + 65535}` });
    expect(response.status).toBe(206);
    const comparison = Buffer.alloc(65536);
    await source.read(comparison, 0, comparison.length, offset);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(comparison);
  }));
  const twoSeeksBackendBytes = await readBytes() - readsBeforeSeeks;
  expect(twoSeeksBackendBytes).toBe(2 * RECORDING_CHUNK_BYTES);

  const readsBeforeSlow = await readBytes();
  const baseline = process.memoryUsage().arrayBuffers;
  let peak = baseline;
  const sampleBuffers = () => { peak = Math.max(peak, process.memoryUsage().arrayBuffers); };
  const sampler = setInterval(sampleBuffers, 5);
  const concurrentReads = new AbortController();
  const readers = [];
  try {
    const held = sharedStore?.holdTwoReads();
    const opening = Promise.all([0, 4 * RECORDING_CHUNK_BYTES, 8 * RECORDING_CHUNK_BYTES]
      .map((start) => requestRecording({ Range: `bytes=${start}-` }, false, concurrentReads.signal)));
    try {
      if (held) {
        await Promise.race([held.reached, opening.then(() => {
          throw new Error("Recording responses opened before their first provider reads");
        })]);
        // A normal but slow provider read may exceed the ordinary one-second retry budget.
        await delay(1_250);
      }
    } finally {
      held?.release();
    }
    for (const response of await opening) {
      expect(response.status).toBe(206);
      if (!response.body) throw new Error("Expected a stream for the stalled reader");
      readers.push(response.body.getReader());
    }
    expect((await requestRecording({ Range: "bytes=0-127" })).status).toBe(503);
    const responses = await Promise.all(readers.map((reader) => reader.read()));
    expect(responses.map(({ value }) => value?.byteLength)).toEqual(Array(3).fill(RECORDING_CHUNK_BYTES));
    sampleBuffers();
    // A stalled client that has consumed one slice cannot cause the next backend read.
    await delay(100);
    expect(await readBytes() - readsBeforeSlow).toBe(3 * RECORDING_CHUNK_BYTES);
  } finally {
    clearInterval(sampler);
    concurrentReads.abort();
    await Promise.all(readers.map((reader) => reader.cancel()));
  }
  const concurrentBufferGrowth = peak - baseline;
  expect(concurrentBufferGrowth).toBeLessThan(WEB_BUFFER_GROWTH_LIMIT);
  const openEnded = await requestRecording({ Range: "bytes=1000-" });
  const consumer = openEnded.body!.getReader();
  expect((await consumer.read()).value?.length).toBe(RECORDING_CHUNK_BYTES - 1000);
  await consumer.cancel();
  const suffix = await requestRecording({ Range: "bytes=-128" }, true);
  expect(suffix.status).toBe(206);
  expect(suffix.headers.get("content-disposition")).toContain("attachment");
  expect((await suffix.arrayBuffer()).byteLength).toBe(128);
  expect((await requestRecording({ Range: `bytes=${size}-` })).status).toBe(416);

  type BrowserRead = { range: string | undefined; status?: number; bytes: number; error?: string };
  const browserReads: BrowserRead[] = [];
  const server = createServer(async (incoming, outgoing) => {
    const observed: BrowserRead = { range: incoming.headers.range, bytes: 0 };
    try {
      if (incoming.url !== "/demo.webm") {
        outgoing.writeHead(200, { "Content-Type": "text/html" });
        outgoing.end('<video controls preload="metadata" src="/demo.webm"></video>');
        return;
      }
      const signal = new AbortController();
      outgoing.once("close", () => signal.abort());
      const response = await streamChunkedRecording(db, new Request("http://localhost/demo.webm", {
        signal: signal.signal, headers: incoming.headers.range ? { Range: incoming.headers.range } : {},
      }), runId, recording.id, userId, false);
      observed.status = response.status;
      browserReads.push(observed);
      if (browserReads.length > 8) browserReads.shift();
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      const body = response.body?.getReader();
      if (body) try {
        for (;;) {
          const result = await body.read();
          if (result.done || signal.signal.aborted) break;
          observed.bytes += result.value.byteLength;
          if (!outgoing.write(result.value)) await once(outgoing, "drain", { signal: signal.signal });
        }
      } finally {
        await body.cancel();
      }
      outgoing.end();
    } catch (error) {
      observed.error = error instanceof Error ? error.name : "unknown";
      outgoing.destroy(error as Error);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Large recording listener is unavailable");
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const coldTimes: number[] = [], seekTimes: number[] = [];
  for (let visit = 0; visit < 5; visit++) {
    const page = await browser.newPage();
    const start = performance.now();
    await page.goto(`http://127.0.0.1:${address.port}`);
    const player = page.locator("video");
    await player.evaluate(async (element) => {
      const video = element as HTMLVideoElement;
      video.muted = true;
      await video.play();
    });
    try {
      await expect.poll(
        () => player.evaluate((element) =>
          (element as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames,
        ),
        { timeout: 5_000 },
      ).toBeGreaterThan(0);
      coldTimes.push(Math.round(performance.now() - start));
      await expect.poll(
        () => player.evaluate((element) => (element as HTMLVideoElement).currentTime),
        { timeout: 5_000 },
      ).toBeGreaterThan(0.08);
    } catch (error) {
      const state = await player.evaluate((element) => {
        const video = element as HTMLVideoElement;
        return { ready: video.readyState, network: video.networkState, paused: video.paused, error: video.error?.code };
      });
      process.stderr.write(JSON.stringify({ event: "recording-playback-stalled", storage, browserReads, player: state }) + "\n");
      throw error;
    }
    for (const fraction of [0.8, 0.25, 0.57]) {
      const seek = performance.now();
      await player.evaluate(async (element, value) => {
        const video = element as HTMLVideoElement;
        video.pause();
        const settled = new Promise<void>((resolve) => video.addEventListener("seeked", () => resolve(), { once: true }));
        video.currentTime = video.duration * value;
        await settled;
      }, fraction);
      seekTimes.push(Math.round(performance.now() - seek));
      expect(await player.evaluate((element) => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(1);
    }
    await page.close();
  }
  function summary(timings: number[]) {
    const ordered = timings.sort((a, b) => a - b);
    return { samples: ordered.length, p50: ordered[Math.ceil(ordered.length * 0.50) - 1],
      p95: ordered[Math.ceil(ordered.length * 0.95) - 1] };
  }
  process.stderr.write(JSON.stringify({ sizeBytes: size, chunks: chunks.length, rangeMs, firstFrameMs: summary(coldTimes),
    seekMs: summary(seekTimes), browser: browser.version(), storage, boundarySeekBackendBytes,
    twoSeeksBackendBytes, sampledPeakConcurrentBufferGrowth: concurrentBufferGrowth }) + "\n");
  await browser.close();
  if (!removeSecondChunk) throw new Error("Corruption fixture is unavailable");
  const interrupted = await requestRecording({ Range: `bytes=0-${RECORDING_CHUNK_BYTES + 8}` });
  const accepted = interrupted.body!.getReader();
  expect((await accepted.read()).value?.length).toBe(RECORDING_CHUNK_BYTES);
  await removeSecondChunk();
  await expect(accepted.read()).rejects.toThrow();
  const remaining = await requestRecording({ Range: "bytes=0-31" });
  expect(remaining.status).toBe(206);
  expect((await remaining.arrayBuffer()).byteLength).toBe(32);
  // A missing member at the beginning of a range fails before a success response.
  await expect(requestRecording({ Range: `bytes=${RECORDING_CHUNK_BYTES}-` })).rejects.toMatchObject({
    code: expect.any(String),
  });
  await db.delete(recordingChunks).where(eq(recordingChunks.recordingId, recording.id));
  await expect(requestRecording()).rejects.toMatchObject({ details: { reason: "resource_unavailable" } });
});
