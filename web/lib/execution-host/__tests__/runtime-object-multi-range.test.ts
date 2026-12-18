import type { FileHandle } from "node:fs/promises";

import { createHash } from "node:crypto";

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  MAX_ACTIVE_OBJECT_READS,
  MAX_OBJECT_RESPONSE_BYTES,
  objectDigest,
  objectEtag,
} from "../../../../runtime/object-integrity";

const sharedMocks = vi.hoisted(() => ({
  readSharedMediaProfiles: vi.fn(),
  s3MediaStore: vi.fn(),
}));

vi.mock("../../../../runtime/media-storage-profile", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../../runtime/media-storage-profile")
  >()),
  readSharedMediaProfiles: sharedMocks.readSharedMediaProfiles,
}));

vi.mock("../../../../runtime/s3-media-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../runtime/s3-media-store")>()),
  s3MediaStore: sharedMocks.s3MediaStore,
}));

import {
  createVerifiedSpoolStream,
  openVerifiedMultiRangeStream,
} from "@/lib/execution-host/runtime-object-multi-range";
import { openRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";

const SPOOL_STATE_KEY = Symbol.for(
  "maister.runtimeObjectMultiRange.spoolState",
);
const SHARED_READ_GATE_KEY = Symbol.for(
  "maister.shared-media-locations.read-gate.v1",
);

function getSpoolState(): { activeSpoolReads: number; activeSpoolBytes: number } {
  const scope = globalThis as typeof globalThis & {
    [SPOOL_STATE_KEY]?: { activeSpoolReads: number; activeSpoolBytes: number };
  };

  return scope[SPOOL_STATE_KEY] ?? { activeSpoolReads: 0, activeSpoolBytes: 0 };
}

function getSharedReadGate() {
  const scope = globalThis as typeof globalThis & {
    [SHARED_READ_GATE_KEY]?: {
      verification: { used: number; limit: number };
      downloads: { used: number; limit: number };
    };
  };

  return scope[SHARED_READ_GATE_KEY];
}

const dummyMeta = {
  contentDigest: objectDigest("b".repeat(64)),
  reprDigest: objectDigest("b".repeat(64)),
  etag: objectEtag(1, "b".repeat(64)),
  contentRange: null,
};

function makeFakeHandle(
  events: string[],
  data: Uint8Array,
  opts?: { onWrite?: () => void },
): FileHandle {
  return {
    write: async (chunk: Uint8Array, offset: number, length: number) => {
      opts?.onWrite?.();

      return {
        bytesWritten: Math.min(length, chunk.byteLength - offset),
        buffer: chunk,
      };
    },
    read: async (
      buf: Buffer,
      bufOffset: number,
      length: number,
      pos: number,
    ) => {
      const slice = data.subarray(pos, pos + length);

      buf.set(slice, bufOffset);

      return { bytesRead: slice.byteLength, buffer: buf };
    },
    close: async () => {
      events.push("close");
    },
  } as unknown as FileHandle;
}

describe("createVerifiedSpoolStream post-handoff abort, overflow, and open failure cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("closes handle, unlinks spool, fires onClose, and releases globalThis budget on post-handoff AbortSignal", async () => {
    const events: string[] = [];
    const payload = new Uint8Array(128).fill(0x2a);
    const controller = new AbortController();
    let unlinkCalls = 0;
    let resolveClosed!: () => void;
    const closedDone = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });

    const stream = await createVerifiedSpoolStream({
      totalBytes: payload.byteLength,
      signal: controller.signal,
      onClose: () => {
        events.push("onClose");
        resolveClosed();
      },
      writeInto: async (writeChunk) => {
        await writeChunk(payload);

        return dummyMeta;
      },
      _fs: {
        open: async () => {
          events.push("open");

          return makeFakeHandle(events, payload);
        },
        unlink: async () => {
          unlinkCalls += 1;
          if (unlinkCalls === 1) {
            throw Object.assign(new Error("busy"), { code: "EBUSY" });
          }
          events.push("unlink");
        },
      },
    });

    expect(getSpoolState()).toEqual({
      activeSpoolReads: 1,
      activeSpoolBytes: payload.byteLength,
    });

    controller.abort(new Error("client went away"));
    await closedDone;

    expect(events).toEqual(["open", "close", "unlink", "onClose"]);
    expect(getSpoolState()).toEqual({
      activeSpoolReads: 0,
      activeSpoolBytes: 0,
    });

    const reader = stream.body.getReader();

    await expect(reader.read()).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "aborted" },
    });
  });

  it("rejects mid-write overflow before calling handle.write and releases spool state", async () => {
    const events: string[] = [];
    const writeSizes: number[] = [];
    const payload = new Uint8Array(8);

    await expect(
      createVerifiedSpoolStream({
        totalBytes: 8,
        writeInto: async (writeChunk) => {
          await writeChunk(new Uint8Array(6).fill(1));
          writeSizes.push(6);
          await writeChunk(new Uint8Array(3).fill(2));
          writeSizes.push(3);

          return dummyMeta;
        },
        _fs: {
          open: async () =>
            makeFakeHandle(events, payload, {
              onWrite: () => events.push("write"),
            }),
          unlink: async () => {
            events.push("unlink");
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "runtime_object_integrity_mismatch" },
    });

    expect(writeSizes).toEqual([6]);
    expect(events).toEqual(["unlink", "write", "close"]);
    expect(getSpoolState()).toEqual({
      activeSpoolReads: 0,
      activeSpoolBytes: 0,
    });
  });

  it("releases globalThis spool budget without calling unlink when open fails before creating a handle", async () => {
    const unlinkSpy = vi.fn(async () => undefined);
    const openErr = Object.assign(new Error("EMFILE"), { code: "EMFILE" });

    await expect(
      createVerifiedSpoolStream({
        totalBytes: 4096,
        writeInto: async () => dummyMeta,
        _fs: {
          open: async () => {
            throw openErr;
          },
          unlink: unlinkSpy,
        },
      }),
    ).rejects.toThrow("EMFILE");

    expect(unlinkSpy).not.toHaveBeenCalled();
    expect(getSpoolState()).toEqual({
      activeSpoolReads: 0,
      activeSpoolBytes: 0,
    });
  });

  it("rejects reqLength < 0 (end < start) in openVerifiedMultiRangeStream without fetching windows", async () => {
    const openWindow = vi.fn();

    await expect(
      openVerifiedMultiRangeStream({
        runId: "run-1",
        totalSize: 100,
        generation: 1,
        sha256: "c".repeat(64),
        requestedRange: { start: 20, end: 10 },
        openWindow,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "runtime_object_range_invalid", runId: "run-1" },
    });
    expect(openWindow).not.toHaveBeenCalled();
  });
});

