import "server-only";

import type { DelimitedMediaType, PassiveMediaType, RasterMediaType as RasterType } from "../../../runtime/passive-media-profile";

import { createHash } from "node:crypto";

import sharp from "sharp";

import {
  MAX_OBJECT_RESPONSE_BYTES,
  objectDigest,
} from "../../../runtime/object-integrity";
import { isDelimitedMediaType, passiveMediaTypeForPath } from "../../../runtime/passive-media-profile";

import { isMaisterError, MaisterError } from "@/lib/errors";
import { ARTIFACT_PREVIEW_MAX_BYTES } from "@/lib/http/artifact-preview";
import { renderPdfPage } from "@/lib/media-review/pdf-page";
import { parseStaticPreview } from "@/lib/product-workspace/static-preview";

const dimensionLimit = 4096;
const pixelLimit = 12_000_000;
const textLimit = 256 * 1024;
const decodeConcurrency = 2;
const maxDecodeWaiters = 16;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const jpegSignature = Buffer.from([255, 216, 255]);
let decoding = 0;
const decodeWaiters: Array<() => void> = [];

export type ImageRepresentation = Readonly<{
  kind: "image";
  mediaType: RasterType;
  bytes: Buffer;
  sha256: string;
  width: number;
  height: number;
}>;
export type TextRepresentation = Readonly<{
  kind: "text" | "json" | "sanitized_html" | "delimited";
  mediaType: "text/plain" | "application/json" | "text/html" | DelimitedMediaType;
  bytes: Buffer;
  sha256: string;
  truncated: boolean;
}>;

function invalidMedia(): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    "The selected media is invalid or exceeds its preview bounds",
    {
      details: { reason: "invalid_media" },
    },
  );
}

function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function rasterType(bytes: Buffer): RasterType | null {
  if (bytes.subarray(0, pngSignature.length).equals(pngSignature))
    return "image/png";
  if (bytes.subarray(0, jpegSignature.length).equals(jpegSignature))
    return "image/jpeg";

  return null;
}

async function decodeRaster(
  bytes: Buffer,
  mediaType: RasterType,
  slotClaimed = false,
): Promise<ImageRepresentation> {
  if (!slotClaimed) {
    if (decoding >= decodeConcurrency)
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Image decoder capacity is in use",
        {
          details: { reason: "decoder_busy" },
        },
      );
    decoding++;
  }
  try {
    const decoder = sharp(bytes, {
      limitInputPixels: pixelLimit,
      failOn: "warning",
    }).timeout({ seconds: 2 });
    const { width, height, format, pages } = await decoder.metadata();
    const expectedFormat = mediaType === "image/png" ? "png" : "jpeg";
    if (
      format !== expectedFormat ||
      !width ||
      !height ||
      width > dimensionLimit ||
      height > dimensionLimit ||
      width * height > pixelLimit ||
      (pages ?? 1) > 1
    )
      throw invalidMedia();

    const { data, info } = await decoder
      .autoOrient()
      .toFormat(expectedFormat)
      .toBuffer({ resolveWithObject: true });
    if (data.length > MAX_OBJECT_RESPONSE_BYTES) throw invalidMedia();

    return {
      kind: "image",
      mediaType,
      bytes: data,
      sha256: digest(data),
      width: info.width,
      height: info.height,
    };
  } catch (error) {
    if (error instanceof Error) throw invalidMedia();
    throw error;
  } finally {
    decoding--;
    const next = decodeWaiters.shift();

    if (next) next();
  }
}

async function acquireDecodeSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new MaisterError("PRECONDITION", "Preview request aborted", {
      details: { reason: "aborted" },
    });
  }
  let wokeFromQueue = false;
  while (decoding >= decodeConcurrency) {
    if (signal?.aborted) {
      if (wokeFromQueue && decoding < decodeConcurrency) {
        decodeWaiters.shift()?.();
      }
      throw new MaisterError("PRECONDITION", "Preview request aborted", {
        details: { reason: "aborted" },
      });
    }
    if (decodeWaiters.length >= maxDecodeWaiters) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Image decoder capacity is in use",
        { details: { reason: "decoder_busy" } },
      );
    }
    wokeFromQueue = false;
    await new Promise<void>((resolve, reject) => {
      const onWake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const index = decodeWaiters.indexOf(onWake);

        if (index >= 0) decodeWaiters.splice(index, 1);
        reject(
          new MaisterError("PRECONDITION", "Preview request aborted", {
            details: { reason: "aborted" },
          }),
        );
      };

      decodeWaiters.push(onWake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    wokeFromQueue = true;
  }
  if (signal?.aborted) {
    if (wokeFromQueue && decoding < decodeConcurrency) {
      decodeWaiters.shift()?.();
    }
    throw new MaisterError("PRECONDITION", "Preview request aborted", {
      details: { reason: "aborted" },
    });
  }
  // Claim synchronously before yielding so concurrent callers cannot overshoot.
  decoding++;
}

