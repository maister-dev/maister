import type { NextRequest } from "next/server";

import { randomUUID } from "node:crypto";

import pino from "pino";
import { describe, expect, it } from "vitest";

import { scratchRouteErrorResponse } from "@/app/api/scratch-runs/scratch-route-error";
import { MaisterError } from "@/lib/errors";
import {
  resolveScratchAttachmentPath,
  safeUploadFileName,
} from "@/lib/scratch-runs/attachments";
import {
  SCRATCH_MAX_ATTACHMENT_LABEL_LENGTH,
  SCRATCH_MAX_ATTACHMENT_VALUE_LENGTH,
  SCRATCH_MAX_JSON_BODY_BYTES,
  SCRATCH_MAX_METADATA_ATTACHMENTS,
  SCRATCH_MAX_MIME_TYPE_LENGTH,
  SCRATCH_MAX_MULTIPART_BODY_BYTES,
  SCRATCH_MAX_ORIGINAL_FILENAME_LENGTH,
  SCRATCH_MAX_PROMPT_LENGTH,
  SCRATCH_MAX_SAFE_FILENAME_LENGTH,
  SCRATCH_MAX_UPLOAD_FILE_BYTES,
  SCRATCH_MAX_UPLOAD_FILES,
  SCRATCH_MAX_UPLOAD_TOTAL_BYTES,
  assertScratchLaunchIdempotencyKeys,
  assertScratchMessageIdempotencyKeys,
  compareScratchLaunchReplay,
  compareScratchMessageReplay,
  computeLegacyLaunchKeyDigest,
  computeScratchLaunchRequestDigest,
  computeScratchMessageRequestDigest,
  computeScratchTurnManifestDigest,
  normalizeScratchTurnInputs,
  normalizeScratchUploadMimeType,
  sanitizeScratchUploadFileName,
} from "@/lib/scratch-runs/canonical-input";
import { normalizeAddressedScratchSourceBranch } from "@/lib/scratch-runs/project-git-visibility";
import { parseScratchRequest } from "@/lib/scratch-runs/request";
import {
  scratchLaunchInputSchema,
  scratchMessageInputSchema,
} from "@/lib/scratch-runs/types";
import { throwScratchFileCapabilityRefusal } from "@/lib/scratch-runs/workspace-files";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

function baseLaunchPayload(overrides: Record<string, unknown> = {}) {
  return {
    projectId: PROJECT_ID,
    baseBranch: "main",
    prompt: "Check the architecture",
    attachments: [],
    ...overrides,
  };
}

function makeSpoofedFile(args: {
  name: string;
  declaredSize: number;
  actualBytes: Uint8Array;
  type?: string;
}): File {
  const file = new File([new Uint8Array(0)], args.name, {
    type: args.type ?? "application/octet-stream",
  });

  Object.defineProperty(file, "size", {
    value: args.declaredSize,
    configurable: true,
  });
  Object.defineProperty(file, "arrayBuffer", {
    value: async () =>
      args.actualBytes.buffer.slice(
        args.actualBytes.byteOffset,
        args.actualBytes.byteOffset + args.actualBytes.byteLength,
      ),
    configurable: true,
  });

  return file;
}

