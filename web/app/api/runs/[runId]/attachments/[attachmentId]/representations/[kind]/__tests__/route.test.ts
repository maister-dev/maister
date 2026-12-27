import { createHash } from "node:crypto";

import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  readPublishedRunMediaMock,
  readRuntimeObjectContentMock,
  authorizeMock,
} = vi.hoisted(() => ({
  readPublishedRunMediaMock: vi.fn(),
  readRuntimeObjectContentMock: vi.fn(),
  authorizeMock: vi.fn(async () => {}),
}));

vi.mock("@/lib/authz", () => ({
  requireActiveSession: async () => ({ id: "user-1" }),
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => ({
    transaction: async <T,>(fn: (tx: unknown) => Promise<T>) => fn({}),
  }),
}));

vi.mock("@/lib/services/workspace-media", () => ({
  readPublishedRunMedia: (...args: unknown[]) =>
    readPublishedRunMediaMock(...args),
}));

vi.mock("@/lib/execution-host/runtime-objects", () => ({
  readRuntimeObjectContent: (...args: unknown[]) =>
    readRuntimeObjectContentMock(...args),
}));

import { GET } from "@/app/api/runs/[runId]/attachments/[attachmentId]/representations/[kind]/route";
import { MaisterError } from "@/lib/errors";

async function makePng(): Promise<Buffer> {
  return sharp({
    create: {
      width: 16,
      height: 16,
      channels: 4,
      background: { r: 40, g: 140, b: 200, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
}

describe("GET /api/runs/[runId]/attachments/[attachmentId]/representations/[kind]", () => {
  const runId = "11111111-1111-4111-8111-111111111111";
  const attachmentId = "22222222-2222-4222-8222-222222222222";
  const objectId = "33333333-3333-4333-8333-333333333333";
  let png: Buffer;
  let sha256: string;

  beforeEach(async () => {
    png = await makePng();
    sha256 = createHash("sha256").update(png).digest("hex");
    authorizeMock.mockReset().mockResolvedValue(undefined);
    readPublishedRunMediaMock.mockReset().mockResolvedValue({
      attachmentId,
      runId,
      objectId,
      name: "layout.png",
      mediaType: "image/png",
      sha256,
      sourceKind: "named_output",
      authorize: authorizeMock,
    });
    readRuntimeObjectContentMock.mockReset().mockResolvedValue({
      object: { generation: 1, sha256 },
      content: { bytes: new Uint8Array(png) },
    });
  });

  it("retries transient command_in_progress object-read contention and serves 200 preview", async () => {
    readRuntimeObjectContentMock
      .mockRejectedValueOnce(
        new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "runtime object response verification is busy; retry the read",
          { details: { reason: "command_in_progress" } },
        ),
      )
      .mockResolvedValueOnce({
        object: { generation: 1, sha256 },
        content: { bytes: new Uint8Array(png) },
      });

    const response = await GET(
      new Request(
        `http://localhost/api/runs/${runId}/attachments/${attachmentId}/representations/preview`,
      ),
      {
        params: Promise.resolve({ runId, attachmentId, kind: "preview" }),
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(readRuntimeObjectContentMock).toHaveBeenCalledTimes(2);
  });

  it("queues concurrent PNG preview decodes without returning 503 decoder_busy", async () => {
    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        GET(
          new Request(
            `http://localhost/api/runs/${runId}/attachments/${attachmentId}/representations/preview`,
          ),
          {
            params: Promise.resolve({ runId, attachmentId, kind: "preview" }),
          },
        ),
      ),
    );

    expect(responses.map((response) => response.status)).toEqual([
      200, 200, 200, 200,
    ]);
  });

  it("does not retry non-busy revocation errors and returns 404 immediately", async () => {
    readRuntimeObjectContentMock.mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "revoked", {
        details: { reason: "source_access_revoked" },
      }),
    );

    const response = await GET(
      new Request(
        `http://localhost/api/runs/${runId}/attachments/${attachmentId}/representations/preview`,
      ),
      {
        params: Promise.resolve({ runId, attachmentId, kind: "preview" }),
      },
    );

    expect(response.status).toBe(404);
    expect(readRuntimeObjectContentMock).toHaveBeenCalledTimes(1);
  });
});
