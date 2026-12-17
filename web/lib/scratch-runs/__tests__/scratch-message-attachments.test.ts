import type { NextRequest } from "next/server";

import { describe, expect, it } from "vitest";

import { scratchPromptContentBlocks } from "@/lib/scratch-runs/attachments";
import { parseScratchRequest } from "@/lib/scratch-runs/request";
import { scratchMessageInputSchema } from "@/lib/scratch-runs/types";

describe("IT-CLIP-04 & IT-EDGE-CLIP-01 Scratch multipart message parsing, CSRF guard, and empty-text blocks", () => {
  it("IT-CLIP-04 accepts image-only multipart Scratch messages and omits empty leading text block", async () => {
    const formData = new FormData();

    formData.set("payload", JSON.stringify({ content: "", attachments: [] }));
    formData.append(
      "files",
      new File([new Uint8Array([137, 80, 78, 71])], "pasted-image-1.png", {
        type: "image/png",
      }),
    );

    const req = new Request("http://localhost:3000/api/scratch-runs/run/messages", {
      method: "POST",
      headers: { origin: "http://localhost:3000" },
      body: formData,
    }) as NextRequest;

    const parsed = await parseScratchRequest(req, scratchMessageInputSchema);

    expect(parsed.body.content).toBe("");
    expect(parsed.uploadedFiles).toHaveLength(1);

    const blocks = scratchPromptContentBlocks("", [
      {
        kind: "uploaded_file",
        label: "pasted-image-1.png",
        value: "11111111-1111-4111-8111-111111111111",
        fileName: "pasted-image-1.png",
        mimeType: "image/png",
        byteSize: 4,
        sha256: "a".repeat(64),
        storagePath: null,
      },
    ]);

    expect(blocks).toEqual([
      {
        type: "runtime_object",
        objectId: "11111111-1111-4111-8111-111111111111",
        name: "pasted-image-1.png",
        mimeType: "image/png",
      },
    ]);

    // Still rejects empty content when no files are uploaded
    const emptyJson = new Request(
      "http://localhost:3000/api/scratch-runs/run/messages",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ content: "", attachments: [] }),
      },
    ) as NextRequest;

    await expect(
      parseScratchRequest(emptyJson, scratchMessageInputSchema),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "validation_error" },
    });
  });

  it("IT-EDGE-CLIP-01 refuses cross-site multipart requests with FORBIDDEN before parsing files", async () => {
    const formData = new FormData();

    formData.set("payload", JSON.stringify({ content: "hi", attachments: [] }));
    formData.append(
      "files",
      new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
        type: "image/png",
      }),
    );

    const crossSite = new Request(
      "http://localhost:3000/api/scratch-runs/run/messages",
      {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
        },
        body: formData,
      },
    ) as NextRequest;

    await expect(
      parseScratchRequest(crossSite, scratchMessageInputSchema),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "launch_interactive_origin_required" },
    });

    // Rejects cross-site text/plain CSRF bypass outright
    const textPlainCsrf = new Request(
      "http://localhost:3000/api/scratch-runs/run/messages",
      {
        method: "POST",
        headers: {
          "content-type": "text/plain;charset=UTF-8",
          origin: "https://evil.example",
        },
        body: JSON.stringify({ content: "csrf", attachments: [] }),
      },
    ) as NextRequest;

    await expect(
      parseScratchRequest(textPlainCsrf, scratchMessageInputSchema),
    ).rejects.toMatchObject({ code: "CONFIG" });

    // Fails fast with 413 payload_too_large before buffering oversized multipart bodies
    const oversizedMultipart = new Request(
      "http://localhost:3000/api/scratch-runs/run/messages",
      {
        method: "POST",
        headers: {
          "content-type": "multipart/form-data; boundary=----x",
          "content-length": String(150 * 1024 * 1024),
          origin: "http://localhost:3000",
        },
        body: "small",
      },
    ) as NextRequest;

    await expect(
      parseScratchRequest(oversizedMultipart, scratchMessageInputSchema),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "payload_too_large" },
    });

    // Rejects oversized multipart JSON payload (>512 KiB) before JSON.parse
    const bigPayloadForm = new FormData();
    bigPayloadForm.set(
      "payload",
      JSON.stringify({ content: "x".repeat(600 * 1024), attachments: [] }),
    );
    const bigPayloadReq = new Request(
      "http://localhost:3000/api/scratch-runs/run/messages",
      {
        method: "POST",
        headers: { origin: "http://localhost:3000" },
        body: bigPayloadForm,
      },
    ) as NextRequest;
    await expect(
      parseScratchRequest(bigPayloadReq, scratchMessageInputSchema),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "json_body_too_large" },
    });

    // Rejects duplicate multipart payload parts
    const dupPayloadForm = new FormData();
    dupPayloadForm.append("payload", JSON.stringify({ content: "a", attachments: [] }));
    dupPayloadForm.append("payload", JSON.stringify({ content: "b", attachments: [] }));
    const dupPayloadReq = new Request(
      "http://localhost:3000/api/scratch-runs/run/messages",
      {
        method: "POST",
        headers: { origin: "http://localhost:3000" },
        body: dupPayloadForm,
      },
    ) as NextRequest;
    await expect(
      parseScratchRequest(dupPayloadReq, scratchMessageInputSchema),
    ).rejects.toMatchObject({ code: "CONFIG" });
  });
});
