import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { objectDigest, objectEtag } from "../../../../runtime/object-integrity";

import {
  assertRuntimeObjectContentHeaders,
  deterministicRuntimeObjectId,
  readRuntimeObjectContent,
} from "@/lib/execution-host/runtime-objects";
import { createVerifiedSpoolStream } from "@/lib/execution-host/runtime-object-multi-range";
import { MaisterError } from "@/lib/errors";

describe("deterministicRuntimeObjectId", () => {
  it("derives a stable opaque UUID from the run, source operation, and bytes", () => {
    const input = {
      runId: "b7e5e032-6049-48b2-806f-e5db714a93cb",
      sourceKey: "scratch-upload:message-1:notes.txt",
      sha256:
        "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    };

    const first = deterministicRuntimeObjectId(input);

    expect(deterministicRuntimeObjectId(input)).toBe(first);
    expect(first).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(
      deterministicRuntimeObjectId({
        ...input,
        sha256:
          "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
      }),
    ).not.toBe(first);
  });
});

describe("assertRuntimeObjectContentHeaders", () => {
  it("accepts exact full and range metadata and rejects a mismatched catalogue size", () => {
    expect(() =>
      assertRuntimeObjectContentHeaders({
        runId: "run-1",
        sizeBytes: 8n,
        contentLength: 8,
        contentRange: null,
      }),
    ).not.toThrow();
    expect(() =>
      assertRuntimeObjectContentHeaders({
        runId: "run-1",
        sizeBytes: 8n,
        range: { start: 1, end: 5 },
        contentLength: 5,
        contentRange: "bytes 1-5/8",
      }),
    ).not.toThrow();
    expect(() =>
      assertRuntimeObjectContentHeaders({
        runId: "run-1",
        sizeBytes: 9n,
        range: { start: 1, end: 5 },
        contentLength: 5,
        contentRange: "bytes 1-5/8",
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "CONFLICT",
        details: expect.objectContaining({
          reason: "runtime_object_integrity_mismatch",
        }),
      }),
    );
  });
});

describe("openRuntimeObjectContent range clamping", () => {
  const OBJECT_ID = "d0b23d15-a3de-49e8-a73f-5e9e96c847cb";
  const RUN_ID = "b7e5e032-6049-48b2-806f-e5db714a93cb";

  // A bounded reader asks for its whole budget, which routinely exceeds the
  // object: the injection seam reads `MAISTER_NODE_OUTPUT_MAX_BYTES + 1`.
  const BUDGET_END = 262_144;

  function fixture(bytes: Uint8Array) {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const row = {
      object: {
        id: OBJECT_ID,
        runId: RUN_ID,
        state: "available",
        sha256,
        sizeBytes: BigInt(bytes.byteLength),
        generation: 1,
        logicalName: "plan-review.json",
      },
      projectId: null,
      localPackageId: null,
      createdByUserId: null,
      executionHost: { id: "host-1", kind: "local_direct" },
    };
    const db = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            innerJoin: () => ({ where: () => ({ limit: () => [row] }) }),
          }),
        }),
      }),
    };
    const seen: Array<{ start: number; end?: number } | undefined> = [];

    // Mirrors the real host contract (supervisor `objectByteRange`): a
    // last-byte-pos at or past the representation length is REFUSED with 416,
    // never silently truncated. The shared `parseObjectContentRange` and
    // `assertRuntimeObjectContentHeaders` encode the same `end < total` rule,
    // so a lenient host could not satisfy this reader either.
    const transport = {
      async openRuntimeObjectContent(
        _objectId: string,
        opts: { range?: { start: number; end?: number } },
      ) {
        seen.push(opts.range);
        const start = opts.range?.start ?? 0;
        const end = opts.range?.end ?? bytes.byteLength - 1;

        if (
          opts.range &&
          (start >= bytes.byteLength || end >= bytes.byteLength)
        )
          throw new MaisterError(
            "PRECONDITION",
            "runtime object range is invalid",
            {
              details: { reason: "runtime_object_range_invalid" },
            },
          );
        const slice = bytes.subarray(start, end + 1);

        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(slice);
              controller.close();
            },
          }),
          contentLength: slice.byteLength,
          contentRange: opts.range
            ? `bytes ${start}-${end}/${bytes.byteLength}`
            : null,
          contentDigest: objectDigest(
            createHash("sha256").update(slice).digest("hex"),
          ),
          reprDigest: objectDigest(sha256),
          etag: objectEtag(1, sha256),
        };
      },
    };

    return { db, transport, seen };
  }

  function read(
    f: ReturnType<typeof fixture>,
    range?: { start: number; end?: number },
  ) {
    return readRuntimeObjectContent({
      db: f.db as never,
      runId: RUN_ID,
      objectId: OBJECT_ID,
      ...(range ? { range } : {}),
      transportForHost: async () => f.transport as never,
    });
  }

  it("reads a whole object smaller than the caller's byte budget", async () => {
    const bytes = new Uint8Array(17_049).fill(7);
    const f = fixture(bytes);

    const { content } = await read(f, { start: 0, end: BUDGET_END });

    expect(content.bytes).toEqual(bytes);
    expect(f.seen[0]?.end ?? bytes.byteLength - 1).toBeLessThan(
      bytes.byteLength,
    );
  });

  it("reads a zero-byte object under a byte budget", async () => {
    const f = fixture(new Uint8Array(0));

    const { content } = await read(f, { start: 0, end: BUDGET_END });

    expect(content.bytes).toEqual(new Uint8Array(0));
  });

  it("keeps an interior range partial", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const f = fixture(bytes);

    const { content } = await read(f, { start: 2, end: 4 });

    expect(content.bytes).toEqual(bytes.subarray(2, 5));
    expect(content.contentRange).toBe("bytes 2-4/8");
  });

  it("still refuses a start past the end of the object", async () => {
    const bytes = new Uint8Array(8).fill(1);
    const f = fixture(bytes);

    await expect(read(f, { start: 8, end: BUDGET_END })).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "runtime_object_range_invalid" },
    });
  });

  it("rejects inverted end < start ranges before consulting the host", async () => {
    const bytes = new Uint8Array(8).fill(1);
    const f = fixture(bytes);

    await expect(read(f, { start: 5, end: 2 })).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "runtime_object_range_invalid" },
    });
    expect(f.seen).toHaveLength(0);
  });

  it("IT-SID-06(a): assembles 25 MiB full read and open-ended Range: bytes=0- over sequential <=8 MiB windows with pinned digest", async () => {
    const total = 25 * 1024 * 1024;
    const bytes = Buffer.alloc(total);
    // Distinct per-window pattern so any offset/reorder bug fails SHA-256 immediately
    bytes.fill(0x11, 0, 8 * 1024 * 1024);
    bytes.fill(0x22, 8 * 1024 * 1024, 16 * 1024 * 1024);
    bytes.fill(0x33, 16 * 1024 * 1024, 24 * 1024 * 1024);
    bytes.fill(0x44, 24 * 1024 * 1024, total);
    const fullSha = createHash("sha256").update(bytes).digest("hex");

    // 1. Whole 25 MiB read (range omitted)
    const fFull = fixture(bytes);
    const fullResult = await read(fFull);
    expect(fFull.seen).toHaveLength(4);
    for (const r of fFull.seen) {
      expect(r).toBeDefined();
      expect(r!.end! - r!.start + 1).toBeLessThanOrEqual(8 * 1024 * 1024);
    }
    expect(fullResult.content.bytes.byteLength).toBe(total);
    expect(createHash("sha256").update(fullResult.content.bytes).digest("hex")).toBe(fullSha);
    expect(fullResult.content.contentRange).toBeNull();
    expect(fullResult.content.contentDigest).toBe(objectDigest(fullSha));
    expect(fullResult.content.reprDigest).toBe(objectDigest(fullSha));

    // 2. Open-ended Range: bytes=0- (25 MiB)
    const fOpen = fixture(bytes);
    const openResult = await read(fOpen, { start: 0 });
    expect(fOpen.seen).toHaveLength(4);
    expect(openResult.content.bytes.byteLength).toBe(total);
    expect(createHash("sha256").update(openResult.content.bytes).digest("hex")).toBe(fullSha);
    expect(openResult.content.contentRange).toBe(`bytes 0-${total - 1}/${total}`);

    // 3. Explicit multi-window interior range (>8 MiB)
    const fSlice = fixture(bytes);
    const sliceStart = 1024;
    const sliceEnd = 9 * 1024 * 1024 + 1023;
    const expectedSliceSha = createHash("sha256")
      .update(bytes.subarray(sliceStart, sliceEnd + 1))
      .digest("hex");
    const sliceResult = await read(fSlice, { start: sliceStart, end: sliceEnd });
    expect(fSlice.seen).toHaveLength(2);
    expect(sliceResult.content.bytes.byteLength).toBe(sliceEnd - sliceStart + 1);
    expect(createHash("sha256").update(sliceResult.content.bytes).digest("hex")).toBe(expectedSliceSha);
    expect(sliceResult.content.contentRange).toBe(`bytes ${sliceStart}-${sliceEnd}/${total}`);
    expect(sliceResult.content.contentDigest).toBe(objectDigest(expectedSliceSha));
    expect(sliceResult.content.reprDigest).toBe(objectDigest(fullSha));
    const spoolState = (
      globalThis as typeof globalThis & {
        [key: symbol]: { activeSpoolReads: number; activeSpoolBytes: number } | undefined;
      }
    )[Symbol.for("maister.runtimeObjectMultiRange.spoolState")];
    expect(spoolState ?? { activeSpoolReads: 0, activeSpoolBytes: 0 }).toEqual({
      activeSpoolReads: 0,
      activeSpoolBytes: 0,
    });
  });
});

