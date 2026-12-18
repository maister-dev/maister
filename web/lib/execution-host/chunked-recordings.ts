import "server-only";

import type { Db, ExecutionDbTransaction } from "./db";

import { createHash, randomUUID } from "node:crypto";

import { and, asc, eq, inArray } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { objectDigest, objectEtag } from "../../../runtime/object-integrity";
import { InvalidRecording, RECORDING_CHUNK_BYTES, RECORDING_PILOT_MAX_BYTES, validateLargeWebm } from "../../../runtime/recording-media";
import { streamAbortSignal } from "@/lib/api/stream-abort-signal";
import { chunkedRecordings, executionRuntimeObjects, mediaPublications, recordingChunks } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";

import { recordingRange } from "./recording-representation";
import { retryBusyRuntimeObjectRead } from "./runtime-object-content";
import { readQueuedRuntimeObjectContent } from "./runtime-objects";

const log = pino({ name: "chunked-recordings", level: process.env.LOG_LEVEL ?? "info" });
const MAX_STREAMS = 3;
const MAX_QUALIFIED_BYTES = 147 * 1024 * 1024;
let activeStreams = 0;
let assembling = false;
export const chunkedRecordingDeclaration = z.strictObject({
  intentKey: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u),
  name: z.string().regex(/^[^\u0000-\u001f\u007f/\\]{1,160}\.webm$/iu),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  chunks: z.array(z.guid()).min(3).max(63).refine((ids) => new Set(ids).size === ids.length),
});

type Declaration = z.infer<typeof chunkedRecordingDeclaration>;
type Recording = typeof chunkedRecordings.$inferSelect;
type Seal = Pick<typeof recordingChunks.$inferSelect, "ordinal" | "publicationId" | "generation" | "sha256" | "sizeBytes">;
type Chunk = Seal & { objectId: string };

function unavailable(): never {
  throw new MaisterError("PRECONDITION", "Recording unavailable", { details: { reason: "resource_unavailable" } });
}

function invalid(reason: string): never {
  throw new MaisterError("PRECONDITION", reason, { details: { reason: "invalid_media" } });
}

function maxBytes(): number {
  const selected = process.env.MAISTER_CHUNKED_RECORDING_MAX_MIB;
  const limit = selected ? Number(selected) * 1024 * 1024 : 25 * 1024 * 1024;
  if (limit % (1024 * 1024) !== 0 || limit <= RECORDING_PILOT_MAX_BYTES || limit > MAX_QUALIFIED_BYTES)
    throw new MaisterError("CONFIG", "Chunked recording cap must be between 9 and 147 MiB");
  return limit;
}

function digestManifest(chunks: readonly Seal[]) {
  return contentDigest({
    algorithm: "sha256-v1", chunkBytes: RECORDING_CHUNK_BYTES,
    chunks: chunks.map(({ ordinal, publicationId, generation, sha256, sizeBytes }) =>
      ({ ordinal, publicationId, generation, sha256, sizeBytes })),
  });
}

async function declaredChunks(tx: Db, runId: string, ids: readonly string[]): Promise<Chunk[]> {
  const records = await tx.select({ publication: mediaPublications, object: executionRuntimeObjects })
    .from(mediaPublications).innerJoin(executionRuntimeObjects, and(
      eq(executionRuntimeObjects.id, mediaPublications.objectId), eq(executionRuntimeObjects.runId, runId),
      eq(executionRuntimeObjects.generation, mediaPublications.generation), eq(executionRuntimeObjects.sha256, mediaPublications.sha256),
      eq(executionRuntimeObjects.sizeBytes, mediaPublications.sizeBytes), eq(executionRuntimeObjects.state, "available"),
    )).where(and(eq(mediaPublications.runId, runId), eq(mediaPublications.sourceKind, "named_output"),
      eq(mediaPublications.state, "available"), inArray(mediaPublications.id, [...ids])))
    .orderBy(asc(executionRuntimeObjects.id)).for("share");
  const byId = new Map(records.map((row) => [row.publication.id, row]));
  return ids.map((id, ordinal) => {
    const row = byId.get(id);
    if (!row?.object.sha256 || row.object.sizeBytes === null || row.object.sizeBytes < 1n ||
        row.object.sizeBytes > BigInt(RECORDING_CHUNK_BYTES) ||
        (ordinal < ids.length - 1 && row.object.sizeBytes !== BigInt(RECORDING_CHUNK_BYTES)))
      return unavailable();
    return { ordinal, publicationId: id, generation: row.object.generation, sha256: row.object.sha256,
      sizeBytes: Number(row.object.sizeBytes), objectId: row.object.id };
  });
}

