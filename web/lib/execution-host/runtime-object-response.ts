import "server-only";

import type { FileHandle } from "node:fs/promises";
import type { RuntimeObjectContentStream } from "./contracts";

import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, open, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pino from "pino";

import {
  MAX_ACTIVE_OBJECT_READS,
  MAX_OBJECT_RESPONSE_BYTES,
  parseObjectContentRange,
  parseObjectDigest,
  parseObjectEtag,
} from "../../../runtime/object-integrity";

import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "runtime-object-response",
  level: process.env.LOG_LEVEL ?? "info",
});
const BUFFER_BYTES = 64 * 1024;
const RESPONSE_WAIT_MS = 35_000;
type SlotBudget = { used: number; limit: number };
type ResponseReservation = Readonly<{
  releaseVerification: () => void;
  release: () => void;
}>;
const budgetKey = Symbol.for("maister.runtime-object-response-budget.v2");
const processScope = globalThis as typeof globalThis & {
  [budgetKey]?: {
    verification: SlotBudget;
    downloads: SlotBudget;
    recordingChunks: SlotBudget;
    changes: EventEmitter;
  };
};
const budget = (processScope[budgetKey] ??= {
  verification: { used: 0, limit: MAX_ACTIVE_OBJECT_READS },
  downloads: { used: 0, limit: MAX_ACTIVE_OBJECT_READS },
  recordingChunks: { used: 0, limit: MAX_ACTIVE_OBJECT_READS },
  changes: new EventEmitter(),
});

function hasResponseCapacity(delivery: SlotBudget): boolean {
  return (
    budget.verification.used < budget.verification.limit &&
    delivery.used < delivery.limit
  );
}

function reserveSlot(slot: SlotBudget): () => void {
  let released = false;
  slot.used++;
  return () => {
    if (released) return;
    released = true;
    slot.used--;
    budget.changes.emit("released");
  };
}

function reserveResponse(
  delivery: SlotBudget,
  signal?: AbortSignal,
): ResponseReservation {
  if (signal?.aborted) throw responseAbortError();
  if (!hasResponseCapacity(delivery)) {
    log.debug(
      { verifying: budget.verification.used, delivering: delivery.used },
      "runtime-object-response-busy",
    );
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "runtime object response verification is busy; retry the read",
      { details: { reason: "command_in_progress" } },
    );
  }

  const releaseVerification = reserveSlot(budget.verification);
  const releaseDelivery = reserveSlot(delivery);

  return {
    releaseVerification,
    release() {
      releaseVerification();
      releaseDelivery();
    },
  };
}

export function runtimeObjectResponseIntegrityError(): MaisterError {
  return new MaisterError(
    "ACP_PROTOCOL",
    "runtime object response failed integrity verification",
    {
      details: { reason: "runtime_object_integrity_mismatch" },
    },
  );
}

function responseStorageError(): MaisterError {
  return new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "runtime object response storage is unavailable",
    {
      details: { reason: "runtime_storage_unavailable" },
    },
  );
}

function responseAbortError(): MaisterError {
  return new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "runtime object response was cancelled",
    {
      details: { reason: "aborted" },
    },
  );
}

/** Validate peer identity without accepting headers as proof of the body. */
export function assertRuntimeObjectResponseIdentity(
  content: Omit<RuntimeObjectContentStream, "body">,
  range?: { start: number; end?: number },
): void {
  const digest = parseObjectDigest(content.contentDigest);
  const representation = parseObjectDigest(content.reprDigest);
  const identity = parseObjectEtag(content.etag);
  const partial = parseObjectContentRange(content.contentRange);
  const length = content.contentLength;

  if (
    !digest ||
    !representation ||
    !identity ||
    identity.sha256 !== representation ||
    (length !== null &&
      (!Number.isSafeInteger(length) ||
        length < 0 ||
        length > MAX_OBJECT_RESPONSE_BYTES)) ||
    (!range && (content.contentRange !== null || digest !== representation)) ||
    (range &&
      (!partial ||
        partial.start !== range.start ||
        partial.end !== (range.end ?? partial.total - 1) ||
        (length !== null && length !== partial.length)))
  ) {
    throw runtimeObjectResponseIntegrityError();
  }
}

