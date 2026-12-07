import "server-only";

import { isMaisterError, MaisterError } from "@/lib/errors";

/** Extracts the lowercased MIME essence (`type/subtype`) from a Content-Type header. */
export function parseMediaType(contentType: string | null): string {
  return contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

/** Strict media-type check for `multipart/form-data` (avoids substring bypasses). */
export function isMultipartContentType(contentType: string | null): boolean {
  return parseMediaType(contentType) === "multipart/form-data";
}

function parseContentLength(req: Pick<Request, "headers">): number | null {
  const raw = req.headers.get("content-length")?.trim();
  if (!raw || !/^\d+$/u.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

/**
 * Reads a request body stream up to `maxBytes`, aborting early without buffering
 * unbounded memory. Also fails fast when `Content-Length` exceeds `maxBytes`.
 */
export async function readBoundedRequestBytes(
  req: Pick<Request, "headers" | "body">,
  maxBytes: number,
  options: { tooLargeReason: string; tooLargeMessage: string },
): Promise<Buffer> {
  const declaredLength = parseContentLength(req);
  if (declaredLength !== null && declaredLength > maxBytes) {
    throw new MaisterError("CONFIG", options.tooLargeMessage, {
      details: { reason: options.tooLargeReason },
    });
  }

  if (!req.body) {
    return Buffer.alloc(0);
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let complete = false;

  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) {
        complete = true;
        break;
      }
      length += next.value.byteLength;
      if (length > maxBytes) {
        throw new MaisterError("CONFIG", options.tooLargeMessage, {
          details: { reason: options.tooLargeReason },
        });
      }
      chunks.push(next.value);
    }
  } finally {
    if (!complete) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }

  return Buffer.concat(chunks, length);
}

/**
 * Parses a `multipart/form-data` request after enforcing a strict streaming byte cap
 * so oversized payloads cannot trigger OOM before validation.
 */
export async function readBoundedFormData(
  req: Request,
  maxBytes: number,
  options?: {
    tooLargeReason?: string;
    tooLargeMessage?: string;
    invalidMessage?: string;
  },
): Promise<FormData> {
  const tooLargeReason = options?.tooLargeReason ?? "payload_too_large";
  const tooLargeMessage =
    options?.tooLargeMessage ?? "Multipart request body exceeds its byte limit";
  const invalidMessage =
    options?.invalidMessage ?? "Invalid multipart/form-data body";

  const declaredLength = parseContentLength(req);
  if (declaredLength !== null && declaredLength > maxBytes) {
    throw new MaisterError("CONFIG", tooLargeMessage, {
      details: { reason: tooLargeReason },
    });
  }

  const contentType = req.headers.get("content-type") ?? "";
  if (!isMultipartContentType(contentType)) {
    throw new MaisterError("CONFIG", invalidMessage);
  }

  if (req.body) {
    const bytes = await readBoundedRequestBytes(req, maxBytes, {
      tooLargeReason,
      tooLargeMessage,
    });
    try {
      const view =
        bytes.buffer instanceof ArrayBuffer
          ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
          : new Uint8Array(bytes);
      return await new Response(view, {
        headers: { "content-type": contentType },
      }).formData();
    } catch (err) {
      if (isMaisterError(err)) throw err;
      throw new MaisterError("CONFIG", invalidMessage);
    }
  }

  try {
    return await req.formData();
  } catch (err) {
    if (isMaisterError(err)) throw err;
    throw new MaisterError("CONFIG", invalidMessage);
  }
}