describe("createVerifiedSpoolStream cleanup and early-EOF integrity", () => {
  const dummyMeta = {
    contentDigest: objectDigest("a".repeat(64)),
    reprDigest: objectDigest("a".repeat(64)),
    etag: objectEtag(1, "a".repeat(64)),
    contentRange: null,
  };

  it("retries spool unlink after handle close on completion, cancellation, and pre-handoff failure when initial unlink fails", async () => {
    const events: string[] = [];
    let unlinkAttempts = 0;
    const makeFakeFs = (data: Uint8Array, failFirstUnlink: boolean) => ({
      open: async (path: string) => {
        events.push(`open:${path}`);
        return {
          write: async (chunk: Uint8Array, offset: number, length: number) => ({
            bytesWritten: Math.min(length, chunk.byteLength - offset),
            buffer: chunk,
          }),
          read: async (buf: Buffer, bufOffset: number, length: number, pos: number) => {
            const slice = data.subarray(pos, pos + length);
            buf.set(slice, bufOffset);
            return { bytesRead: slice.byteLength, buffer: buf };
          },
          close: async () => {
            events.push("close");
          },
        } as unknown as import("node:fs/promises").FileHandle;
      },
      unlink: async () => {
        unlinkAttempts += 1;
        if (failFirstUnlink && unlinkAttempts === 1) {
          events.push("unlink:EBUSY");
          const err = Object.assign(new Error("busy"), { code: "EBUSY" });
          throw err;
        }
        events.push("unlink:ok");
      },
    });

    // 1. Stream completion retries unlink after close
    const payload = new Uint8Array([1, 2, 3, 4]);
    const completed = await createVerifiedSpoolStream({
      totalBytes: payload.byteLength,
      writeInto: async (writeChunk) => {
        await writeChunk(payload);
        return dummyMeta;
      },
      _fs: makeFakeFs(payload, true),
    });
    const reader = completed.body.getReader();
    while (!(await reader.read()).done) {
      // drain
    }
    expect(events).toEqual([
      expect.stringMatching(/^open:/),
      "unlink:EBUSY",
      "close",
      "unlink:ok",
    ]);

    // 2. Stream cancellation retries unlink after close
    events.length = 0;
    unlinkAttempts = 0;
    const cancelled = await createVerifiedSpoolStream({
      totalBytes: payload.byteLength,
      writeInto: async (writeChunk) => {
        await writeChunk(payload);
        return dummyMeta;
      },
      _fs: makeFakeFs(payload, true),
    });
    await cancelled.body.cancel();
    expect(events).toEqual([
      expect.stringMatching(/^open:/),
      "unlink:EBUSY",
      "close",
      "unlink:ok",
    ]);

    // 3. Pre-handoff error retries unlink after close
    events.length = 0;
    unlinkAttempts = 0;
    await expect(
      createVerifiedSpoolStream({
        totalBytes: payload.byteLength,
        writeInto: async () => {
          throw new Error("write boom");
        },
        _fs: makeFakeFs(payload, true),
      }),
    ).rejects.toThrow("write boom");
    expect(events).toEqual([
      expect.stringMatching(/^open:/),
      "unlink:EBUSY",
      "close",
      "unlink:ok",
    ]);
  });

  it("treats unexpected early zero-byte EOF before totalBytes as an integrity failure and cleans up", async () => {
    const events: string[] = [];
    let unlinkAttempts = 0;
    const stream = await createVerifiedSpoolStream({
      totalBytes: 16,
      writeInto: async (writeChunk) => {
        await writeChunk(new Uint8Array(16).fill(0x55));
        return dummyMeta;
      },
      _fs: {
        open: async () =>
          ({
            write: async (chunk: Uint8Array, offset: number, length: number) => ({
              bytesWritten: Math.min(length, chunk.byteLength - offset),
              buffer: chunk,
            }),
            // Simulate truncated spool returning 4 bytes then 0 bytes (premature EOF)
            read: async (buf: Buffer, bufOffset: number, _length: number, pos: number) => {
              if (pos === 0) {
                buf.fill(0x55, bufOffset, bufOffset + 4);
                return { bytesRead: 4, buffer: buf };
              }
              return { bytesRead: 0, buffer: buf };
            },
            close: async () => {
              events.push("close");
            },
          }) as unknown as import("node:fs/promises").FileHandle,
        unlink: async () => {
          unlinkAttempts += 1;
          if (unlinkAttempts === 1) {
            throw Object.assign(new Error("busy"), { code: "EBUSY" });
          }
          events.push("unlink:ok");
        },
      },
    });

    const reader = stream.body.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value?.byteLength).toBe(4);
    await expect(reader.read()).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "runtime_object_integrity_mismatch" },
    });
    expect(events).toEqual(["close", "unlink:ok"]);
    const spoolState = (
      globalThis as typeof globalThis & {
        [key: symbol]: { activeSpoolReads: number; activeSpoolBytes: number } | undefined;
      }
    )[Symbol.for("maister.runtimeObjectMultiRange.spoolState")];
    expect(spoolState ?? { activeSpoolReads: 0, activeSpoolBytes: 0 }).toEqual({
      activeSpoolReads: 0,
      activeSpoolBytes: 0,
    });
  });
});