describe("UT-SID-09 canonical Scratch input validation, limits, replay digests, and error sanitization", () => {
  it("enforces exact schema limits and +1 rejections across launch and message inputs", () => {
    expect(SCRATCH_MAX_JSON_BODY_BYTES).toBe(512 * 1024);
    expect(SCRATCH_MAX_MULTIPART_BODY_BYTES).toBe(101 * 1024 * 1024);
    expect(SCRATCH_MAX_UPLOAD_FILES).toBe(10);
    expect(SCRATCH_MAX_UPLOAD_FILE_BYTES).toBe(25 * 1024 * 1024);
    expect(SCRATCH_MAX_UPLOAD_TOTAL_BYTES).toBe(100 * 1024 * 1024);
    expect(SCRATCH_MAX_METADATA_ATTACHMENTS).toBe(20);
    expect(SCRATCH_MAX_ATTACHMENT_LABEL_LENGTH).toBe(200);
    expect(SCRATCH_MAX_ATTACHMENT_VALUE_LENGTH).toBe(20_000);
    expect(SCRATCH_MAX_PROMPT_LENGTH).toBe(60_000);
    expect(SCRATCH_MAX_SAFE_FILENAME_LENGTH).toBe(160);

    // Exact boundary passes for launch
    const maxAttachments = Array.from(
      { length: SCRATCH_MAX_METADATA_ATTACHMENTS },
      () => ({
        kind: "text_note" as const,
        label: "L".repeat(SCRATCH_MAX_ATTACHMENT_LABEL_LENGTH),
        value: "V".repeat(SCRATCH_MAX_ATTACHMENT_VALUE_LENGTH),
      }),
    );
    const launchOk = scratchLaunchInputSchema.parse(
      baseLaunchPayload({
        prompt: "P".repeat(SCRATCH_MAX_PROMPT_LENGTH),
        attachments: maxAttachments,
        requestId: randomUUID(),
      }),
    );

    expect(launchOk.attachments).toHaveLength(20);
    expect(launchOk.prompt).toHaveLength(60_000);

    // Exact boundary passes for message
    const msgOk = scratchMessageInputSchema.parse({
      content: "C".repeat(SCRATCH_MAX_PROMPT_LENGTH),
      attachments: maxAttachments,
      requestId: randomUUID(),
    });

    expect(msgOk.attachments).toHaveLength(20);
    expect(msgOk.content).toHaveLength(60_000);

    // +1 rejections on prompt/content, metadata count, label, value
    expect(() =>
      scratchLaunchInputSchema.parse(
        baseLaunchPayload({
          prompt: "P".repeat(SCRATCH_MAX_PROMPT_LENGTH + 1),
        }),
      ),
    ).toThrow();
    expect(() =>
      scratchMessageInputSchema.parse({
        content: "C".repeat(SCRATCH_MAX_PROMPT_LENGTH + 1),
      }),
    ).toThrow();
    expect(() =>
      scratchLaunchInputSchema.parse(
        baseLaunchPayload({
          attachments: [
            ...maxAttachments,
            { kind: "text_note", value: "extra" },
          ],
        }),
      ),
    ).toThrow();
    expect(() =>
      scratchMessageInputSchema.parse({
        content: "ok",
        attachments: [...maxAttachments, { kind: "text_note", value: "extra" }],
      }),
    ).toThrow();
    expect(() =>
      scratchLaunchInputSchema.parse(
        baseLaunchPayload({
          attachments: [
            {
              kind: "text_note",
              label: "L".repeat(SCRATCH_MAX_ATTACHMENT_LABEL_LENGTH + 1),
              value: "ok",
            },
          ],
        }),
      ),
    ).toThrow();
    expect(() =>
      scratchMessageInputSchema.parse({
        content: "ok",
        attachments: [
          {
            kind: "text_note",
            value: "V".repeat(SCRATCH_MAX_ATTACHMENT_VALUE_LENGTH + 1),
          },
        ],
      }),
    ).toThrow();

    // 160 sanitized filename boundary
    const exact160 = "a".repeat(160);

    expect(safeUploadFileName(exact160)).toBe(exact160);
    expect(safeUploadFileName("a".repeat(161))).toHaveLength(160);
  });

  it("enforces JSON 512 KiB, multipart 101 MiB, empty launch prompt with uploads, and launchKey/requestId mutual exclusion", async () => {
    // 512 KiB exact JSON accepted vs 512 KiB + 1 rejected
    const baseJson = JSON.stringify(
      baseLaunchPayload({ prompt: "ok", attachments: [] }),
    );
    const exactPadding =
      SCRATCH_MAX_JSON_BODY_BYTES - Buffer.byteLength(baseJson, "utf8");
    const exactJsonBody = baseJson + " ".repeat(exactPadding);

    expect(Buffer.byteLength(exactJsonBody, "utf8")).toBe(
      SCRATCH_MAX_JSON_BODY_BYTES,
    );
    const exactJsonReq = new Request("http://localhost:3000/api/scratch-runs", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
      },
      body: exactJsonBody,
    }) as NextRequest;
    const parsedExact = await parseScratchRequest(
      exactJsonReq,
      scratchLaunchInputSchema,
    );

    expect(parsedExact.body.prompt).toBe("ok");

    const overJsonReq = new Request("http://localhost:3000/api/scratch-runs", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
      },
      body: `${exactJsonBody} `,
    }) as NextRequest;

    await expect(
      parseScratchRequest(overJsonReq, scratchLaunchInputSchema),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "json_body_too_large" },
    });

    // 101 MiB + 1 multipart rejected before buffering
    const overMultipartReq = new Request(
      "http://localhost:3000/api/scratch-runs",
      {
        method: "POST",
        headers: {
          "content-type": "multipart/form-data; boundary=----test",
          "content-length": String(SCRATCH_MAX_MULTIPART_BODY_BYTES + 1),
          origin: "http://localhost:3000",
        },
        body: "tiny",
      },
    ) as NextRequest;

    await expect(
      parseScratchRequest(overMultipartReq, scratchLaunchInputSchema),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "payload_too_large" },
    });

    // Empty initial prompt + uploaded files rejected 400 CONFIG at request boundary
    const emptyLaunchForm = new FormData();

    emptyLaunchForm.set(
      "payload",
      JSON.stringify(baseLaunchPayload({ prompt: "   " })),
    );
    emptyLaunchForm.append(
      "files",
      new File([new Uint8Array([1, 2, 3])], "note.txt", { type: "text/plain" }),
    );
    const emptyLaunchReq = new Request(
      "http://localhost:3000/api/scratch-runs",
      {
        method: "POST",
        headers: { origin: "http://localhost:3000" },
        body: emptyLaunchForm,
      },
    ) as NextRequest;

    await expect(
      parseScratchRequest(emptyLaunchReq, scratchLaunchInputSchema),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "validation_error" },
    });

    // launchKey + requestId mutual exclusion -> 400 CONFIG
    const bothKeysReq = new Request("http://localhost:3000/api/scratch-runs", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:3000",
      },
      body: JSON.stringify(
        baseLaunchPayload({
          launchKey: randomUUID(),
          requestId: randomUUID(),
        }),
      ),
    }) as NextRequest;

    await expect(
      parseScratchRequest(bothKeysReq, scratchLaunchInputSchema),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "validation_error" },
    });
    expect(() =>
      assertScratchLaunchIdempotencyKeys({
        launchKey: randomUUID(),
        requestId: randomUUID(),
      }),
    ).toThrow(
      expect.objectContaining({
        code: "CONFIG",
        details: { reason: "validation_error" },
      }),
    );
    expect(() =>
      assertScratchMessageIdempotencyKeys({
        requestId: randomUUID(),
        viaOperationId: "scratch-ask:123",
      }),
    ).toThrow(
      expect.objectContaining({
        code: "CONFIG",
        details: { reason: "validation_error" },
      }),
    );
  });

  it("validates actual post-arrayBuffer byte lengths (not spoofed file.size) for 25 MiB per-file and 100 MiB total limits", async () => {
    // 10 files accepted, 11 files rejected with sanitized reason
    const tenForm = new FormData();

    tenForm.set("payload", JSON.stringify(baseLaunchPayload()));
    for (let i = 0; i < 10; i++) {
      tenForm.append(
        "files",
        new File(["ok"], `file-${i}.txt`, { type: "text/plain" }),
      );
    }
    const tenParsed = await parseScratchRequest(
      new Request("http://localhost:3000/api/scratch-runs", {
        method: "POST",
        headers: { origin: "http://localhost:3000" },
        body: tenForm,
      }) as NextRequest,
      scratchLaunchInputSchema,
    );

    expect(tenParsed.uploadedFiles).toHaveLength(10);

    const elevenForm = new FormData();

    elevenForm.set("payload", JSON.stringify(baseLaunchPayload()));
    for (let i = 0; i < 11; i++) {
      elevenForm.append("files", new File(["ok"], `secret-count-${i}.txt`));
    }
    let countErr: unknown;

    try {
      await parseScratchRequest(
        new Request("http://localhost:3000/api/scratch-runs", {
          method: "POST",
          headers: { origin: "http://localhost:3000" },
          body: elevenForm,
        }) as NextRequest,
        scratchLaunchInputSchema,
      );
    } catch (err) {
      countErr = err;
    }
    expect(countErr).toBeInstanceOf(MaisterError);
    expect((countErr as MaisterError).code).toBe("PRECONDITION");
    expect((countErr as MaisterError).details?.reason).toBe(
      "file_limit_exceeded",
    );

    // Spoofed file.size = 10 while actual arrayBuffer() is 25 MiB + 1 -> rejected without echoing filename
    const secretFileCanary = "top-secret-canary-file-998877.bin";
    const oversizedBytes = new Uint8Array(SCRATCH_MAX_UPLOAD_FILE_BYTES + 1);
    const spoofedSingle = makeSpoofedFile({
      name: secretFileCanary,
      declaredSize: 10,
      actualBytes: oversizedBytes,
    });
    const fakeFormSingle = {
      getAll: (key: string) => {
        if (key === "payload") return [JSON.stringify(baseLaunchPayload())];
        if (key === "files") return [spoofedSingle];

        return [];
      },
    } as unknown as FormData;
    const reqSingle = {
      headers: new Headers({
        "content-type": "multipart/form-data; boundary=----spoof",
        origin: "http://localhost:3000",
      }),
      url: "http://localhost:3000/api/scratch-runs",
      formData: async () => fakeFormSingle,
    } as unknown as NextRequest;

    let singleErr: unknown;

    try {
      await parseScratchRequest(reqSingle, scratchLaunchInputSchema);
    } catch (err) {
      singleErr = err;
    }
    expect(singleErr).toBeInstanceOf(MaisterError);
    expect((singleErr as MaisterError).code).toBe("PRECONDITION");
    expect((singleErr as MaisterError).details?.reason).toBe(
      "file_limit_exceeded",
    );
    expect((singleErr as MaisterError).message).not.toContain(secretFileCanary);

    // Spoofed aggregate: 4 x 25 MiB + 1 B across 5 files where declared size is 1 each -> rejected
    const chunk25 = new Uint8Array(SCRATCH_MAX_UPLOAD_FILE_BYTES);
    const spoofedAggregate = [
      makeSpoofedFile({ name: "a.bin", declaredSize: 1, actualBytes: chunk25 }),
      makeSpoofedFile({ name: "b.bin", declaredSize: 1, actualBytes: chunk25 }),
      makeSpoofedFile({ name: "c.bin", declaredSize: 1, actualBytes: chunk25 }),
      makeSpoofedFile({ name: "d.bin", declaredSize: 1, actualBytes: chunk25 }),
      makeSpoofedFile({
        name: "e.bin",
        declaredSize: 1,
        actualBytes: new Uint8Array(1),
      }),
    ];
    const fakeFormAgg = {
      getAll: (key: string) => {
        if (key === "payload") return [JSON.stringify(baseLaunchPayload())];
        if (key === "files") return spoofedAggregate;

        return [];
      },
    } as unknown as FormData;
    const reqAgg = {
      headers: new Headers({
        "content-type": "multipart/form-data; boundary=----spoof",
        origin: "http://localhost:3000",
      }),
      url: "http://localhost:3000/api/scratch-runs",
      formData: async () => fakeFormAgg,
    } as unknown as NextRequest;

    await expect(
      parseScratchRequest(reqAgg, scratchLaunchInputSchema),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "file_limit_exceeded" },
    });
  });

  it("computes deterministic order-sensitive canonical digests and sanitized replay conflict errors", () => {
    const fileA = {
      fileName: "My Notes (1).txt",
      mimeType: "text/plain",
      byteSize: 5,
      bytes: new TextEncoder().encode("alpha"),
    };
    const fileB = {
      fileName: "data.bin",
      mimeType: "application/octet-stream",
      byteSize: 4,
      bytes: new Uint8Array([1, 2, 3, 4]),
    };

    const normalized = normalizeScratchTurnInputs({
      attachments: [
        { kind: "file_path", label: "Entry", value: "src/index.ts" },
        { kind: "text_note", value: "keep careful" },
      ],
      uploadedFiles: [fileA, fileB],
    });

    expect(normalized.map((item) => [item.ordinal, item.kind])).toEqual([
      [0, "file_path"],
      [1, "text_note"],
      [2, "uploaded_file"],
      [3, "uploaded_file"],
    ]);
    expect(normalized[2]).toMatchObject({
      kind: "uploaded_file",
      fileName: "My-Notes-1-.txt",
      originalFileName: "My Notes (1).txt",
      byteSize: 5,
    });

    const manifest1 = computeScratchTurnManifestDigest(normalized);
    const manifestReordered = computeScratchTurnManifestDigest(
      normalizeScratchTurnInputs({
        attachments: [
          { kind: "text_note", value: "keep careful" },
          { kind: "file_path", label: "Entry", value: "src/index.ts" },
        ],
        uploadedFiles: [fileA, fileB],
      }),
    );

    expect(manifest1).toMatch(/^[0-9a-f]{64}$/);
    expect(manifestReordered).not.toBe(manifest1);

    const launchBody = scratchLaunchInputSchema.parse(
      baseLaunchPayload({
        placement: { kind: "anyEligible" },
        visibility: "private",
        attachments: [{ kind: "file_path", value: "README.md" }],
        requestId: randomUUID(),
      }),
    );
    const d1 = computeScratchLaunchRequestDigest({
      body: launchBody,
      effectiveVisibility: "private",
      uploadedFiles: [fileA],
    });
    const d1Repeat = computeScratchLaunchRequestDigest({
      body: { ...launchBody },
      effectiveVisibility: "private",
      uploadedFiles: [fileA],
    });

    expect(d1).toBe(d1Repeat);

    const dChangedPlacement = computeScratchLaunchRequestDigest({
      body: {
        ...launchBody,
        placement: { kind: "pinned", executionHostId: "host-1" },
      },
      effectiveVisibility: "private",
      uploadedFiles: [fileA],
    });

    expect(dChangedPlacement).not.toBe(d1);

    const dChangedFileBytes = computeScratchLaunchRequestDigest({
      body: launchBody,
      effectiveVisibility: "private",
      uploadedFiles: [{ ...fileA, bytes: new TextEncoder().encode("alphb") }],
    });

    expect(dChangedFileBytes).not.toBe(d1);

    // Sensitivity across effectiveVisibility, originalFileName, mimeType, and sourceProvenance
    expect(
      computeScratchLaunchRequestDigest({
        body: launchBody,
        effectiveVisibility: "project",
        uploadedFiles: [fileA],
      }),
    ).not.toBe(d1);
    expect(
      computeScratchLaunchRequestDigest({
        body: launchBody,
        effectiveVisibility: "private",
        uploadedFiles: [{ ...fileA, fileName: "My Notes (2).txt" }],
      }),
    ).not.toBe(d1);
    expect(
      computeScratchLaunchRequestDigest({
        body: launchBody,
        effectiveVisibility: "private",
        uploadedFiles: [{ ...fileA, mimeType: "text/markdown" }],
      }),
    ).not.toBe(d1);
    expect(
      computeScratchLaunchRequestDigest({
        body: launchBody,
        effectiveVisibility: "private",
        uploadedFiles: [
          {
            ...fileA,
            sourceProvenance: {
              kind: "live_preview_capture",
              version: 1,
              surface: "preview",
              viewport: { width: 1280, height: 720 },
            } as unknown as import("@/lib/product-workspace/live-preview-capture").LivePreviewCapture,
          },
        ],
      }),
    ).not.toBe(d1);

    // Pre-0507 legacy launchKey digest compatibility and storedDigest: null conflict
    const legacyDigest = computeLegacyLaunchKeyDigest({
      body: { projectId: launchBody.projectId, prompt: launchBody.prompt },
      uploadedFiles: [fileA],
    });

    expect(legacyDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(
      compareScratchLaunchReplay({
        keyKind: "launch_key",
        storedDigest: legacyDigest,
        incomingDigest: d1,
        legacyDigests: [legacyDigest],
      }),
    ).toBe("legacy_match");
    expect(() =>
      compareScratchLaunchReplay({
        keyKind: "launch_key",
        storedDigest: null,
        incomingDigest: d1,
        legacyDigests: [legacyDigest],
      }),
    ).toThrow(
      expect.objectContaining({
        code: "CONFLICT",
        details: { reason: "launch_key_conflict" },
      }),
    );
    expect(() =>
      compareScratchMessageReplay({
        storedDigest: null,
        incomingDigest: d1,
      }),
    ).toThrow(
      expect.objectContaining({
        code: "CONFLICT",
        details: { reason: "request_id_conflict" },
      }),
    );

    // Replay match vs sanitized CONFLICT reason
    expect(
      compareScratchLaunchReplay({
        keyKind: "request_id",
        storedDigest: d1,
        incomingDigest: d1Repeat,
      }),
    ).toBe("match");

    expect(() =>
      compareScratchLaunchReplay({
        keyKind: "request_id",
        storedDigest: d1,
        incomingDigest: dChangedPlacement,
      }),
    ).toThrow(MaisterError);
    try {
      compareScratchLaunchReplay({
        keyKind: "request_id",
        storedDigest: d1,
        incomingDigest: dChangedPlacement,
      });
      expect.unreachable("expected request_id conflict");
    } catch (err) {
      expect((err as MaisterError).code).toBe("CONFLICT");
      expect((err as MaisterError).details?.reason).toBe("request_id_conflict");
    }

    try {
      compareScratchLaunchReplay({
        keyKind: "launch_key",
        storedDigest: d1,
        incomingDigest: dChangedPlacement,
      });
      expect.unreachable("expected launch_key conflict");
    } catch (err) {
      expect((err as MaisterError).code).toBe("CONFLICT");
      expect((err as MaisterError).details?.reason).toBe("launch_key_conflict");
    }

    // Message canonical digest & replay comparison
    const msgBody = scratchMessageInputSchema.parse({
      content: "Follow-up question",
      attachments: [{ kind: "file_path", value: "src/app.ts" }],
      requestId: randomUUID(),
    });
    const m1 = computeScratchMessageRequestDigest({
      body: msgBody,
      uploadedFiles: [fileA],
    });
    const m2 = computeScratchMessageRequestDigest({
      body: { ...msgBody, content: "Different follow-up" },
      uploadedFiles: [fileA],
    });

    expect(
      compareScratchMessageReplay({ storedDigest: m1, incomingDigest: m1 }),
    ).toBe("match");
    try {
      compareScratchMessageReplay({ storedDigest: m1, incomingDigest: m2 });
      expect.unreachable("expected conflict");
    } catch (err) {
      expect((err as MaisterError).code).toBe("CONFLICT");
      expect((err as MaisterError).details?.reason).toBe("request_id_conflict");
    }
  });

  it("leaks zero raw filenames, paths, or hashes across validation errors and HTTP error responses", async () => {
    const filenameCanary = "canary-secret-filename-7741.pem";
    const pathCanary = "../../canary-secret-path-8822/.env";
    const hashCanary = "f".repeat(64);
    const silentLog = pino({ enabled: false });

    const errors: unknown[] = [];

    try {
      safeUploadFileName(`../${filenameCanary}`);
    } catch (err) {
      errors.push(err);
    }

    try {
      resolveScratchAttachmentPath({
        value: pathCanary,
        projectRepoPath: "/tmp/repo",
        worktreePath: "/tmp/wt",
      });
    } catch (err) {
      errors.push(err);
    }

    // Invalid schema value containing canary should not echo canary in error message
    try {
      await parseScratchRequest(
        new Request("http://localhost:3000/api/scratch-runs", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://localhost:3000",
          },
          body: JSON.stringify({
            projectId: pathCanary,
            baseBranch: filenameCanary,
            linkedIssueUrl: `not-a-url-${hashCanary}`,
          }),
        }) as NextRequest,
        scratchLaunchInputSchema,
      );
      expect.unreachable("expected validation error");
    } catch (err) {
      expect(err).toMatchObject({
        code: "CONFIG",
        details: { reason: "validation_error" },
      });
      errors.push(err);
    }

    // Oversized file error via FormData
    const bigFile = new File([new Uint8Array(0)], filenameCanary);

    Object.defineProperty(bigFile, "size", {
      value: SCRATCH_MAX_UPLOAD_FILE_BYTES + 1,
    });
    const bigForm = {
      getAll: (key: string) => {
        if (key === "payload") return [JSON.stringify(baseLaunchPayload())];
        if (key === "files") return [bigFile];

        return [];
      },
    } as unknown as FormData;

    try {
      await parseScratchRequest(
        {
          headers: new Headers({
            "content-type": "multipart/form-data; boundary=----b",
            origin: "http://localhost:3000",
          }),
          url: "http://localhost:3000/api/scratch-runs",
          formData: async () => bigForm,
        } as unknown as NextRequest,
        scratchLaunchInputSchema,
      );
    } catch (err) {
      errors.push(err);
    }

    try {
      compareScratchLaunchReplay({
        keyKind: "request_id",
        storedDigest: hashCanary,
        incomingDigest: "a".repeat(64),
      });
    } catch (err) {
      errors.push(err);
    }

    try {
      compareScratchMessageReplay({
        storedDigest: hashCanary,
        incomingDigest: "b".repeat(64),
      });
    } catch (err) {
      errors.push(err);
    }

    expect(errors).toHaveLength(6);
    for (const err of errors) {
      expect(err).toBeInstanceOf(MaisterError);
      const msg = (err as MaisterError).message;

      expect(msg).not.toContain(filenameCanary);
      expect(msg).not.toContain(pathCanary);
      expect(msg).not.toContain(hashCanary);

      const res = scratchRouteErrorResponse(err, {
        log: silentLog,
        route: "POST /api/scratch-runs",
      });
      const text = await res.text();

      expect(text).not.toContain(filenameCanary);
      expect(text).not.toContain(pathCanary);
      expect(text).not.toContain(hashCanary);
    }
  });

  it("wraps lone UTF-16 surrogates in canonical digests as 400 CONFIG validation_error", () => {
    const silentLog = pino({ enabled: false });
    const badPrompt = "prefix-\ud800-suffix";
    const launchBody = scratchLaunchInputSchema.parse(
      baseLaunchPayload({ prompt: badPrompt }),
    );

    let caught: unknown;

    try {
      computeScratchLaunchRequestDigest({
        body: launchBody,
        effectiveVisibility: "private",
      });
      expect.unreachable("expected CONFIG for lone UTF-16 surrogate");
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MaisterError);
    expect(caught).toMatchObject({
      code: "CONFIG",
      details: { reason: "validation_error" },
    });
    const res = scratchRouteErrorResponse(caught, {
      log: silentLog,
      route: "POST /api/scratch-runs",
    });

    expect(res.status).toBe(400);
  });

  it("rejects >10 multipart files before scanning livePreviewCapture parts", async () => {
    const queriedKeys: string[] = [];
    const manyFiles = Array.from({ length: SCRATCH_MAX_UPLOAD_FILES + 5 }, (_, i) =>
      new File(["x"], `f-${i}.txt`, { type: "text/plain" }),
    );
    const fakeForm = {
      getAll: (key: string) => {
        queriedKeys.push(key);
        if (key === "payload") return [JSON.stringify(baseLaunchPayload())];
        if (key === "files") return manyFiles;

        return [];
      },
    } as unknown as FormData;
    const req = {
      headers: new Headers({
        "content-type": "multipart/form-data; boundary=----many",
        origin: "http://localhost:3000",
      }),
      url: "http://localhost:3000/api/scratch-runs",
      formData: async () => fakeForm,
    } as unknown as NextRequest;

    await expect(
      parseScratchRequest(req, scratchLaunchInputSchema),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "file_limit_exceeded" },
    });
    expect(queriedKeys.some((k) => k.startsWith("livePreviewCapture."))).toBe(
      false,
    );
  });

  it("checks control characters before trimming and enforces the 255-char originalFileName bound", () => {
    expect(SCRATCH_MAX_ORIGINAL_FILENAME_LENGTH).toBe(255);

    for (const bad of ["\nfoo.txt", "foo.txt\t", "\rbar.txt", "a\u0000b.txt", "a\u007fb.txt"]) {
      expect(() => sanitizeScratchUploadFileName(bad)).toThrow(MaisterError);
      try {
        sanitizeScratchUploadFileName(bad);
        expect.unreachable("expected control character rejection");
      } catch (err) {
        expect(err).toMatchObject({
          code: "PRECONDITION",
          details: { reason: "invalid_file_reference" },
        });
      }
    }

    const exact255 = `${"a".repeat(251)}.txt`;

    expect(exact255).toHaveLength(255);
    expect(sanitizeScratchUploadFileName(exact255)).toHaveLength(
      SCRATCH_MAX_SAFE_FILENAME_LENGTH,
    );

    const over256 = `${"a".repeat(252)}.txt`;
    const padded256 = ` ${exact255}`;
    const trailingPadded256 = `${exact255} `;

    for (const tooLong of [over256, padded256, trailingPadded256]) {
      expect(tooLong).toHaveLength(256);
      try {
        sanitizeScratchUploadFileName(tooLong);
        expect.unreachable("expected 256-char filename rejection");
      } catch (err) {
        expect(err).toMatchObject({
          code: "PRECONDITION",
          details: { reason: "invalid_file_reference" },
        });
      }
    }
  });

  it("rejects root '.' and nested worktree root aliases while allowing dotfiles like '..env'", () => {
    expect(() =>
      resolveScratchAttachmentPath({
        value: ".",
        projectRepoPath: "/tmp/repo",
        worktreePath: "/tmp/wt",
      }),
    ).toThrow(
      expect.objectContaining({
        code: "PRECONDITION",
        details: { reason: "invalid_file_reference" },
      }),
    );

    expect(
      resolveScratchAttachmentPath({
        value: "..env",
        projectRepoPath: "/tmp/repo",
        worktreePath: "/tmp/wt",
      }),
    ).toBe("/tmp/wt/..env");

    // Nested worktree inside repo must still reject '.' and '../wt' aliases to its root
    // as well as the enclosing repo root itself.
    for (const bad of [".", "./", "../wt", "..", "../.git/config", ".git/HEAD"]) {
      try {
        resolveScratchAttachmentPath({
          value: bad,
          projectRepoPath: "/tmp/repo",
          worktreePath: "/tmp/repo/wt",
        });
        expect.unreachable(`expected rejection for ${bad}`);
      } catch (err) {
        expect(err).toMatchObject({
          code: "PRECONDITION",
          details: { reason: "invalid_file_reference" },
        });
      }
    }
  });

  it("enforces direct normalizeScratchTurnInputs limits and upload MIME type bounds", () => {
    expect(() =>
      normalizeScratchTurnInputs({
        attachments: Array.from(
          { length: SCRATCH_MAX_METADATA_ATTACHMENTS + 1 },
          (_, i) => ({ kind: "text_note" as const, value: `n-${i}` }),
        ),
      }),
    ).toThrow(
      expect.objectContaining({
        code: "PRECONDITION",
        details: { reason: "file_limit_exceeded" },
      }),
    );

    expect(() =>
      normalizeScratchTurnInputs({
        uploadedFiles: Array.from(
          { length: SCRATCH_MAX_UPLOAD_FILES + 1 },
          (_, i) => ({
            fileName: `f-${i}.txt`,
            mimeType: "text/plain",
            byteSize: 1,
            bytes: new Uint8Array([1]),
          }),
        ),
      }),
    ).toThrow(
      expect.objectContaining({
        code: "PRECONDITION",
        details: { reason: "file_limit_exceeded" },
      }),
    );

    expect(() =>
      normalizeScratchTurnInputs({
        uploadedFiles: [
          {
            fileName: "huge.bin",
            mimeType: "application/octet-stream",
            byteSize: 1,
            bytes: new Uint8Array(SCRATCH_MAX_UPLOAD_FILE_BYTES + 1),
          },
        ],
      }),
    ).toThrow(
      expect.objectContaining({
        code: "PRECONDITION",
        details: { reason: "file_limit_exceeded" },
      }),
    );

    const chunk21 = new Uint8Array(21 * 1024 * 1024);

    expect(() =>
      normalizeScratchTurnInputs({
        uploadedFiles: Array.from({ length: 5 }, (_, i) => ({
          fileName: `part-${i}.bin`,
          mimeType: "application/octet-stream",
          byteSize: chunk21.byteLength,
          bytes: chunk21,
        })),
      }),
    ).toThrow(
      expect.objectContaining({
        code: "PRECONDITION",
        details: { reason: "file_limit_exceeded" },
      }),
    );

    expect(normalizeScratchUploadMimeType("")).toBe("application/octet-stream");
    expect(
      normalizeScratchUploadMimeType("a".repeat(SCRATCH_MAX_MIME_TYPE_LENGTH)),
    ).toHaveLength(SCRATCH_MAX_MIME_TYPE_LENGTH);
    for (const badMime of [
      "a".repeat(SCRATCH_MAX_MIME_TYPE_LENGTH + 1),
      "text/plain\nX-Injected: 1",
      "text/plain\u0000",
    ]) {
      expect(() => normalizeScratchUploadMimeType(badMime)).toThrow(
        expect.objectContaining({
          code: "CONFIG",
          details: { reason: "validation_error" },
        }),
      );
    }
  });

  it("preserves capability refusal reasons in workspace-files and forwards workspace_file_ref_unsupported", async () => {
    const silentLog = pino({ enabled: false });

    expect(() =>
      throwScratchFileCapabilityRefusal("workspace_file_ref_unsupported"),
    ).toThrow(
      expect.objectContaining({
        code: "PRECONDITION",
        details: { reason: "workspace_file_ref_unsupported" },
      }),
    );
    expect(() =>
      throwScratchFileCapabilityRefusal("outbound_lease_inactive"),
    ).toThrow(
      expect.objectContaining({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "outbound_lease_inactive" },
      }),
    );
    expect(() =>
      throwScratchFileCapabilityRefusal("evidence_stale_or_missing"),
    ).toThrow(
      expect.objectContaining({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "evidence_stale_or_missing" },
      }),
    );

    let thrown: unknown;

    try {
      throwScratchFileCapabilityRefusal("workspace_file_ref_unsupported");
    } catch (err) {
      thrown = err;
    }
    const res = scratchRouteErrorResponse(thrown, {
      log: silentLog,
      route: "POST /api/scratch-runs/[runId]/messages",
    });

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "workspace_file_ref_unsupported" },
    });
  });

  it("rejects remotes/ shorthand, case variants of HEAD/refs, and 64-hex SHA-256 OIDs in normalizeAddressedScratchSourceBranch", () => {
    expect(normalizeAddressedScratchSourceBranch("main")).toBe("main");
    expect(normalizeAddressedScratchSourceBranch("REFS/HEADS/main")).toBe(
      "main",
    );
    expect(normalizeAddressedScratchSourceBranch("head")).toBeNull();
    expect(normalizeAddressedScratchSourceBranch("REFS/tags/v1")).toBeNull();
    expect(
      normalizeAddressedScratchSourceBranch(
        "remotes/origin/maister/private-scratch/abc",
      ),
    ).toBeNull();
    expect(normalizeAddressedScratchSourceBranch("a".repeat(40))).toBeNull();
    expect(normalizeAddressedScratchSourceBranch("a".repeat(64))).toBeNull();
  });
});
