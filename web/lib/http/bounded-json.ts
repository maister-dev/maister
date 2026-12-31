import "server-only";

import pino from "pino";

import { isMaisterError, MaisterError } from "@/lib/errors";

const log = pino({ name: "bounded-json", level: process.env.LOG_LEVEL ?? "info" });

export function isJsonBodyTooLargeError(error: unknown): boolean {
  return (
    isMaisterError(error) &&
    error.code === "CONFIG" &&
    error.details?.reason === "json_body_too_large"
  );
}

/** Caller-facing refusal copy; `tooLargeReason` maps the overflow to 413. */
export type BoundedJsonMessages = Readonly<{
  contentType: string;
  missing: string;
  tooLarge: string;
  tooLargeReason: string;
  invalid: string;
}>;

const defaultMessages: BoundedJsonMessages = {
  contentType: "An application/json body is required",
  missing: "An application/json body is required",
  tooLarge: "JSON body exceeds its byte limit",
  tooLargeReason: "json_body_too_large",
  invalid: "Body must be valid UTF-8 JSON",
};

/** Reads at most `maxBytes` of strict UTF-8 JSON, refusing other content types unless `requireContentType: false`. */
export async function readBoundedJsonEnvelope(
  request: Pick<Request, "headers" | "body">,
  maxBytes: number,
  messages: BoundedJsonMessages = defaultMessages,
  options?: { requireContentType?: boolean },
): Promise<{ value: unknown; bytesRead: number }> {
  if (options?.requireContentType !== false) assertJsonContentType(request.headers, messages);
  if (!request.body) throw new MaisterError("CONFIG", messages.missing);
  const bytes = await readBoundedBytes(request.body, maxBytes, messages);

  return { value: parseJson(bytes, messages), bytesRead: bytes.length };
}

/** Optional object endpoints accept omission, including an empty Next.js stream. */
export async function readOptionalBoundedJson(
  request: Pick<Request, "headers" | "body">,
  maxBytes: number,
  options?: { requireContentType?: boolean },
): Promise<unknown> {
  if (!request.body) return {};
  const bytes = await readBoundedBytes(request.body, maxBytes, defaultMessages);

  if (bytes.length === 0) return {};
  if (options?.requireContentType !== false) assertJsonContentType(request.headers, defaultMessages);

  return parseJson(bytes, defaultMessages);
}

function assertJsonContentType(headers: Headers, messages: BoundedJsonMessages): void {
  if (
    headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim()
      .toLowerCase() !== "application/json"
  )
    throw new MaisterError("CONFIG", messages.contentType);
}

async function readBoundedBytes(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  messages: BoundedJsonMessages,
): Promise<Buffer> {
  const reader = body.getReader();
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
      if (length > maxBytes)
        throw new MaisterError("CONFIG", messages.tooLarge, {
          details: { reason: messages.tooLargeReason },
        });
      chunks.push(next.value);
    }
  } finally {
    // For a cloned request the cancel promise also waits for the unused
    // original stream. Refusal must finish before that branch can be released.
    if (!complete) {
      void reader.cancel().catch((error: unknown) => {
        log.warn({ errorType: error instanceof Error ? error.name : "unknown" }, "JSON stream cancellation failed");
      });
    }
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

function parseJson(bytes: Uint8Array, messages: BoundedJsonMessages): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError)
      throw new MaisterError("CONFIG", messages.invalid);
    throw error;
  }
}

export async function readBoundedJson(
  request: Pick<Request, "headers" | "body">,
  maxBytes: number,
  messages?: BoundedJsonMessages,
  options?: { requireContentType?: boolean },
): Promise<unknown> {
  return (await readBoundedJsonEnvelope(request, maxBytes, messages, options))
    .value;
}