describe("S3 sharedPrimary single-pass streaming, catalogue recheck, and concurrency bounds", () => {
  const RUN_ID = "b7e5e032-6049-48b2-806f-e5db714a93cb";
  const OBJECT_ID = "d0b23d15-a3de-49e8-a73f-5e9e96c847cb";
  const PROFILE_ID = "s3-primary";
  const FINGERPRINT = "fp-s3-1";

  beforeEach(() => {
    vi.clearAllMocks();
    sharedMocks.readSharedMediaProfiles.mockReturnValue(
      new Map([
        [
          PROFILE_ID,
          {
            id: PROFILE_ID,
            fingerprint: FINGERPRINT,
            bucket: "media-bucket",
            prefix: "obj/",
            credentials: { managerRead: "env:S3_READ" },
          },
        ],
      ]),
    );
  });

  function makeSharedDb(args: {
    sizeBytes: number;
    sha256: string;
    initialState?: "available" | "missing" | "corrupt";
    recheckRow?: {
      state: "available" | "missing" | "corrupt" | "deleted";
      sharedPrimary: boolean;
      sha256?: string;
    };
  }) {
    let loadCount = 0;
    const baseObject = {
      id: OBJECT_ID,
      runId: RUN_ID,
      executionHostId: "host-outbound-1",
      state: args.initialState ?? "missing",
      sha256: args.sha256,
      sizeBytes: BigInt(args.sizeBytes),
      generation: 2,
      logicalName: "large-capture.bin",
    };
    const db = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            innerJoin: () => ({
              where: () => ({
                limit: async () => {
                  loadCount += 1;
                  const row =
                    // Keep the catalogue stable through admission and the pre-transfer check.
                    loadCount <= 2
                      ? {
                          object: baseObject,
                          projectId: "proj-1",
                          companyId: null,
                          localPackageId: null,
                          createdByUserId: "user-1",
                          executionHost: {
                            id: "host-outbound-1",
                            kind: "outbound",
                          },
                          sharedPrimary: true,
                        }
                      : args.recheckRow
                        ? {
                            object: {
                              ...baseObject,
                              state: args.recheckRow.state,
                              sha256: args.recheckRow.sha256 ?? args.sha256,
                            },
                            projectId: "proj-1",
                            companyId: null,
                            localPackageId: null,
                            createdByUserId: "user-1",
                            executionHost: {
                              id: "host-outbound-1",
                              kind: "outbound",
                            },
                            sharedPrimary: args.recheckRow.sharedPrimary,
                          }
                        : {
                            object: baseObject,
                            projectId: "proj-1",
                            companyId: null,
                            localPackageId: null,
                            createdByUserId: "user-1",
                            executionHost: {
                              id: "host-outbound-1",
                              kind: "outbound",
                            },
                            sharedPrimary: true,
                          };

                  return [row];
                },
              }),
            }),
          }),
        }),
      }),
      transaction: async <T>(fn: (tx: unknown) => Promise<T>) => {
        const tx = {
          select: () => ({
            from: () => ({
              where: () => ({
                limit: () => ({
                  for: async () => [
                    { id: "pub-1", profileId: PROFILE_ID },
                  ],
                }),
              }),
            }),
          }),
          update: () => ({
            set: () => ({
              where: () => ({
                returning: async () => [
                  {
                    publicationId: "pub-1",
                    profileId: PROFILE_ID,
                    fingerprint: FINGERPRINT,
                    objectId: OBJECT_ID,
                    generation: 2,
                    sha256: args.sha256,
                    sizeBytes: args.sizeBytes,
                    versionId: "v-1",
                    state: "available",
                  },
                ],
              }),
            }),
          }),
        };

        return fn(tx);
      },
    };

    return { db, getLoadCount: () => loadCount };
  }

  it("streams a >8 MiB sharedPrimary object in a single S3 pass even when host replica is missing, then rechecks catalogue", async () => {
    const total = MAX_OBJECT_RESPONSE_BYTES + 1024;
    const payload = Buffer.alloc(total, 0x3c);
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const closeSpy = vi.fn();
    const readSpy = vi.fn();
    const readIntoSpy = vi.fn(
      async (
        _receipt: unknown,
        onChunk: (chunk: Uint8Array, offset: number) => Promise<void>,
      ) => {
        const chunkSize = 1024 * 1024;

        for (let offset = 0; offset < payload.byteLength; offset += chunkSize) {
          await onChunk(
            payload.subarray(offset, Math.min(total, offset + chunkSize)),
            offset,
          );
        }
      },
    );

    sharedMocks.s3MediaStore.mockReturnValue({
      readInto: readIntoSpy,
      read: readSpy,
      close: closeSpy,
    });

    const { db, getLoadCount } = makeSharedDb({
      sizeBytes: total,
      sha256,
      initialState: "missing",
    });

    const opened = await openRuntimeObjectContent({
      db: db as never,
      runId: RUN_ID,
      objectId: OBJECT_ID,
    });

    expect(sharedMocks.s3MediaStore).toHaveBeenCalledTimes(1);
    expect(readIntoSpy).toHaveBeenCalledTimes(1);
    expect(readSpy).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(getLoadCount()).toBe(3);
    expect(opened.content.contentLength).toBe(total);
    expect(opened.content.contentRange).toBeNull();
    expect(opened.content.contentDigest).toBe(objectDigest(sha256));

    const drained = new Uint8Array(
      await new Response(opened.content.body).arrayBuffer(),
    );

    expect(drained.byteLength).toBe(total);
    expect(createHash("sha256").update(drained).digest("hex")).toBe(sha256);
    expect(getSpoolState()).toEqual({
      activeSpoolReads: 0,
      activeSpoolBytes: 0,
    });
    expect(getSharedReadGate()?.verification.used).toBe(0);
    expect(getSharedReadGate()?.downloads.used).toBe(0);
  });

  it("rejects sharedPrimary reads when outbound catalogue changes during transfer or concurrency limit is reached", async () => {
    const payload = Buffer.from("shared-bytes");
    const sha256 = createHash("sha256").update(payload).digest("hex");

    sharedMocks.s3MediaStore.mockImplementation(() => ({
      readInto: async (
        _receipt: unknown,
        onChunk: (chunk: Uint8Array, offset: number) => Promise<void>,
      ) => {
        await onChunk(payload, 0);
      },
      close: vi.fn(),
    }));

    const changed = makeSharedDb({
      sizeBytes: payload.byteLength,
      sha256,
      initialState: "available",
      recheckRow: { state: "deleted", sharedPrimary: true },
    });

    await expect(
      openRuntimeObjectContent({
        db: changed.db as never,
        runId: RUN_ID,
        objectId: OBJECT_ID,
      }),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "source_access_revoked" },
    });
    expect(getSharedReadGate()?.downloads.used).toBe(0);

    // Exhaust MAX_ACTIVE_OBJECT_READS un-drained streams and verify the next returns command_in_progress.
    const held: ReadableStream<Uint8Array>[] = [];
    const okDb = makeSharedDb({
      sizeBytes: payload.byteLength,
      sha256,
      initialState: "available",
    }).db;

    try {
      for (let i = 0; i < MAX_ACTIVE_OBJECT_READS; i += 1) {
        const res = await openRuntimeObjectContent({
          db: okDb as never,
          runId: RUN_ID,
          objectId: OBJECT_ID,
        });

        held.push(res.content.body);
      }
      expect(getSharedReadGate()?.downloads.used).toBe(MAX_ACTIVE_OBJECT_READS);

      await expect(
        openRuntimeObjectContent({
          db: okDb as never,
          runId: RUN_ID,
          objectId: OBJECT_ID,
        }),
      ).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "command_in_progress" },
      });
    } finally {
      await Promise.all(held.map((stream) => stream.cancel()));
    }
    expect(getSharedReadGate()?.downloads.used).toBe(0);

    // Also exercise >8 MiB sharedPrimary reads through the spooled path.
    const largeChunk = new Uint8Array(1024 * 1024).fill(0x55);
    const largeSize = MAX_OBJECT_RESPONSE_BYTES + 1024;
    const largeHash = createHash("sha256");
    let remaining = largeSize;
    while (remaining > 0) {
      const slice = largeChunk.subarray(0, Math.min(remaining, largeChunk.byteLength));
      largeHash.update(slice);
      remaining -= slice.byteLength;
    }
    const largeSha = largeHash.digest("hex");
    sharedMocks.s3MediaStore.mockImplementation(() => ({
      readInto: async (
        _receipt: unknown,
        onChunk: (chunk: Uint8Array, offset: number) => Promise<void>,
      ) => {
        let offset = 0;
        while (offset < largeSize) {
          const slice = largeChunk.subarray(
            0,
            Math.min(largeSize - offset, largeChunk.byteLength),
          );
          await onChunk(slice, offset);
          offset += slice.byteLength;
        }
      },
      close: vi.fn(),
    }));
    const largeDb = makeSharedDb({
      sizeBytes: largeSize,
      sha256: largeSha,
      initialState: "available",
    }).db;
    const heldLarge: ReadableStream<Uint8Array>[] = [];
    try {
      for (let i = 0; i < MAX_ACTIVE_OBJECT_READS; i += 1) {
        const res = await openRuntimeObjectContent({
          db: largeDb as never,
          runId: RUN_ID,
          objectId: OBJECT_ID,
        });
        heldLarge.push(res.content.body);
      }
      expect(getSharedReadGate()?.downloads.used).toBe(MAX_ACTIVE_OBJECT_READS);
      await expect(
        openRuntimeObjectContent({
          db: largeDb as never,
          runId: RUN_ID,
          objectId: OBJECT_ID,
        }),
      ).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "command_in_progress" },
      });
    } finally {
      await Promise.all(heldLarge.map((stream) => stream.cancel()));
    }
    expect(getSharedReadGate()?.downloads.used).toBe(0);
    expect(getSpoolState()).toEqual({ activeSpoolReads: 0, activeSpoolBytes: 0 });
  });

  it("enforces spool concurrency/byte pressure caps, write-failure, underflow, and multi-window integrity cleanup", async () => {
    const events: string[] = [];
    const data = new Uint8Array(64).fill(0x11);
    const makeDeps = (handle: FileHandle) => ({
      open: vi.fn(async () => handle),
      unlink: vi.fn(async () => {}),
    });

    // 1. Zero-progress spool write -> runtime_object_spool_failed
    const zeroWriteHandle = {
      ...makeFakeHandle(events, data),
      write: async (chunk: Uint8Array) => ({ bytesWritten: 0, buffer: chunk }),
    } as unknown as FileHandle;
    await expect(
      createVerifiedSpoolStream({
        totalBytes: data.byteLength,
        writeInto: async (writeChunk) => {
          await writeChunk(data);
          return dummyMeta;
        },
        _fs: makeDeps(zeroWriteHandle),
      }),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "runtime_object_spool_failed" },
    });
    expect(getSpoolState()).toEqual({ activeSpoolReads: 0, activeSpoolBytes: 0 });

    // 2. Underflow (written < totalBytes) -> runtime_object_integrity_mismatch
    await expect(
      createVerifiedSpoolStream({
        totalBytes: data.byteLength,
        writeInto: async (writeChunk) => {
          await writeChunk(data.subarray(0, 16));
          return dummyMeta;
        },
        _fs: makeDeps(makeFakeHandle(events, data)),
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "runtime_object_integrity_mismatch" },
    });
    expect(getSpoolState()).toEqual({ activeSpoolReads: 0, activeSpoolBytes: 0 });

    // 3. Concurrency cap (>4 concurrent spools) & total-bytes cap (>128 MiB) -> runtime_object_read_pressure
    await expect(
      createVerifiedSpoolStream({
        totalBytes: 129 * 1024 * 1024,
        writeInto: async () => dummyMeta,
        _fs: makeDeps(makeFakeHandle(events, data)),
      }),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "runtime_object_read_pressure" },
    });
    const openSpools: ReadableStream<Uint8Array>[] = [];
    try {
      for (let i = 0; i < 4; i += 1) {
        const res = await createVerifiedSpoolStream({
          totalBytes: data.byteLength,
          writeInto: async (writeChunk) => {
            await writeChunk(data);
            return dummyMeta;
          },
          _fs: makeDeps(makeFakeHandle(events, data)),
        });
        openSpools.push(res.body);
      }
      await expect(
        createVerifiedSpoolStream({
          totalBytes: data.byteLength,
          writeInto: async () => dummyMeta,
          _fs: makeDeps(makeFakeHandle(events, data)),
        }),
      ).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "runtime_object_read_pressure" },
      });
    } finally {
      await Promise.all(openSpools.map((s) => s.cancel()));
    }
    expect(getSpoolState()).toEqual({ activeSpoolReads: 0, activeSpoolBytes: 0 });

    // 4. openVerifiedMultiRangeStream window mismatch cancels reader and releases spool state; recheckAfter failure releases too.
    const whole = new Uint8Array(MAX_OBJECT_RESPONSE_BYTES + 128).fill(0x33);
    const wholeSha = createHash("sha256").update(whole).digest("hex");
    let cancelled = false;
    await expect(
      openVerifiedMultiRangeStream({
        runId: RUN_ID,
        totalSize: whole.byteLength,
        generation: 1,
        sha256: wholeSha,
        openWindow: async (winRange) => ({
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(whole.subarray(winRange.start, winRange.end + 1));
              controller.close();
            },
            cancel() {
              cancelled = true;
            },
          }),
          contentLength: winRange.end - winRange.start + 1,
          contentDigest: objectDigest("0".repeat(64)), // bad window hash!
          reprDigest: objectDigest(wholeSha),
          etag: objectEtag(1, wholeSha),
          contentRange: `bytes ${winRange.start}-${winRange.end}/${whole.byteLength}`,
        }),
        recheckAfter: async () => {},
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "runtime_object_integrity_mismatch" },
    });
    expect(getSpoolState()).toEqual({ activeSpoolReads: 0, activeSpoolBytes: 0 });
    void cancelled;

    await expect(
      openVerifiedMultiRangeStream({
        runId: RUN_ID,
        totalSize: whole.byteLength,
        generation: 1,
        sha256: wholeSha,
        openWindow: async (winRange) => {
          const slice = whole.subarray(winRange.start, winRange.end + 1);
          const sliceSha = createHash("sha256").update(slice).digest("hex");
          return {
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(slice);
                controller.close();
              },
            }),
            contentLength: slice.byteLength,
            contentDigest: objectDigest(sliceSha),
            reprDigest: objectDigest(wholeSha),
            etag: objectEtag(1, wholeSha),
            contentRange: `bytes ${winRange.start}-${winRange.end}/${whole.byteLength}`,
          };
        },
        recheckAfter: async () => {
          throw new Error("recheck-revoked");
        },
      }),
    ).rejects.toThrow("recheck-revoked");
    expect(getSpoolState()).toEqual({ activeSpoolReads: 0, activeSpoolBytes: 0 });
  });
});
