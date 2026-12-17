import "server-only";

import type { RuntimeObjectContentStream } from "./contracts";

import { createHash, randomUUID } from "node:crypto";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pino from "pino";

import {
  MAX_LOGICAL_OBJECT_BYTES,
  MAX_OBJECT_RESPONSE_BYTES,
  objectDigest,
  objectEtag,
  parseObjectContentRange,
  parseObjectDigest,
} from "../../../runtime/object-integrity";

import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "runtime-object-spool" });

const MAX_CONCURRENT_SPOOL_READS = 4;
const MAX_TOTAL_SPOOL_BYTES = 128 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;

type SpoolState = {
  activeSpoolReads: number;
  activeSpoolBytes: number;
};

const SPOOL_STATE_KEY = Symbol.for("maister.runtimeObjectMultiRange.spoolState");
const globalSpoolScope = globalThis as typeof globalThis & {
  [SPOOL_STATE_KEY]?: SpoolState;
};
const spoolState = (globalSpoolScope[SPOOL_STATE_KEY] ??= {
  activeSpoolReads: 0,
  activeSpoolBytes: 0,
});

function acquireSpoolBudget(bytes: number): () => void {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new MaisterError(
      "CONFLICT",
      "Runtime object spool byte count is invalid",
      { details: { reason: "runtime_object_integrity_mismatch" } },
    );
  }
  if (
    spoolState.activeSpoolReads >= MAX_CONCURRENT_SPOOL_READS ||
    spoolState.activeSpoolBytes + bytes > MAX_TOTAL_SPOOL_BYTES
  ) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Runtime object whole-object spool capacity is busy",
      { details: { reason: "runtime_object_read_pressure" } },
    );
  }
  spoolState.activeSpoolReads += 1;
  spoolState.activeSpoolBytes += bytes;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    spoolState.activeSpoolReads = Math.max(0, spoolState.activeSpoolReads - 1);
    spoolState.activeSpoolBytes = Math.max(
      0,
      spoolState.activeSpoolBytes - bytes,
    );
  };
}

export type SpoolFsOps = Readonly<{
  open: (
    path: string,
    flags: string,
    mode: number,
  ) => Promise<FileHandle>;
  unlink: (path: string) => Promise<void>;
}>;

