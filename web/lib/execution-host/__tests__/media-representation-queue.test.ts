import { describe, expect, it, vi } from "vitest";

const { gates } = vi.hoisted(() => ({
  gates: [] as Array<() => void>,
}));

vi.mock("sharp", () => {
  const PNG_HEADER = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48,
    0x44, 0x52,
  ]);
  const sharpMock = () => {
    const pipeline = {
      timeout: () => pipeline,
      metadata: async () => ({ format: "png", width: 16, height: 16, pages: 1 }),
      autoOrient: () => pipeline,
      toFormat: () => pipeline,
      toBuffer: async () => {
        await new Promise<void>((resolve) => {
          gates.push(resolve);
        });
        return {
          data: PNG_HEADER,
          info: { width: 16, height: 16 },
        };
      },
    };
    return pipeline;
  };
  return { default: sharpMock };
});

import { validatePassiveMediaQueued } from "@/lib/execution-host/media-representation";

const SAMPLE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52,
]);

describe("IT-EDGE-CLIP-02 validatePassiveMediaQueued concurrency semaphore and waiter bounds", () => {
  it("enforces decodeConcurrency=2 and maxDecodeWaiters=16 (503 decoder_busy), splices mid-wait aborts, and drains cleanly", async () => {
    // 1. Occupy both active decode slots (decodeConcurrency = 2)
    const active1 = validatePassiveMediaQueued(SAMPLE_PNG, "image/png");
    const active2 = validatePassiveMediaQueued(SAMPLE_PNG, "image/png");
    await vi.waitFor(() => {
      expect(gates).toHaveLength(2);
    });

    // 2. Enqueue 16 waiters (filling maxDecodeWaiters = 16)
    const abortMidWait = new AbortController();
    const waiters: Array<Promise<unknown>> = [];
    for (let i = 0; i < 16; i += 1) {
      waiters.push(
        validatePassiveMediaQueued(
          SAMPLE_PNG,
          "image/png",
          i === 5 ? abortMidWait.signal : undefined,
        ),
      );
    }
    // Wait one microtask so all 16 waiters register on decodeWaiters
    await Promise.resolve();

    // 3. 17th waiter overflows maxDecodeWaiters -> fails immediately with 503 EXECUTOR_UNAVAILABLE (decoder_busy)
    await expect(
      validatePassiveMediaQueued(SAMPLE_PNG, "image/png"),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "decoder_busy" },
    });

    // 4. Aborting a queued waiter mid-wait rejects with aborted and frees its waiter slot
    abortMidWait.abort();
    await expect(waiters[5]).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "aborted" },
    });

    // A replacement 16th waiter now fits cleanly into the freed queue slot
    const replacement = validatePassiveMediaQueued(SAMPLE_PNG, "image/png");
    await Promise.resolve();
    // And an 18th waiter overflows again
    await expect(
      validatePassiveMediaQueued(SAMPLE_PNG, "image/png"),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "decoder_busy" },
    });

    // 5. Release held slots continuously until all 2 active + 15 remaining + 1 replacement complete
    const expectedPromises = [
      active1,
      active2,
      ...waiters.filter((_, idx) => idx !== 5),
      replacement,
    ];
    let settled = false;
    const allDone = Promise.all(expectedPromises).then((res) => {
      settled = true;
      return res;
    });
    while (!settled) {
      while (gates.length > 0) {
        gates.shift()?.();
      }
      await new Promise((resolve) => setImmediate(resolve));
    }

    const results = await allDone;
    expect(results).toHaveLength(18);
    for (const item of results) {
      expect(item).toMatchObject({ kind: "image", mediaType: "image/png" });
    }
  });

  it("hands off free decode slots to subsequent waiters when woken waiters abort before resuming (no deadlock)", async () => {
    // 1. Occupy both active decode slots
    const active1 = validatePassiveMediaQueued(SAMPLE_PNG, "image/png");
    const active2 = validatePassiveMediaQueued(SAMPLE_PNG, "image/png");
    await vi.waitFor(() => {
      expect(gates).toHaveLength(2);
    });

    // 2. Queue W1 (abortable), W2 (abortable), and W3 (must not hang)
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const w1 = validatePassiveMediaQueued(SAMPLE_PNG, "image/png", ac1.signal);
    const w2 = validatePassiveMediaQueued(SAMPLE_PNG, "image/png", ac2.signal);
    const w3 = validatePassiveMediaQueued(SAMPLE_PNG, "image/png");
    await Promise.resolve();

    // 3. Complete both active decoders so finally wakes W1 and W2, then immediately
    // abort W1 and W2 in a microtask scheduled after active1/active2 resume (after onWake
    // removed their abort listeners, before W1/W2 continuations execute).
    gates.shift()?.();
    gates.shift()?.();
    queueMicrotask(() => {
      ac1.abort();
      ac2.abort();
    });
    await Promise.all([active1, active2]);

    await expect(w1).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "aborted" },
    });
    await expect(w2).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "aborted" },
    });

    // 4. W3 must wake and reach sharp decode without hanging
    await vi.waitFor(() => {
      expect(gates).toHaveLength(1);
    });
    gates.shift()?.();
    await expect(w3).resolves.toMatchObject({
      kind: "image",
      mediaType: "image/png",
    });
  });
});