type ReadOptions = { range?: { start: number; end?: number }; signal?: AbortSignal };

async function cancelPeer(content: RuntimeObjectContentStream): Promise<void> {
  try {
    await content.body.cancel();
  } catch {
    log.warn({ reason: "network" }, "peer cancellation failed");
  }
}

/** Reserve the verification slot before opening a host or shared-store response. */
export async function openVerifiedRuntimeObjectResponse(
  openResponse: () => Promise<RuntimeObjectContentStream>,
  opts: ReadOptions,
): Promise<RuntimeObjectContentStream> {
  return openAdmittedResponse(
    openResponse,
    opts,
    reserveResponse(budget.downloads, opts.signal),
  );
}

/** Backpressure for admitted recordings, which wait for a verifier without opening another read. */
export async function openQueuedRuntimeObjectResponse(
  openResponse: () => Promise<RuntimeObjectContentStream>,
  opts: ReadOptions,
): Promise<RuntimeObjectContentStream> {
  const deadline = AbortSignal.timeout(RESPONSE_WAIT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
  try {
    while (!hasResponseCapacity(budget.recordingChunks))
      await once(budget.changes, "released", { signal });
    signal.throwIfAborted();
  } catch (error) {
    if (signal.reason === deadline.reason)
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "runtime object verification capacity did not become available before the deadline",
        { details: { reason: "runtime_object_read_busy" }, cause: error },
      );
    throw responseAbortError();
  }

  return openAdmittedResponse(
    openResponse,
    opts,
    reserveResponse(budget.recordingChunks, signal),
  );
}

async function openAdmittedResponse(
  openResponse: () => Promise<RuntimeObjectContentStream>,
  opts: ReadOptions,
  reservation: ResponseReservation,
): Promise<RuntimeObjectContentStream> {
  let content: RuntimeObjectContentStream;
  try {
    content = await openResponse();
  } catch (error) {
    reservation.release();
    throw error;
  }

  return verifyAdmittedResponse(content, opts, reservation);
}

/** Hash the actual bounded response before handing its exact anonymous descriptor to a caller. */
export async function verifyRuntimeObjectResponse(
  content: RuntimeObjectContentStream,
  opts: ReadOptions = {},
): Promise<RuntimeObjectContentStream> {
  let reservation: ResponseReservation;
  try {
    reservation = reserveResponse(budget.downloads, opts.signal);
  } catch (error) {
    await cancelPeer(content);
    throw error;
  }

  return verifyAdmittedResponse(content, opts, reservation);
}