export async function createVerifiedSpoolStream(input: {
  totalBytes: number;
  writeInto: (
    writeChunk: (chunk: Uint8Array) => Promise<void>,
  ) => Promise<{
    contentDigest: string;
    reprDigest: string;
    etag: string;
    contentRange: string | null;
  }>;
  signal?: AbortSignal;
  onClose?: () => void;
  _fs?: SpoolFsOps;
}): Promise<RuntimeObjectContentStream> {
  const releaseBudget = acquireSpoolBudget(input.totalBytes);
  const spoolPath = join(tmpdir(), `maister-obj-read-${randomUUID()}.spool`);
  let handle: FileHandle | undefined;
  let unlinked = false;
  let handedOffToStream = false;
  let removeAbortListener: (() => void) | undefined;

  const tryUnlinkSpool = async (phase: "eager" | "cleanup"): Promise<void> => {
    if (unlinked) return;
    try {
      await (input._fs ? input._fs.unlink(spoolPath) : unlink(spoolPath));
      unlinked = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        unlinked = true;
        return;
      }
      if (phase === "cleanup") {
        log.warn(
          { phase, code: code ?? "unknown" },
          "runtime-object-spool-unlink-failed",
        );
      }
    }
  };

  try {
    handle = await (input._fs
      ? input._fs.open(spoolPath, "wx+", 0o600)
      : open(spoolPath, "wx+", 0o600));
    // Unlink eagerly on POSIX so process crash reclaims the inode; retain
    // `unlinked = false` if unlink fails (e.g. EBUSY) so cleanup retries after close.
    await tryUnlinkSpool("eager");

    let written = 0;
    const writeChunk = async (chunk: Uint8Array): Promise<void> => {
      input.signal?.throwIfAborted();
      if (written + chunk.byteLength > input.totalBytes) {
        throw new MaisterError(
          "CONFLICT",
          "Runtime object assembled byte count exceeded expected length",
          { details: { reason: "runtime_object_integrity_mismatch" } },
        );
      }
      let offset = 0;
      while (offset < chunk.byteLength) {
        const res = await handle!.write(
          chunk,
          offset,
          chunk.byteLength - offset,
          written,
        );
        if (res.bytesWritten <= 0) {
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "Runtime object spool write made no progress",
            { details: { reason: "runtime_object_spool_failed" } },
          );
        }
        offset += res.bytesWritten;
        written += res.bytesWritten;
      }
    };

    const meta = await input.writeInto(writeChunk);
    if (written !== input.totalBytes) {
      throw new MaisterError(
        "CONFLICT",
        "Runtime object assembled byte count differs from expected length",
        { details: { reason: "runtime_object_integrity_mismatch" } },
      );
    }

    input.signal?.throwIfAborted();
    const fh = handle;
    let readOffset = 0;
    let closed = false;
    let closePromise: Promise<void> | undefined;
    let streamController:
      | ReadableStreamDefaultController<Uint8Array>
      | undefined;
    let settledStream = false;
    const abortError = (): MaisterError =>
      new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Runtime object response was cancelled",
        {
          ...(input.signal?.reason instanceof Error
            ? { cause: input.signal.reason }
            : {}),
          details: { reason: "aborted" },
        },
      );
    const errorStream = (
      controller: ReadableStreamDefaultController<Uint8Array>,
      err: unknown,
    ): void => {
      if (settledStream) return;
      settledStream = true;
      try {
        controller.error(err);
      } catch {
        // Stream may already be closed or errored.
      }
    };
    const closeStream = (
      controller: ReadableStreamDefaultController<Uint8Array>,
    ): void => {
      if (settledStream) return;
      settledStream = true;
      try {
        controller.close();
      } catch {
        // Stream may already be closed or errored.
      }
    };
    const closeHandle = (): Promise<void> => {
      if (closed) return closePromise ?? Promise.resolve();
      closed = true;
      removeAbortListener?.();
      removeAbortListener = undefined;
      closePromise = (async () => {
        try {
          await fh.close().catch(() => undefined);
          await tryUnlinkSpool("cleanup");
        } finally {
          releaseBudget();
          input.onClose?.();
        }
      })();

      return closePromise;
    };
    const onAbort = (): void => {
      if (closed) return;
      if (streamController) errorStream(streamController, abortError());
      void closeHandle();
    };

    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          streamController = controller;
        },
        async pull(controller) {
          if (input.signal?.aborted) {
            await closeHandle();
            errorStream(controller, abortError());
            return;
          }
          if (closed || readOffset >= input.totalBytes) {
            await closeHandle();
            closeStream(controller);
            return;
          }
          const toRead = Math.min(
            STREAM_CHUNK_BYTES,
            input.totalBytes - readOffset,
          );
          const buf = Buffer.allocUnsafe(toRead);
          try {
            const { bytesRead } = await fh.read(buf, 0, toRead, readOffset);
            if (input.signal?.aborted || closed) {
              await closeHandle();
              errorStream(controller, abortError());
              return;
            }
            if (bytesRead <= 0) {
              await closeHandle();
              errorStream(
                controller,
                new MaisterError(
                  "CONFLICT",
                  "Runtime object spool ended before expected length",
                  { details: { reason: "runtime_object_integrity_mismatch" } },
                ),
              );
              return;
            }
            readOffset += bytesRead;
            controller.enqueue(
              new Uint8Array(buf.buffer, buf.byteOffset, bytesRead),
            );
            if (readOffset >= input.totalBytes) {
              await closeHandle();
              closeStream(controller);
            }
          } catch (err) {
            await closeHandle();
            errorStream(controller, err);
          }
        },
        async cancel() {
          await closeHandle();
        },
      },
      { highWaterMark: 0 },
    );
    if (input.signal) {
      input.signal.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => {
        input.signal?.removeEventListener("abort", onAbort);
      };
      input.signal.throwIfAborted();
    }
    handedOffToStream = true;
    return {
      body,
      contentLength: input.totalBytes,
      contentRange: meta.contentRange,
      contentDigest: meta.contentDigest,
      reprDigest: meta.reprDigest,
      etag: meta.etag,
    };
  } finally {
    if (!handedOffToStream) {
      removeAbortListener?.();
      removeAbortListener = undefined;
      if (handle) {
        await handle.close().catch(() => undefined);
        await tryUnlinkSpool("cleanup");
      }
      releaseBudget();
    }
  }
}

