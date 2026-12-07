import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";

import {
  computeDialogueAttachmentDigest,
  DIALOGUE_MAX_FILE_BYTES,
  DIALOGUE_MAX_FILES,
  parseDialogueMultipartRequest,
  serveDialogueAttachmentResponse,
  validateDialogueImages,
} from "@/lib/attachments/dialogue-attachments";
import * as mediaRepresentation from "@/lib/execution-host/media-representation";
import { isMaisterError } from "@/lib/errors";

async function makePngBuffer(width = 8, height = 8, r = 200): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 4, background: { r, g: 80, b: 40, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

async function makeJpegWithExif(): Promise<Buffer> {
  return sharp({
    create: { width: 12, height: 10, channels: 3, background: { r: 20, g: 120, b: 220 } },
  })
    .withMetadata({ exif: { IFD0: { ImageDescription: "secret-exif-note" } } })
    .jpeg()
    .toBuffer();
}

function makeMultipartRequest(
  payload: unknown,
  files: File[],
  headers: Record<string, string> = { origin: "http://localhost:3000" },
): Request {
  const form = new FormData();
  form.set("payload", JSON.stringify(payload));
  for (const file of files) {
    form.append("files", file);
  }
  return new Request("http://localhost:3000/api/librarian/messages", {
    method: "POST",
    headers,
    body: form,
  });
}

describe("dialogue-attachments unit service", () => {
  it("IT-EDGE-CLIP-01 rejects cross-site multipart requests with UNAUTHORIZED (403 CSRF)", async () => {
    const png = await makePngBuffer();
    const file = new File([new Uint8Array(png)], "shot.png", { type: "image/png" });

    const crossOriginReq = makeMultipartRequest({ body: "hi" }, [file], {
      origin: "https://evil.example",
    });
    await expect(
      parseDialogueMultipartRequest(crossOriginReq, (raw) => raw as { body: string }),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "launch_interactive_origin_required" },
    });

    const crossSiteFetchReq = makeMultipartRequest({ body: "hi" }, [file], {
      origin: "http://localhost:3000",
      "sec-fetch-site": "cross-site",
    });
    await expect(
      parseDialogueMultipartRequest(crossSiteFetchReq, (raw) => raw as { body: string }),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "launch_interactive_origin_required" },
    });
  });

  it("IT-CLIP-08 parses JSON passthrough and enforces multipart file count & size bounds", async () => {
    const jsonReq = new Request("http://localhost:3000/api/librarian/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: "hello" }),
    });
    const parsedJson = await parseDialogueMultipartRequest(
      jsonReq,
      (raw) => raw as { body: string },
    );
    expect(parsedJson).toEqual({ payload: { body: "hello" }, files: [], isMultipart: false });

    const png = await makePngBuffer();
    const sevenFiles = Array.from(
      { length: DIALOGUE_MAX_FILES + 1 },
      (_, idx) => new File([new Uint8Array(png)], `shot-${idx}.png`, { type: "image/png" }),
    );
    const tooManyReq = makeMultipartRequest({ body: "" }, sevenFiles);
    await expect(
      parseDialogueMultipartRequest(tooManyReq, (raw) => raw),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "invalid_media" },
    });

    const oversized = new File([new Uint8Array(DIALOGUE_MAX_FILE_BYTES + 1)], "huge.png", {
      type: "image/png",
    });
    const oversizedReq = makeMultipartRequest({ body: "" }, [oversized]);
    await expect(
      parseDialogueMultipartRequest(oversizedReq, (raw) => raw),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "invalid_media" },
    });

    // Cross-site text/plain CSRF bypass must be rejected outright
    const textPlainReq = new Request("http://localhost:3000/api/librarian/messages", {
      method: "POST",
      headers: {
        "content-type": "text/plain;charset=UTF-8",
        origin: "https://evil.example",
      },
      body: JSON.stringify({ body: "csrf" }),
    });
    await expect(
      parseDialogueMultipartRequest(textPlainReq, (raw) => raw),
    ).rejects.toMatchObject({ code: "CONFIG" });

    // Oversized Content-Length fails fast with 413 payload_too_large before buffering
    const hugeHeaderReq = new Request("http://localhost:3000/api/librarian/messages", {
      method: "POST",
      headers: {
        "content-type": "multipart/form-data; boundary=----x",
        "content-length": String(50 * 1024 * 1024),
        origin: "http://localhost:3000",
      },
      body: "small",
    });
    await expect(
      parseDialogueMultipartRequest(hugeHeaderReq, (raw) => raw),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "payload_too_large" },
    });

    // Headerless streaming overflow (no Content-Length) aborts at streaming byte cap
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const streamingBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 26) {
          controller.close();
          return;
        }
        sent += 1;
        controller.enqueue(chunk);
      },
    });
    const streamingReq = new Request("http://localhost:3000/api/librarian/messages", {
      method: "POST",
      headers: {
        "content-type": "multipart/form-data; boundary=----stream",
        origin: "http://localhost:3000",
      },
      body: streamingBody,
      duplex: "half",
    } as RequestInit);
    await expect(
      parseDialogueMultipartRequest(streamingReq, (raw) => raw),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "payload_too_large" },
    });

    // Oversized multipart payload JSON (>256 KiB) fails with json_body_too_large before JSON.parse
    const bigPayloadForm = new FormData();
    bigPayloadForm.set("payload", JSON.stringify({ pad: "x".repeat(300 * 1024) }));
    const bigPayloadReq = new Request("http://localhost:3000/api/librarian/messages", {
      method: "POST",
      headers: { origin: "http://localhost:3000" },
      body: bigPayloadForm,
    });
    await expect(
      parseDialogueMultipartRequest(bigPayloadReq, (raw) => raw),
    ).rejects.toMatchObject({
      code: "CONFIG",
      details: { reason: "json_body_too_large" },
    });

    // Duplicate multipart payload fields are rejected as CONFIG
    const dupPayloadForm = new FormData();
    dupPayloadForm.append("payload", JSON.stringify({ a: 1 }));
    dupPayloadForm.append("payload", JSON.stringify({ a: 2 }));
    const dupPayloadReq = new Request("http://localhost:3000/api/librarian/messages", {
      method: "POST",
      headers: { origin: "http://localhost:3000" },
      body: dupPayloadForm,
    });
    await expect(
      parseDialogueMultipartRequest(dupPayloadReq, (raw) => raw),
    ).rejects.toMatchObject({ code: "CONFIG" });
  });

  it("IT-EDGE-CLIP-02 validates 6 PNGs sequentially without decoder_busy, strips EXIF, dedups filenames, and rejects corrupt/0-byte media with invalid_media", async () => {
    const sixFiles = await Promise.all(
      Array.from({ length: 6 }, async (_, idx) => {
        const buf = await makePngBuffer(10 + idx, 10 + idx, 50 + idx * 20);
        return new File([new Uint8Array(buf)], "image.png", { type: "image/png" });
      }),
    );

    const result = await validateDialogueImages(sixFiles);
    expect(result.images).toHaveLength(6);
    expect(result.attachmentDigest).toMatch(/^[a-f0-9]{64}$/);
    const names = result.images.map((i) => i.fileName);
    expect(new Set(names).size).toBe(6);
    expect(result.images.map((i) => i.ordinal)).toEqual([0, 1, 2, 3, 4, 5]);

    // Deterministic digest
    const repeatDigest = computeDialogueAttachmentDigest(result.images);
    expect(repeatDigest).toBe(result.attachmentDigest);
    expect(computeDialogueAttachmentDigest([])).toBeNull();

    // EXIF stripped from JPEG
    const exifJpeg = await makeJpegWithExif();
    expect(exifJpeg.includes(Buffer.from("secret-exif-note"))).toBe(true);
    const jpegRes = await validateDialogueImages([
      new File([new Uint8Array(exifJpeg)], "photo.jpg", { type: "image/jpeg" }),
    ]);
    expect(jpegRes.images[0]?.verifiedMediaType).toBe("image/jpeg");
    expect(jpegRes.images[0]?.bytes.includes(Buffer.from("secret-exif-note"))).toBe(false);

    // 0-byte and corrupt payloads fail with invalid_media
    const emptyFile = new File([], "empty.png", { type: "image/png" });
    try {
      await validateDialogueImages([emptyFile]);
      throw new Error("Expected invalid_media");
    } catch (err) {
      expect(isMaisterError(err)).toBe(true);
      if (isMaisterError(err)) {
        expect(err.details?.reason).toBe("invalid_media");
      }
    }

    const corruptFile = new File([Buffer.from("not-an-image")], "corrupt.png", {
      type: "image/png",
    });
    await expect(validateDialogueImages([corruptFile])).rejects.toMatchObject({
      details: { reason: "invalid_media" },
    });

    // Dimension > 4096px fails with 422 invalid_media (EDGE-CLIP-02)
    const widePng = await makePngBuffer(4097, 2);
    const wideFile = new File([new Uint8Array(widePng)], "wide.png", {
      type: "image/png",
    });
    await expect(validateDialogueImages([wideFile])).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "invalid_media" },
    });

    // Total pixel count > 12_000_000 (both dims <= 4096) fails with 422 invalid_media
    const densePng = await makePngBuffer(3500, 3500);
    const denseFile = new File([new Uint8Array(densePng)], "dense.png", {
      type: "image/png",
    });
    await expect(validateDialogueImages([denseFile])).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "invalid_media" },
    });

    // Aggregate size > DIALOGUE_MAX_TOTAL_BYTES (24 MiB) fails even when each file <= 8 MiB
    const largeChunk = new Uint8Array(7 * 1024 * 1024);
    const aggregateFiles = Array.from({ length: 4 }, (_, idx) =>
      new File([largeChunk], `chunk-${idx}.png`, { type: "image/png" }),
    );
    await expect(validateDialogueImages(aggregateFiles)).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "invalid_media" },
    });

    // Duplicate 160-char dot-containing filenames stay <= 160 chars (satisfies DB CHECK)
    const smallPng = await makePngBuffer(8, 8);
    const longDotName = `a.${"b".repeat(158)}`;
    expect(longDotName).toHaveLength(160);
    const deduped = await validateDialogueImages([
      new File([new Uint8Array(smallPng)], longDotName, { type: "image/png" }),
      new File([new Uint8Array(smallPng)], longDotName, { type: "image/png" }),
    ]);
    expect(deduped.images).toHaveLength(2);
    expect(deduped.images[0]!.fileName.length).toBeLessThanOrEqual(160);
    expect(deduped.images[1]!.fileName.length).toBeLessThanOrEqual(160);
    expect(deduped.images[1]!.fileName).not.toBe(deduped.images[0]!.fileName);

    // Pre-aborted signal aborts immediately without decoding
    const ac = new AbortController();
    ac.abort();
    await expect(
      validateDialogueImages(
        [new File([new Uint8Array(smallPng)], "aborted.png", { type: "image/png" })],
        ac.signal,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "aborted" },
    });
  });

  it("IT-CLIP-08 serves canonical DB bytes via mediaPreviewResponse without calling sharp decode, and supports ?view=original", async () => {
    const png = await makePngBuffer(16, 12);
    const [validated] = (
      await validateDialogueImages([
        new File([new Uint8Array(png)], "preview.png", { type: "image/png" }),
      ])
    ).images;
    expect(validated).toBeDefined();

    const validateSpy = vi.spyOn(mediaRepresentation, "validatePassiveMedia");
    const queuedSpy = vi.spyOn(mediaRepresentation, "validatePassiveMediaQueued");
    try {
      const inlineReq = new Request("http://localhost:3000/api/librarian/attachments/att-1");
      const inlineRes = serveDialogueAttachmentResponse(
        {
          fileName: validated!.fileName,
          verifiedMediaType: validated!.verifiedMediaType,
          sha256: validated!.sha256,
          width: validated!.width,
          height: validated!.height,
          contentBytes: validated!.bytes,
        },
        inlineReq,
      );
      expect(inlineRes.status).toBe(200);
      expect(inlineRes.headers.get("content-type")).toBe("image/png");
      expect(inlineRes.headers.get("content-security-policy")).toContain("sandbox");
      expect(inlineRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(inlineRes.headers.get("cache-control")).toBe("private, no-store");
      expect(validateSpy).not.toHaveBeenCalled();
      expect(queuedSpy).not.toHaveBeenCalled();

      const downloadReq = new Request(
        "http://localhost:3000/api/librarian/attachments/att-1?view=original",
      );
      const downloadRes = serveDialogueAttachmentResponse(
        {
          fileName: validated!.fileName,
          verifiedMediaType: validated!.verifiedMediaType,
          sha256: validated!.sha256,
          width: validated!.width,
          height: validated!.height,
          contentBytes: validated!.bytes,
        },
        downloadReq,
      );
      expect(downloadRes.status).toBe(200);
      expect(downloadRes.headers.get("content-disposition")).toContain("attachment");
      expect(validateSpy).not.toHaveBeenCalled();
    } finally {
      validateSpy.mockRestore();
      queuedSpy.mockRestore();
    }
  });
});