async function readChunk(db: Db, runId: string, chunk: Chunk, signal: AbortSignal) {
  const { objectId } = chunk;
  const { object, content } = await retryBusyRuntimeObjectRead(
    () => readQueuedRuntimeObjectContent({ db, runId, objectId, signal }),
    { runId, objectId },
    signal,
  );
  if (object.generation !== chunk.generation || object.sha256 !== chunk.sha256 ||
      content.bytes.length !== chunk.sizeBytes) return invalid("An admitted recording chunk failed integrity verification");
  return content.bytes;
}

export async function publishChunkedRecording(
  db: Db, runId: string, declaration: Declaration, recheck: (tx: ExecutionDbTransaction) => Promise<void>, signal: AbortSignal,
) {
  if (assembling) throw new MaisterError("CONFLICT", "The recording assembly budget is occupied");
  assembling = true;
  try {
    const selected = () => db.transaction(async (tx) => {
      await recheck(tx);
      return declaredChunks(tx, runId, declaration.chunks);
    });
    const chunks = await selected();
    const manifestDigest = digestManifest(chunks);
    const sizeBytes = chunks.reduce((total, chunk) => total + chunk.sizeBytes, 0);
    if (sizeBytes <= RECORDING_PILOT_MAX_BYTES || sizeBytes > maxBytes())
      return invalid("Recording exceeds the configured chunked media profile");
    const hash = createHash("sha256");
    try {
      await validateLargeWebm(sizeBytes, async (ordinal) => {
        const chunk = chunks[ordinal];
        if (!chunk) return invalid("An admitted recording member is unavailable");
        const bytes = await readChunk(db, runId, chunk, signal);
        hash.update(bytes);
        return bytes;
      });
    } catch (error) {
      if (!(error instanceof InvalidRecording)) throw error;
      log.warn({ runId, chunks: chunks.length, sizeBytes, reason: "invalid_container" }, "chunked-recording-refused");
      return invalid(error.message);
    }
    if (hash.digest("hex") !== declaration.sha256)
      return invalid("Recording does not match the declared complete SHA-256");
    return db.transaction(async (tx) => {
      await recheck(tx);
      if (digestManifest(await declaredChunks(tx, runId, declaration.chunks)) !== manifestDigest)
        return invalid("A recording member changed before publication");
      const [recording] = await tx.insert(chunkedRecordings).values({
        id: randomUUID(), runId, sizeBytes, manifestDigest, sha256: declaration.sha256,
        name: declaration.name, intentKey: declaration.intentKey,
      }).onConflictDoNothing().returning();
      if (recording) {
        await tx.insert(recordingChunks).values(chunks.map(({ objectId: _object, ...seal }) => ({
          ...seal, runId, recordingId: recording.id,
        })));
        log.info({ recordingId: recording.id, chunks: chunks.length, sizeBytes }, "chunked-recording-sealed");
        return { recording, replayed: false };
      }
      const [old] = await tx.select().from(chunkedRecordings).where(and(eq(chunkedRecordings.runId, runId),
        eq(chunkedRecordings.intentKey, declaration.intentKey)));
      if (!old || old.sha256 !== declaration.sha256 || old.name !== declaration.name || old.manifestDigest !== manifestDigest)
        throw new MaisterError("CONFLICT", "Recording intent conflicts with the sealed manifest");
      return { recording: old, replayed: true };
    });
  } finally {
    assembling = false;
  }
}

async function authorizedRecording(db: Db, runId: string, recordingId: string, userId: string) {
  return db.transaction(async (tx) => {
    await authorizeRunMediaReader(runId, userId)(tx);
    const [recording] = await tx.select().from(chunkedRecordings).where(and(eq(chunkedRecordings.runId, runId),
      eq(chunkedRecordings.id, recordingId)));
    if (!recording) return unavailable();
    const chunks = await tx.select().from(recordingChunks).where(eq(recordingChunks.recordingId, recordingId))
      .orderBy(asc(recordingChunks.ordinal));
    if (digestManifest(chunks) !== recording.manifestDigest) return unavailable();
    const current = await declaredChunks(tx, runId, chunks.map(({ publicationId }) => publicationId));
    if (digestManifest(current) !== recording.manifestDigest) return unavailable();
    return { recording, chunks: current };
  });
}

