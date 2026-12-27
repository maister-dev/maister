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
  readRuntimeObjectErrorRef,
  readRuntimeObjectTransientBusyCountRef,
  readRuntimeObjectCallsRef,
  openRuntimeObjectCallsRef,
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
  readRuntimeObjectErrorRef: { value: null as Error | null },
  readRuntimeObjectTransientBusyCountRef: { value: 0 },
  readRuntimeObjectCallsRef: { value: 0 },
  openRuntimeObjectCallsRef: { value: 0 },
}));

vi.mock("@/lib/authz", async (original) => {
  const actual = await original<typeof import("@/lib/authz")>();
  return {
    ...actual,
    requireActiveSession: async () => sessionUserRef.value,
    requireActiveUserById: async () => sessionUserRef.value,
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

vi.mock("@/lib/scratch-runs/visibility", async (original) => {
  const actual =
    await original<typeof import("@/lib/scratch-runs/visibility")>();
  return {
    ...actual,
    authorizeProjectScratchRun: (...args: unknown[]) =>
      authorizeProjectRef.value(...args),
  };
});

vi.mock("@/lib/scratch-runs/authorization", () => ({
  assertLocalPackageAssistantActor: (...args: unknown[]) =>
    authorizeAssistantRef.value(...args),
}));

vi.mock("@/lib/services/workspace-media", () => ({
  authorizeRunMediaReader: (runId: string, userId: string) => async (db: unknown) => {
    await authorizeMediaRef.value(db);
    await authorizeDisclosureRef.value(db, { kind: "user", userId }, runId);
  },
}));

vi.mock("@/lib/brain/knowledge-run-disclosure", () => ({
  // Stream-time revocation is exercised against Postgres in IT-EDGE-SID-10.
  protectRunKnowledgeStream: (async (db, recipient, runId, body, authorize) => {
    await authorizeDisclosureRef.value(db, recipient, runId);
    await authorize?.();
    return body;
  }) satisfies typeof import("@/lib/brain/knowledge-run-disclosure").protectRunKnowledgeStream,
  assertRunKnowledgeDisclosure: (...args: unknown[]) =>
    authorizeDisclosureRef.value(...args),
}));

vi.mock("@/lib/execution-host/runtime-objects", () => ({
  getRuntimeObjectForRun: async () => {
    if (readRuntimeObjectErrorRef.value) {
      throw readRuntimeObjectErrorRef.value;
    }
    const sha256 =
      attachmentRowRef.value?.sha256 ||
      createHash("sha256").update(objectBytesRef.value).digest("hex");
    return {
      object: {
        id: attachmentRowRef.value?.value ?? "33333333-3333-4333-8333-333333333333",
        runId: runRowRef.value?.id ?? "11111111-1111-4111-8111-111111111111",
        sha256,
        sizeBytes: BigInt(attachmentRowRef.value?.byteSize ?? objectBytesRef.value.byteLength),
        generation: 1,
        state: "available",
      },
    };
  },
  readRuntimeObjectContent: async () => {
    readRuntimeObjectCallsRef.value += 1;
    if (readRuntimeObjectTransientBusyCountRef.value > 0) {
      readRuntimeObjectTransientBusyCountRef.value -= 1;
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "runtime object response verification is busy; retry the read",
        { details: { reason: "command_in_progress" } },
      );
    }
    if (readRuntimeObjectErrorRef.value) {
      throw readRuntimeObjectErrorRef.value;
    }
    return {
      object: {
        sha256: createHash("sha256").update(objectBytesRef.value).digest("hex"),
      },
      content: { bytes: objectBytesRef.value },
    };
  },
  openRuntimeObjectContent: async ({ authorizeWindow }: { authorizeWindow: () => Promise<void> }) => {
    await authorizeWindow();
    openRuntimeObjectCallsRef.value += 1;
    if (readRuntimeObjectErrorRef.value) {
      throw readRuntimeObjectErrorRef.value;
    }
    const bytes = objectBytesRef.value;
    const sha256 =
      bytes.byteLength > 0
        ? createHash("sha256").update(bytes).digest("hex")
        : attachmentRowRef.value?.sha256 ?? createHash("sha256").update(bytes).digest("hex");
    const sizeBytes =
      bytes.byteLength > 0
        ? bytes.byteLength
        : attachmentRowRef.value?.byteSize ?? 0;
    return {
      object: {
        id: attachmentRowRef.value?.value ?? "33333333-3333-4333-8333-333333333333",
        runId: runRowRef.value?.id ?? "11111111-1111-4111-8111-111111111111",
        sha256,
        sizeBytes: BigInt(sizeBytes),
        generation: 1,
        state: "available",
      },
      content: {
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            if (bytes.byteLength > 0) controller.enqueue(bytes);
            controller.close();
          },
        }),
        contentLength: sizeBytes,
        contentRange: null,
        contentDigest: `sha-256=:${Buffer.from(sha256, "hex").toString("base64")}:`,
        reprDigest: `sha-256=:${Buffer.from(sha256, "hex").toString("base64")}:`,
        etag: `"1-${sha256}"`,
      },
    };
  },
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
    readRuntimeObjectErrorRef.value = null;
    readRuntimeObjectTransientBusyCountRef.value = 0;
    readRuntimeObjectCallsRef.value = 0;
    openRuntimeObjectCallsRef.value = 0;
  });

  it("cloaks revocation in the object download window", async () => {
    authorizeMediaRef.value = vi.fn(async (): Promise<void> => {
      throw new MaisterError("PRECONDITION", "private details", {
        details: { reason: "resource_unavailable" },
      });
    }).mockResolvedValueOnce(undefined);
    const res = await GET(
      new Request(`http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview?view=original`),
      { params: Promise.resolve({ runId, attachmentId }) },
    );

    expect(authorizeMediaRef.value).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ message: "Attachment unavailable" });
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

    // Unauthorized reader on a private Scratch run throws unavailableScratchRun() (run_unavailable) -> MUST return 404, never 409 oracle
    const { unavailableScratchRun } = await import(
      "@/lib/scratch-runs/visibility"
    );
    authorizeProjectRef.value = vi.fn(async () => {
      throw unavailableScratchRun();
    });
    const unauthRes = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );
    expect(unauthRes.status).toBe(404);
    expect(await unauthRes.json()).toEqual({ message: "Attachment unavailable" });

    // Knowledge disclosure refusal with knowledge_reference_unavailable also normalizes to identical 404 shape
    authorizeProjectRef.value = vi.fn(async () => {});
    authorizeMediaRef.value = vi.fn(async () => {
      throw new MaisterError("PRECONDITION", "Knowledge unavailable", {
        details: { reason: "knowledge_reference_unavailable" },
      });
    });
    const disclosure404 = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );
    expect(disclosure404.status).toBe(404);
    expect(await disclosure404.json()).toEqual({
      message: "Attachment unavailable",
    });
    authorizeMediaRef.value = vi.fn(async () => {});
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

    // Transient command_in_progress contention on view=preview is retried and succeeds with 200.
    readRuntimeObjectCallsRef.value = 0;
    readRuntimeObjectTransientBusyCountRef.value = 1;
    const retriedPreview = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );
    expect(retriedPreview.status).toBe(200);
    expect(readRuntimeObjectCallsRef.value).toBe(2);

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
    expect(authorizeAssistantRef.value).toHaveBeenCalledWith(
      expect.objectContaining({ id: runId, localPackageId: "pkg-1" }),
      "user-1",
      expect.objectContaining({ requireLock: false }),
      expect.anything(),
    );

    // Non-owner active member refused by assertLocalPackageAssistantActor -> 404
    authorizeAssistantRef.value = vi.fn(async () => {
      throw new MaisterError("UNAUTHORIZED", "assistant owned by another member");
    });
    const nonOwnerMemberRes = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );
    expect(nonOwnerMemberRes.status).toBe(404);
    authorizeAssistantRef.value = vi.fn(async () => {});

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
            `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview?view=original`,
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

    // 3. Post-wait authorization revocation after readRuntimeObjectContent/decode -> 404
    const validSha = createHash("sha256").update(objectBytesRef.value).digest("hex");
    attachmentRowRef.value = {
      ...attachmentRowRef.value,
      sha256: validSha,
    };
    let authCalls = 0;
    authorizeProjectRef.value = vi.fn(async () => {
      authCalls += 1;
      if (authCalls >= 2) {
        throw new MaisterError("UNAUTHORIZED", "revoked during decode wait");
      }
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
    expect(authCalls).toBe(2);
    authorizeProjectRef.value = vi.fn(async () => {});

    // 4. byteSize mismatch -> 404
    attachmentRowRef.value = {
      ...attachmentRowRef.value,
      byteSize: objectBytesRef.value.byteLength + 10,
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
    attachmentRowRef.value = {
      ...attachmentRowRef.value,
      byteSize: objectBytesRef.value.byteLength,
    };

    // 5. runtime_object_missing and runtime_object_deleted normalize to uniform 404
    for (const reason of ["runtime_object_missing", "runtime_object_deleted"] as const) {
      readRuntimeObjectErrorRef.value = new MaisterError(
        "PRECONDITION",
        `Object ${reason}`,
        { details: { reason } },
      );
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
    }
    readRuntimeObjectErrorRef.value = null;
    readRuntimeObjectTransientBusyCountRef.value = 0;
    readRuntimeObjectCallsRef.value = 0;
    openRuntimeObjectCallsRef.value = 0;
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

  it("IT-SID-06(c): rejects >8 MiB view=preview without fetching object bytes and streams view=original", async () => {
    const oversizedBytes = 8 * 1024 * 1024 + 1;
    const sha = createHash("sha256").update("fake-oversized").digest("hex");
    attachmentRowRef.value = {
      ...attachmentRowRef.value!,
      byteSize: oversizedBytes,
      sha256: sha,
      fileName: "huge-image.png",
      mimeType: "image/png",
    };
    readRuntimeObjectErrorRef.value = new Error("MUST NOT fetch bytes on oversized view=preview");

    const previewRes = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );
    expect(previewRes.status).toBe(413);
    expect(readRuntimeObjectCallsRef.value).toBe(0);
    expect(openRuntimeObjectCallsRef.value).toBe(0);

    // view=original streams >8 MiB through openRuntimeObjectContent without calling readRuntimeObjectContent
    readRuntimeObjectErrorRef.value = null;
    const oversizedBuf = Buffer.alloc(oversizedBytes, 0x5a);
    objectBytesRef.value = oversizedBuf;
    attachmentRowRef.value = {
      ...attachmentRowRef.value!,
      byteSize: oversizedBuf.byteLength,
      sha256: createHash("sha256").update(oversizedBuf).digest("hex"),
    };
    const originalRes = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview?view=original`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );
    expect(originalRes.status).toBe(200);
    expect(originalRes.headers.get("content-disposition")).toContain("attachment");
    expect(originalRes.headers.get("content-length")).toBe(String(oversizedBytes));
    expect(readRuntimeObjectCallsRef.value).toBe(0);
    expect(openRuntimeObjectCallsRef.value).toBe(1);
    const downloaded = new Uint8Array(await originalRes.arrayBuffer());
    expect(downloaded.byteLength).toBe(oversizedBytes);
  });

  it("allows exact 8 MiB previews, resolves null byteSize from the runtime object catalogue, and returns 404 (not 413) to unauthorized callers", async () => {
    const exactLimit = 8 * 1024 * 1024;
    const png = await makePng();
    // Pad a valid PNG with trailing bytes so byteSize is exactly 8 MiB while sniffRasterMediaType matches PNG.
    const exactPng = Buffer.concat([
      png,
      Buffer.alloc(exactLimit - png.byteLength, 0),
    ]);
    const exactSha = createHash("sha256").update(exactPng).digest("hex");

    objectBytesRef.value = exactPng;
    attachmentRowRef.value = {
      ...attachmentRowRef.value!,
      byteSize: exactLimit,
      sha256: exactSha,
      fileName: "exact-8mib.png",
      mimeType: "image/png",
    };

    const exactRes = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );

    expect(exactRes.status).toBe(200);
    expect(readRuntimeObjectCallsRef.value).toBe(1);

    // byteSize === null falls back to getRuntimeObjectForRun; >8 MiB catalogue size returns 413 without reading bytes.
    readRuntimeObjectCallsRef.value = 0;
    objectBytesRef.value = Buffer.alloc(exactLimit + 1, 0x01);
    attachmentRowRef.value = {
      ...attachmentRowRef.value!,
      byteSize: null as unknown as number,
      sha256: createHash("sha256").update(objectBytesRef.value).digest("hex"),
    };
    const nullSizeOver = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );

    expect(nullSizeOver.status).toBe(413);
    expect(await nullSizeOver.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "preview_too_large" },
    });
    expect(readRuntimeObjectCallsRef.value).toBe(0);

    // byteSize === null with <=8 MiB catalogue size proceeds to preview.
    objectBytesRef.value = png;
    attachmentRowRef.value = {
      ...attachmentRowRef.value!,
      byteSize: null as unknown as number,
      sha256: createHash("sha256").update(png).digest("hex"),
    };
    const nullSizeOk = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );

    expect(nullSizeOk.status).toBe(200);
    expect(readRuntimeObjectCallsRef.value).toBe(1);

    // Unauthorized caller requesting an >8 MiB attachment receives uniform 404, not 413 oracle.
    readRuntimeObjectCallsRef.value = 0;
    attachmentRowRef.value = {
      ...attachmentRowRef.value!,
      byteSize: exactLimit + 1,
    };
    authorizeProjectRef.value = vi.fn(async () => {
      throw new MaisterError("UNAUTHORIZED", "no access");
    });
    const unauthOversized = await GET(
      new Request(
        `http://localhost/api/scratch-runs/${runId}/attachments/${attachmentId}/preview`,
      ),
      { params: Promise.resolve({ runId, attachmentId }) },
    );

    expect(unauthOversized.status).toBe(404);
    expect(await unauthOversized.json()).toEqual({
      message: "Attachment unavailable",
    });
    expect(readRuntimeObjectCallsRef.value).toBe(0);
  });
});
