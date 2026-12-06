import { createHash } from "node:crypto";

import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  sessionUserRef,
  runRowRef,
  attachmentRowRef,
  objectBytesRef,
  authorizeProjectRef,
  authorizeAssistantRef,
  authorizeMediaRef,
  authorizeDisclosureRef,
} = vi.hoisted(() => ({
  sessionUserRef: {
    value: {
      id: "user-1",
      role: "member" as "viewer" | "member" | "admin",
      accountStatus: "active" as const,
      mustChangePassword: false,
      hasLocalPassword: true,
      email: "u@example.com",
    },
  },
  runRowRef: {
    value: {
      id: "11111111-1111-4111-8111-111111111111",
      runKind: "scratch",
      projectId: "proj-1",
      localPackageId: null as string | null,
      createdByUserId: "user-1",
    },
  },
  attachmentRowRef: {
    value: {
      id: "22222222-2222-4222-8222-222222222222",
      runId: "11111111-1111-4111-8111-111111111111",
      kind: "uploaded_file",
      value: "33333333-3333-4333-8333-333333333333",
      fileName: "pasted-image-1.png",
      mimeType: "image/png",
      byteSize: 0,
      sha256: "",
    },
  },
  objectBytesRef: { value: Buffer.alloc(0) as Buffer },
  authorizeProjectRef: { value: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}) },
  authorizeAssistantRef: { value: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}) },
  authorizeMediaRef: { value: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}) },
  authorizeDisclosureRef: { value: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}) },
}));

vi.mock("@/lib/authz", async (original) => {
  const actual = await original<typeof import("@/lib/authz")>();
  return {
    ...actual,
    requireActiveSession: async () => sessionUserRef.value,
  };
});

vi.mock("@/lib/db/client", () => ({
  getDb: () => ({
    transaction: async <T,>(fn: (tx: unknown) => Promise<T>) => {
      const tx = {
        select: () => ({
          from: (table: { [key: symbol]: unknown } | Record<string, unknown>) => ({
            where: async () => {
              const name = String(
                (table as Record<symbol, unknown>)[
                  Symbol.for("drizzle:Name")
                ] ?? "",
              );
              if (name === "runs") return runRowRef.value ? [runRowRef.value] : [];
              if (name === "scratch_attachments")
                return attachmentRowRef.value ? [attachmentRowRef.value] : [];
              return [];
            },
          }),
        }),
      };
      return fn(tx);
    },
  }),
}));

vi.mock("@/lib/scratch-runs/visibility", () => ({
  authorizeProjectScratchRun: (...args: unknown[]) =>
    authorizeProjectRef.value(...args),
}));

vi.mock("@/lib/scratch-runs/authorization", () => ({
  assertLocalPackageAssistantActor: (...args: unknown[]) =>
    authorizeAssistantRef.value(...args),
}));

vi.mock("@/lib/services/workspace-media", () => ({
  authorizeRunMediaReader: () => (...args: unknown[]) =>
    authorizeMediaRef.value(...args),
}));

vi.mock("@/lib/brain/knowledge-run-disclosure", () => ({
  assertRunKnowledgeDisclosure: (...args: unknown[]) =>
    authorizeDisclosureRef.value(...args),
}));

vi.mock("@/lib/execution-host/runtime-objects", () => ({
  readRuntimeObjectContent: async () => ({
    object: {
      sha256: createHash("sha256").update(objectBytesRef.value).digest("hex"),
    },
    content: { bytes: objectBytesRef.value },
  }),
}));

import { GET } from "@/app/api/scratch-runs/[runId]/attachments/[attachmentId]/preview/route";
import { MaisterError } from "@/lib/errors";

