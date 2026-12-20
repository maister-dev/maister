import { describe, expect, it, vi } from "vitest";

const { mockUndiciFetch } = vi.hoisted(() => ({
  mockUndiciFetch: vi.fn(),
}));

vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();

  return {
    ...actual,
    fetch: mockUndiciFetch,
  };
});

import { signAndSend } from "@/lib/webhooks/send";

describe("signAndSend — bounded streaming response snippet", () => {
  it("cancels an oversized 500 stream after 4 KiB and truncates responseSnippet to 1024 chars", async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(2048).fill(0x58); // 'X' * 2048

    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled > 1000) {
          controller.close();

          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });

    mockUndiciFetch.mockResolvedValueOnce(
      new Response(hugeStream, { status: 500 }),
    );

    const result = await signAndSend({
      url: "https://93.184.216.34/hook",
      method: "POST",
      type: "ping",
      eventId: "evt-1",
      deliveryId: "del-1",
      subscriptionId: "sub-1",
      rawBody: '{"ok":true}',
      secret: "test-secret",
      secondarySecret: null,
      extraHeaders: {},
      timeoutMs: 5000,
    });

    expect(result.httpStatus).toBe(500);
    expect(result.errorKind).toBe("http");
    expect(result.responseSnippet).toHaveLength(1024);
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(4);
  });
});