export async function validatePassiveMediaQueued(
  bytes: Buffer,
  selectedType: PassiveMediaType,
  signal?: AbortSignal,
): Promise<ImageRepresentation | TextRepresentation> {
  if (selectedType === "image/png" || selectedType === "image/jpeg") {
    if (bytes.length > MAX_OBJECT_RESPONSE_BYTES) throw invalidMedia();
    if (rasterType(bytes) !== selectedType) throw invalidMedia();
    await acquireDecodeSlot(signal);

    return decodeRaster(bytes, selectedType, true);
  }

  return validatePassiveMedia(bytes, selectedType);
}

function decodeText(bytes: Buffer, limit: number): string {
  const prefix = bytes.subarray(0, limit);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(prefix, {
      stream: bytes.length > limit,
    });
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text))
      throw invalidMedia();

    return text;
  } catch (error) {
    if (error instanceof TypeError) throw invalidMedia();
    throw error;
  }
}

function assertBoundedJson(text: string): void {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) throw invalidMedia();
    throw error;
  }
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 1 }];
  while (stack.length) {
    const item = stack.pop()!;
    if (item.depth > 64) throw invalidMedia();
    if (item.value && typeof item.value === "object")
      for (const child of Object.values(item.value))
        stack.push({ value: child, depth: item.depth + 1 });
  }
}

/** Validate content before returning an isolated, bounded representation. */
export async function validatePassiveMedia(
  bytes: Buffer,
  selectedType: PassiveMediaType,
): Promise<ImageRepresentation | TextRepresentation> {
  if (bytes.length > MAX_OBJECT_RESPONSE_BYTES) throw invalidMedia();
  if (selectedType === "image/png" || selectedType === "image/jpeg") {
    if (rasterType(bytes) !== selectedType) throw invalidMedia();

    return decodeRaster(bytes, selectedType);
  }
  if (selectedType === "text/html") {
    if (bytes.length > ARTIFACT_PREVIEW_MAX_BYTES) throw invalidMedia();
    const { markup } = parseStaticPreview(
      decodeText(bytes, ARTIFACT_PREVIEW_MAX_BYTES),
    );
    const document = Buffer.from(
      `<!doctype html><meta charset="utf-8">${markup}`,
    );

    return {
      kind: "sanitized_html",
      mediaType: selectedType,
      bytes: document,
      sha256: digest(document),
      truncated: false,
    };
  }
  const truncated = bytes.length > textLimit;
  const text = decodeText(bytes, textLimit);
  if (selectedType === "application/json" && !truncated)
    assertBoundedJson(text);
  const representation = Buffer.from(text);

  return {
    kind: truncated || selectedType === "text/plain"
      ? "text"
      : isDelimitedMediaType(selectedType)
        ? "delimited"
        : "json",
    mediaType: truncated ? "text/plain" : selectedType,
    bytes: representation,
    sha256: digest(representation),
    truncated,
  };
}

/** Choose an eligible validation profile using the source name and the actual raster prefix. */
export function passiveMediaProfile(
  name: string,
  bytes: Buffer,
): PassiveMediaType | null {
  return passiveMediaTypeForPath(name) ?? rasterType(bytes);
}

/** Preserve generic originals even when they cannot produce a bounded preview. */
export async function retainedPassiveMediaType(
  name: string,
  bytes: Buffer,
): Promise<PassiveMediaType | "application/octet-stream"> {
  const profile = passiveMediaProfile(name, bytes);
  if (!profile) return "application/octet-stream";
  try {
    await validatePassiveMedia(bytes, profile);
    return profile;
  } catch (error) {
    if (!isMaisterError(error) || error.details?.reason !== "invalid_media")
      throw error;
    return "application/octet-stream";
  }
}

export function mediaPreviewResponse(
  representation: ImageRepresentation | TextRepresentation,
): Response {
  const clipped = representation.kind !== "image" && representation.truncated;

  return new Response(new Uint8Array(representation.bytes), {
    headers: {
      "Content-Type": representation.mediaType,
      "Content-Length": String(representation.bytes.byteLength),
      "Content-Security-Policy":
        "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      Vary: "Cookie, Authorization",
      "Repr-Digest": objectDigest(representation.sha256),
      ...(clipped ? { "X-Maister-Preview-Truncated": "true" } : {}),
    },
  });
}

export async function pdfMediaPreviewResponse(bytes: Buffer, request: Request): Promise<Response> {
  const pages = new URL(request.url).searchParams.getAll("page");
  if (pages.length > 1 || (pages[0] !== undefined && !/^[1-9][0-9]?$/u.test(pages[0])))
    throw invalidMedia();
  const rendered = await renderPdfPage(bytes, Number(pages[0] ?? 1), request.signal);
  const raster = await validatePassiveMedia(rendered.png, "image/png");
  const response = mediaPreviewResponse(raster);
  response.headers.set("X-Maister-Preview-Page-Count", String(rendered.pages));

  return response;
}