function headerFields(recording: Recording): Headers {
  return new Headers({
    "Content-Type": "video/webm", "Accept-Ranges": "bytes", "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff", Vary: "Cookie, Authorization",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    ETag: objectEtag(recording.generation, recording.sha256), "Repr-Digest": objectDigest(recording.sha256),
  });
}

function retryRecording(): Response {
  return new Response(null, { status: 503, headers: { "Retry-After": "1", "Cache-Control": "private, no-store" } });
}

export async function streamChunkedRecording(db: Db, request: Request, runId: string, recordingId: string, userId: string, original: boolean) {
  const { recording, chunks } = await authorizedRecording(db, runId, recordingId, userId);
  const headers = headerFields(recording);
  if (original) headers.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(recording.name).replace(/'/g, "%27")}`);
  const range = request.headers.get("range");
  const validator = request.headers.get("if-range");
  const partial = Boolean(range && (!validator || validator === headers.get("etag")));
  const first = partial && range ? recordingRange(range, recording.sizeBytes) : { start: 0, end: recording.sizeBytes - 1 };
  if (!first) {
    headers.set("Content-Range", `bytes */${recording.sizeBytes}`);
    return new Response(null, { status: 416, headers });
  }
  const { start, end } = first;
  const size = end - start + 1;
  headers.set("Content-Length", String(size));
  if (partial) headers.set("Content-Range", `bytes ${start}-${end}/${recording.sizeBytes}`);
  if (request.method === "HEAD") return new Response(null, { status: partial ? 206 : 200, headers });
  // The request may have disconnected during the authorization query. An
  // already-aborted signal will not notify a listener registered below.
  request.signal.throwIfAborted();
  if (activeStreams >= MAX_STREAMS) return retryRecording();
  activeStreams++;
  const abort = new AbortController();
  const signal = streamAbortSignal(abort.signal, request.signal);
  let position = Math.floor(start / RECORDING_CHUNK_BYTES);
  const stopPosition = Math.floor(end / RECORDING_CHUNK_BYTES);
  let verified = 0;
  let released = false;
  let pulling = true;
  let initial: Uint8Array | undefined;
  const release = () => {
    if (released || pulling) return;
    released = true;
    initial = undefined;
    signal.removeEventListener("abort", release);
    activeStreams--;
    log.debug({ recordingId, requestedBytes: size, verifiedBytes: verified, activeStreams }, "chunked-recording-stream-closed");
  };
  signal.addEventListener("abort", release, { once: true });
  const authorize = () => db.transaction(authorizeRunMediaReader(runId, userId));
  const readMember = () => {
    const chunk = chunks[position];
    if (!chunk) return invalid("An admitted recording member is unavailable");
    return readChunk(db, runId, chunk, signal);
  };

  try {
    // A busy or unavailable first member must not commit successful range headers.
    initial = await readMember();
    await authorize();
    signal.throwIfAborted();
  } catch (error) {
    pulling = false;
    release();
    if (!signal.aborted && isMaisterError(error) && error.details?.reason === "runtime_object_read_busy") {
      log.debug({ recordingId, reason: error.details.reason }, "chunked-recording-admission-deferred");
      return retryRecording();
    }
    throw error;
  }
  pulling = false;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      pulling = true;
      let finished = false;
      try {
        signal.throwIfAborted();
        const offset = position * RECORDING_CHUNK_BYTES;
        const bytes = initial ?? await readMember();
        initial = undefined;
        await authorize();
        signal.throwIfAborted();
        verified += bytes.length;
        controller.enqueue(bytes.subarray(Math.max(0, start - offset), Math.min(bytes.length, end - offset + 1)));
        if (position++ >= stopPosition) {
          controller.close();
          finished = true;
        }
      } catch (error) {
        controller.error(error);
        finished = true;
      } finally {
        pulling = false;
        if (finished || signal.aborted) release();
      }
    },
    cancel() { abort.abort(); release(); },
  }, { highWaterMark: 0 });
  return new Response(stream, { status: partial ? 206 : 200, headers });
}
