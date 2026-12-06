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
    }
  });
});