export async function openVerifiedMultiRangeStream(input: {
  runId: string;
  totalSize: number;
  generation: number;
  sha256: string;
  requestedRange?: { start: number; end?: number };
  openWindow: (range: { start: number; end: number }) => Promise<RuntimeObjectContentStream>;
  recheckAfter?: () => Promise<void>;
  signal?: AbortSignal;
}): Promise<RuntimeObjectContentStream> {
  const { runId, totalSize, generation, sha256, requestedRange, openWindow, recheckAfter, signal } =
    input;
  if (
    !Number.isSafeInteger(totalSize) ||
    totalSize < 0 ||
    totalSize > MAX_LOGICAL_OBJECT_BYTES
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Runtime object size exceeds supported multi-range bounds",
      { details: { reason: "runtime_object_integrity_mismatch", runId } },
    );
  }
  const reqStart = requestedRange?.start ?? 0;
  const reqEnd = requestedRange?.end ?? totalSize - 1;
  if (
    !Number.isSafeInteger(reqStart) ||
    !Number.isSafeInteger(reqEnd) ||
    reqStart < 0 ||
    reqEnd < reqStart ||
    reqEnd >= totalSize
  ) {
    throw new MaisterError("PRECONDITION", "Runtime object range is invalid", {
      details: { reason: "runtime_object_range_invalid", runId },
    });
  }
  const reqLength = reqEnd - reqStart + 1;
  const expectedEtag = objectEtag(generation, sha256);
  const expectedReprDigest = objectDigest(sha256);
  const isFullObject = reqStart === 0 && reqEnd === totalSize - 1;

  return createVerifiedSpoolStream({
    totalBytes: reqLength,
    signal,
    writeInto: async (writeChunk) => {
      const assembledHash = createHash("sha256");
      let cursor = reqStart;

      while (cursor <= reqEnd) {
        signal?.throwIfAborted();
        const windowEnd = Math.min(
          reqEnd,
          cursor + MAX_OBJECT_RESPONSE_BYTES - 1,
        );
        const windowLength = windowEnd - cursor + 1;
        const win = await openWindow({ start: cursor, end: windowEnd });
        const reader = win.body.getReader();
        try {
          const parsedRange = parseObjectContentRange(win.contentRange);
          const expectedWindowSha = parseObjectDigest(win.contentDigest);
          if (
            win.etag !== expectedEtag ||
            win.reprDigest !== expectedReprDigest ||
            win.contentLength !== windowLength ||
            !expectedWindowSha ||
            !parsedRange ||
            parsedRange.start !== cursor ||
            parsedRange.end !== windowEnd ||
            parsedRange.total !== totalSize
          ) {
            throw new MaisterError(
              "CONFLICT",
              "Runtime object window metadata differs from pinned representation",
              { details: { reason: "runtime_object_integrity_mismatch", runId } },
            );
          }
          const windowHash = createHash("sha256");
          let windowReceived = 0;
          for (;;) {
            signal?.throwIfAborted();
            const { value, done } = await reader.read();
            if (done) break;
            windowReceived += value.byteLength;
            if (windowReceived > windowLength) {
              throw new MaisterError(
                "CONFLICT",
                "Runtime object window exceeded its signed length",
                { details: { reason: "runtime_object_integrity_mismatch", runId } },
              );
            }
            windowHash.update(value);
            assembledHash.update(value);
            await writeChunk(value);
          }
          if (
            windowReceived !== windowLength ||
            windowHash.digest("hex") !== expectedWindowSha
          ) {
            throw new MaisterError(
              "CONFLICT",
              "Runtime object window failed integrity verification",
              { details: { reason: "runtime_object_integrity_mismatch", runId } },
            );
          }
        } catch (error) {
          await reader.cancel().catch(() => undefined);
          throw error;
        } finally {
          reader.releaseLock();
        }
        cursor = windowEnd + 1;
      }

      const assembledSha256 = assembledHash.digest("hex");
      if (isFullObject && assembledSha256 !== sha256) {
        throw new MaisterError(
          "CONFLICT",
          "Assembled runtime object failed full SHA-256 verification",
          { details: { reason: "runtime_object_integrity_mismatch", runId } },
        );
      }
      if (recheckAfter) {
        await recheckAfter();
      }
      return {
        contentDigest: objectDigest(assembledSha256),
        reprDigest: expectedReprDigest,
        etag: expectedEtag,
        contentRange: requestedRange
          ? `bytes ${reqStart}-${reqEnd}/${totalSize}`
          : null,
      };
    },
  });
}
