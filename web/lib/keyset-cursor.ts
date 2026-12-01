import "server-only";

import type { BrowserPageCursor } from "@/lib/browser-page-cursor";

import { timingSafeEqual } from "node:crypto";

import { z } from "zod";

import { MAX_PAGE_CURSOR_LENGTH } from "@/lib/browser-page-cursor";
import { cursorSignature } from "@/lib/cursor-signature";
import { MaisterError } from "@/lib/errors";

const cursorSchema = z
  .object({
    version: z.literal(1),
    scope: z.string().length(64),
    upper: z.string().datetime({ precision: 6 }),
    at: z.string().datetime({ precision: 6 }),
    id: z.string().min(1).max(128),
  })
  .strict();

export type KeysetCursor = Readonly<z.infer<typeof cursorSchema>>;

export class InvalidKeysetCursorError extends MaisterError {
  constructor(message: string) {
    super("CONFIG", message);
    Object.setPrototypeOf(this, InvalidKeysetCursorError.prototype);
  }
}

export async function readBrowserCursorPage<T>(
  cursor: BrowserPageCursor,
  read: () => Promise<T>,
): Promise<T | null> {
  if (cursor.malformed) return null;
  try {
    return await read();
  } catch (error) {
    if (cursor.present && error instanceof InvalidKeysetCursorError)
      return null;
    throw error;
  }
}

export function signCursorPayload(
  namespace: string,
  value: Readonly<Record<string, unknown>>,
): string {
  const payload = Buffer.from(JSON.stringify(value)).toString("base64url");

  return `${payload}.${cursorSignature(namespace, payload).toString("base64url")}`;
}

export function parseCursorPayload(namespace: string, raw: string): unknown {
  const parts = raw.split(".");

  if (
    raw.length > MAX_PAGE_CURSOR_LENGTH ||
    parts.length !== 2 ||
    !parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))
  )
    throw new InvalidKeysetCursorError("Invalid pagination cursor");
  const expected = cursorSignature(namespace, parts[0]);
  const actual = Buffer.from(parts[1], "base64url");

  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw new InvalidKeysetCursorError("Invalid pagination cursor signature");

  try {
    return JSON.parse(
      Buffer.from(parts[0], "base64url").toString("utf8"),
    ) as unknown;
  } catch {
    throw new InvalidKeysetCursorError("Invalid pagination cursor payload");
  }
}

export function encodeKeysetCursor(
  namespace: string,
  cursor: KeysetCursor,
): string {
  return signCursorPayload(namespace, cursorSchema.parse(cursor));
}

export function decodeKeysetCursor(
  namespace: string,
  raw: string,
  scope: string,
): KeysetCursor {
  const parsed = cursorSchema.safeParse(parseCursorPayload(namespace, raw));

  if (
    !parsed.success ||
    parsed.data.scope !== scope ||
    parsed.data.at > parsed.data.upper
  )
    throw new InvalidKeysetCursorError(
      "Pagination cursor no longer matches this credential, filters or current authority",
    );

  return parsed.data;
}