async function verifyAdmittedResponse(
  content: RuntimeObjectContentStream,
  opts: ReadOptions,
  reservation: ResponseReservation,
): Promise<RuntimeObjectContentStream> {
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    assertRuntimeObjectResponseIdentity(content, opts.range);
    if (opts.signal?.aborted) throw responseAbortError();
    reader = content.body.getReader();
  } catch (error) {
    await cancelPeer(content);
    reservation.release();
    throw error;
  }
  let directory: string | undefined;
  let file: FileHandle | undefined;
  let releasePromise: Promise<void> | undefined;
  let cancelPromise: Promise<void> | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let handedOff = false;
  let sourceFinished = false;
  let receivedBytes = 0;
  let digestMatched: boolean | null = null;
  const cancelSource = (): Promise<void> =>
    (cancelPromise ??= sourceFinished ? Promise.resolve() : reader.cancel());
  const abort = (): void => {
    if (handedOff) {
      controller?.error(responseAbortError());
      void release().catch(() =>
        log.error(
          { reason: "runtime_storage_unavailable" },
          "response cleanup failed",
        ),
      );
    } else {
      // Cancellation resolves a blocked network read; the scan awaits this promise.
      void cancelSource().catch(() =>
        log.warn({ reason: "aborted" }, "peer cancellation failed"),
      );
    }
  };
  const release = (): Promise<void> =>
    (releasePromise ??= (async () => {
      opts.signal?.removeEventListener("abort", abort);
      try {
        try {
          await file?.close();
        } finally {
          if (directory) await rm(directory, { recursive: true, force: true });
        }
      } catch {
        throw responseStorageError();
      } finally {
        reservation.release();
      }
    })());

  opts.signal?.addEventListener("abort", abort, { once: true });
  try {
    directory = await mkdtemp(join(tmpdir(), "maister-object-response-"));
    const path = join(directory, "response");

    file = await open(path, "wx+", 0o600);
    await unlink(path);
    await rm(directory, { recursive: true });
    directory = undefined;
    const hash = createHash("sha256");
    const rangeLength = parseObjectContentRange(content.contentRange)?.length;
    const expectedLength = content.contentLength ?? rangeLength;

    while (true) {
      if (opts.signal?.aborted) throw responseAbortError();
      const next = await reader.read();

      if (opts.signal?.aborted) throw responseAbortError();
      if (next.done) break;
      if (!(next.value instanceof Uint8Array))
        throw runtimeObjectResponseIntegrityError();
      receivedBytes += next.value.byteLength;
      if (
        receivedBytes > MAX_OBJECT_RESPONSE_BYTES ||
        (expectedLength !== undefined && receivedBytes > expectedLength)
      ) {
        throw runtimeObjectResponseIntegrityError();
      }
      hash.update(next.value);
      await file.writeFile(next.value);
    }
    digestMatched =
      hash.digest("hex") === parseObjectDigest(content.contentDigest);

    if (
      !digestMatched ||
      (expectedLength !== undefined && receivedBytes !== expectedLength)
    ) {
      throw runtimeObjectResponseIntegrityError();
    }
    sourceFinished = true;
    reader.releaseLock();
    // Slow clients hold only the delivery spool after the upstream bytes are verified.
    reservation.releaseVerification();
    const verifiedFile = file;
    let offset = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        start(stream) {
          controller = stream;
        },
        async pull(stream) {
          try {
            if (opts.signal?.aborted) throw responseAbortError();
            const bytes = new Uint8Array(
              Math.min(BUFFER_BYTES, receivedBytes - offset),
            );
            const { bytesRead } = await verifiedFile.read(
              bytes,
              0,
              bytes.length,
              offset,
            );

            if (bytesRead !== bytes.length) throw responseStorageError();
            offset += bytesRead;
            if (bytesRead > 0) stream.enqueue(bytes);
            if (offset === receivedBytes) {
              await release();
              stream.close();
            }
          } catch (error) {
            try {
              await release();
            } finally {
              stream.error(
                error instanceof MaisterError ? error : responseStorageError(),
              );
            }
          }
        },
        async cancel() {
          await release();
        },
      },
      { highWaterMark: 0 },
    );

    handedOff = true;
    log.debug(
      {
        receivedBytes,
        range: content.contentRange,
        generation: parseObjectEtag(content.etag)?.generation,
        digestMatched,
      },
      "runtime object response verified",
    );

    return { ...content, body, contentLength: receivedBytes };
  } catch (error) {
    try {
      await cancelSource();
    } catch {
      log.warn({ reason: "network" }, "peer cancellation failed");
    } finally {
      if (!sourceFinished) reader.releaseLock();
      await release();
    }
    const failure =
      error instanceof MaisterError ? error : responseStorageError();

    log.warn(
      {
        receivedBytes,
        expectedBytes: content.contentLength,
        range: content.contentRange,
        generation: parseObjectEtag(content.etag)?.generation,
        digestMatched,
        reason: failure.details?.reason,
      },
      "runtime object response refused",
    );
    throw failure;
  }
}