async function makePng(): Promise<Buffer> {
  return sharp({
    create: {
      width: 16,
      height: 16,
      channels: 4,
      background: { r: 24, g: 120, b: 220, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
}

describe("IT-CLIP-05 & IT-EDGE-CLIP-02 Scratch attachment preview route", () => {
  const runId = "11111111-1111-4111-8111-111111111111";
  const attachmentId = "22222222-2222-4222-8222-222222222222";

  beforeEach(async () => {
    const png = await makePng();
    const sha = createHash("sha256").update(png).digest("hex");

    sessionUserRef.value = {
      id: "user-1",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
      hasLocalPassword: true,
      email: "u@example.com",
    };
    objectBytesRef.value = png;
    runRowRef.value = {
      id: runId,
      runKind: "scratch",
      projectId: "proj-1",
      localPackageId: null,
      createdByUserId: "user-1",
    };
    attachmentRowRef.value = {
      id: attachmentId,
      runId,
      kind: "uploaded_file",
      value: "33333333-3333-4333-8333-333333333333",
      fileName: "pasted-image-1.png",
      mimeType: "image/png",
      byteSize: png.byteLength,
      sha256: sha,
    };
    authorizeProjectRef.value = vi.fn(async () => {});
    authorizeAssistantRef.value = vi.fn(async () => {});
    authorizeMediaRef.value = vi.fn(async () => {});
    authorizeDisclosureRef.value = vi.fn(async () => {});
  });

  it("IT-CLIP-05 serves authorized PNG previews with sandboxed CSP headers and supports ?view=original download", async () => {
    const previewRes = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );

    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("content-type")).toBe("image/png");
    expect(previewRes.headers.get("content-security-policy")).toContain(
      "sandbox;",
    );
    expect(previewRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(previewRes.headers.get("cache-control")).toBe("private, no-store");

    const downloadRes = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview?view=original`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );

    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get("content-disposition")).toContain(
      "attachment",
    );

    // Unauthorized reader receives 404
    authorizeProjectRef.value = vi.fn(async () => {
      throw new MaisterError("PRECONDITION", "Not found", {
        details: { reason: "resource_unavailable" },
      });
    });
    const unauthRes = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );
    expect(unauthRes.status).toBe(404);
  });

  it("IT-EDGE-CLIP-02 handles 4 concurrent Scratch preview requests without 503 decoder_busy and returns 415 for opaque files", async () => {
    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        GET(
          new Request(
            `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
          ),
          { params: Promise.resolve({ runId, attachmentId }) },
        ),
      ),
    );

    expect(responses.map((res) => res.status)).toEqual([200, 200, 200, 200]);

    // Non-image opaque attachment -> 415 on preview, 200 attachment on ?view=original
    const opaqueBytes = Buffer.from("%PDF-1.7 binary bytes");
    objectBytesRef.value = opaqueBytes;
    attachmentRowRef.value = {
      ...attachmentRowRef.value,
      fileName: "report.bin",
      mimeType: "application/octet-stream",
      byteSize: opaqueBytes.byteLength,
      sha256: createHash("sha256").update(opaqueBytes).digest("hex"),
    };

    const previewOpaque = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );
    expect(previewOpaque.status).toBe(415);

    const downloadOpaque = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview?view=original`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );
    expect(downloadOpaque.status).toBe(200);
    expect(downloadOpaque.headers.get("content-disposition")).toContain(
      "attachment",
    );
    expect(downloadOpaque.headers.get("repr-digest")).toMatch(/^sha-256=:/);
    expect(downloadOpaque.headers.get("vary")).toBe("Cookie, Authorization");
    expect(downloadOpaque.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("enforces member+ role for Studio assistant previews, sniffs magic bytes regardless of untrusted mimeType, and enforces media/disclosure/SHA checks", async () => {
    // 1. Studio local-package assistant: active member passes, demoted viewer receives 404
    runRowRef.value = {
      id: runId,
      runKind: "scratch",
      projectId: null as unknown as string,
      localPackageId: "pkg-1",
      createdByUserId: "user-1",
    };
    // Untrusted client mimeType = application/octet-stream with real PNG bytes still previews via magic-byte sniffing
    attachmentRowRef.value = {
      ...attachmentRowRef.value,
      mimeType: "application/octet-stream",
    };

    const memberRes = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );
    expect(memberRes.status).toBe(200);
    expect(memberRes.headers.get("content-type")).toBe("image/png");

    // Demote to global viewer -> must receive 404 even though createdByUserId matches
    sessionUserRef.value = { ...sessionUserRef.value, role: "viewer" };
    const demotedRes = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );
    expect(demotedRes.status).toBe(404);

    // 2. Project scratch run: media reader refusal, disclosure refusal, and SHA mismatch all return 404
    sessionUserRef.value = { ...sessionUserRef.value, role: "member" };
    runRowRef.value = {
      id: runId,
      runKind: "scratch",
      projectId: "proj-1",
      localPackageId: null,
      createdByUserId: "user-1",
    };

    authorizeMediaRef.value = vi.fn(async () => {
      throw new MaisterError("UNAUTHORIZED", "no media read");
    });
    expect(
      (
        await GET(
          new Request(
            `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
          ),
          { params: Promise.resolve({ runId, attachmentId }) },
        )
      ).status,
    ).toBe(404);

    authorizeMediaRef.value = vi.fn(async () => {});
    authorizeDisclosureRef.value = vi.fn(async () => {
      throw new MaisterError("UNAUTHORIZED", "disclosure denied");
    });
    expect(
      (
        await GET(
          new Request(
            `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
          ),
          { params: Promise.resolve({ runId, attachmentId }) },
        )
      ).status,
    ).toBe(404);

    authorizeDisclosureRef.value = vi.fn(async () => {});
    attachmentRowRef.value = {
      ...attachmentRowRef.value,
      sha256: "0".repeat(64),
    };
    expect(
      (
        await GET(
          new Request(
            `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
          ),
          { params: Promise.resolve({ runId, attachmentId }) },
        )
      ).status,
    ).toBe(404);
  });

  it("validatePassiveMediaQueued rejects aborted signals immediately without failing active decodes", async () => {
    const { validatePassiveMediaQueued } = await import(
      "@/lib/execution-host/media-representation"
    );
    const png = await makePng();
    const ac = new AbortController();
    ac.abort(new Error("client disconnected"));

    await expect(
      validatePassiveMediaQueued(png, "image/png", ac.signal),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "aborted" },
    });

    // Subsequent valid decode still succeeds cleanly (no slot leaked)
    const ok = await validatePassiveMediaQueued(png, "image/png");
    expect(ok.kind).toBe("image");
    expect(ok.mediaType).toBe("image/png");
  });
});
