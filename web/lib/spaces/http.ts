import "server-only";

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

import { NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import {
  SPACE_CURSOR_REGEX,
  SPACE_IDEMPOTENCY_KEY_REGEX,
  SPACE_IF_MATCH_REGEX,
} from "./schemas";
import { SPACE_REFUSAL_REASONS } from "./types";

import { httpStatusForAuthz } from "@/lib/authz";
import { cursorSignature } from "@/lib/cursor-signature";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { sha256 } from "@/lib/evaluations/digest";
import { readBoundedJson } from "@/lib/http/bounded-json";

const log = pino({
  name: "api:spaces",
  level: process.env.LOG_LEVEL ?? "info",
});

const SPACE_MAX_BODY_BYTES = 262_144;
const CURSOR_NAMESPACE = "maister.spaces.v1";
const REFUSAL_REASON_SET = new Set<string>(SPACE_REFUSAL_REASONS);

const spaceJsonMessages = {
  contentType: "This request requires application/json",
  missing: "A JSON request body is required",
  tooLarge: "The JSON request body exceeds its byte limit",
  tooLargeReason: "json_body_too_large",
  invalid: "The request body must be valid UTF-8 JSON",
} as const;

const cursorPayloadSchema = z
  .object({
    v: z.literal(1),
    h: z.string().length(16),
    p: z.string().min(1).max(64),
    id: z.string().min(1).max(128),
  })
  .strict();

export function spaceJson(value: unknown, status = 200): NextResponse {
  return NextResponse.json(value, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      Vary: "Cookie, Authorization",
    },
  });
}

export function spaceStatusForCode(
  code: string,
  details?: Record<string, unknown>,
): number {
  const authStatus = httpStatusForAuthz(code);

  if (authStatus !== null) return authStatus;

  if (code === "PRECONDITION") {
    const reason = details?.reason;

    if (reason === "invalid_media") {
      return 422;
    }

    if (typeof reason === "string" && REFUSAL_REASON_SET.has(reason)) {
      return 409;
    }

    return 404;
  }

  switch (code) {
    case "CONFLICT":
      return 409;
    case "CONFIG":
      if (
        details?.reason === "json_body_too_large" ||
        details?.reason === "payload_too_large"
      ) {
        return 413;
      }
      return 422;
    case "BUDGET_EXCEEDED":
      return 429;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    default:
      return 500;
  }
}

export function spaceErrorResponse(
  error: unknown,
  route: string,
): NextResponse {
  if (isMaisterError(error)) {
    const status = spaceStatusForCode(error.code, error.details);

    if (status === 404) {
      return spaceJson(
        { code: "PRECONDITION", message: "Space not found" },
        404,
      );
    }

    if (error.code === "CRASH" || status === 500) {
      log.error(
        {
          route,
          code: error.code,
          sqlState:
            typeof error.details?.sqlState === "string"
              ? error.details.sqlState
              : undefined,
          constraint:
            typeof error.details?.constraint === "string"
              ? error.details.constraint
              : undefined,
        },
        "space route database operation failed",
      );
    }

    const reason = error.details?.reason;
    const currentRevision = error.details?.currentRevision;
    const hasDetails =
      typeof reason === "string" || typeof currentRevision === "number";

    return spaceJson(
      {
        code: error.code,
        message: error.message,
        ...(hasDetails
          ? {
              details: {
                ...(typeof reason === "string" ? { reason } : {}),
                ...(typeof currentRevision === "number"
                  ? { currentRevision }
                  : {}),
              },
            }
          : {}),
      },
      status,
    );
  }

  log.error({ route, ...queryErrorDiagnostics(error) }, "space route failed");

  return spaceJson({ code: "CRASH", message: "Request failed" }, 500);
}

export function parseSpaceJson(request: Request): Promise<unknown> {
  return readBoundedJson(request, SPACE_MAX_BODY_BYTES, spaceJsonMessages);
}

export async function parseOptionalSpaceJson(
  request: Request,
): Promise<unknown | undefined> {
  if (!request.body) return undefined;

  const contentType = request.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();

  const reader = request.body.getReader();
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
      if (length > SPACE_MAX_BODY_BYTES) {
        throw new MaisterError("CONFIG", spaceJsonMessages.tooLarge, {
          details: { reason: spaceJsonMessages.tooLargeReason },
        });
      }
      chunks.push(next.value);
    }
  } finally {
    if (!complete) await reader.cancel();
    reader.releaseLock();
  }

  if (length === 0 && contentType === undefined) {
    return undefined;
  }

  if (contentType !== "application/json") {
    throw new MaisterError("CONFIG", spaceJsonMessages.contentType);
  }

  let decoded: string;

  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
  } catch {
    throw new MaisterError("CONFIG", spaceJsonMessages.invalid);
  }

  if (decoded.trim().length === 0) {
    return undefined;
  }

  try {
    return JSON.parse(decoded);
  } catch {
    throw new MaisterError("CONFIG", spaceJsonMessages.invalid);
  }
}

export function requireSpaceIfMatch(request: Request): number {
  const raw = request.headers.get("if-match")?.trim();

  if (!raw || !SPACE_IF_MATCH_REGEX.test(raw)) {
    throw new MaisterError(
      "CONFIG",
      "A valid If-Match revision header is required",
      { details: { reason: "invalid_cursor" } },
    );
  }

  const normalized = raw.replaceAll('"', "");
  const revision = Number.parseInt(normalized, 10);

  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new MaisterError(
      "CONFIG",
      "A valid If-Match revision header is required",
      { details: { reason: "invalid_cursor" } },
    );
  }

  return revision;
}

export function requireSpaceIdempotencyKey(request: Request): string {
  const raw = request.headers.get("idempotency-key")?.trim();

  if (!raw || !SPACE_IDEMPOTENCY_KEY_REGEX.test(raw)) {
    throw new MaisterError(
      "CONFIG",
      "A valid Idempotency-Key header is required",
    );
  }

  return raw;
}

function cursorScopeHash(viewerId: string, scope: string): string {
  return sha256(`${viewerId}\0${scope}`).slice(0, 16);
}

export function encodeSpaceCursor(
  viewerId: string,
  scope: string,
  at: string,
  id: string,
): string {
  const key = cursorSignature(CURSOR_NAMESPACE, "key");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const payload = JSON.stringify({
    v: 1,
    h: cursorScopeHash(viewerId, scope),
    p: at,
    id,
  });
  const encrypted = Buffer.concat([
    cipher.update(payload, "utf8"),
    cipher.final(),
  ]);
  const token = Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString(
    "base64url",
  );

  if (!SPACE_CURSOR_REGEX.test(token)) {
    throw new MaisterError("CRASH", "Generated Space cursor exceeded bounds");
  }

  return token;
}

export function decodeSpaceCursor(
  cursor: string,
  viewerId: string,
  scope: string,
): { at: string; id: string } {
  if (!SPACE_CURSOR_REGEX.test(cursor)) {
    throw new MaisterError("CONFIG", "Invalid pagination cursor", {
      details: { reason: "invalid_cursor" },
    });
  }

  const key = cursorSignature(CURSOR_NAMESPACE, "key");

  try {
    const bytes = Buffer.from(cursor, "base64url");

    if (bytes.byteLength < 29) {
      throw new Error("truncated cursor");
    }

    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      bytes.subarray(0, 12),
    );

    decipher.setAuthTag(bytes.subarray(12, 28));
    const plain = Buffer.concat([
      decipher.update(bytes.subarray(28)),
      decipher.final(),
    ]).toString("utf8");
    const parsed = cursorPayloadSchema.parse(JSON.parse(plain));
    const expectedHash = Buffer.from(cursorScopeHash(viewerId, scope), "utf8");
    const actualHash = Buffer.from(parsed.h, "utf8");

    if (
      actualHash.length !== expectedHash.length ||
      !timingSafeEqual(actualHash, expectedHash)
    ) {
      throw new Error("cursor scope mismatch");
    }

    return { at: parsed.p, id: parsed.id };
  } catch {
    throw new MaisterError("CONFIG", "Invalid pagination cursor", {
      details: { reason: "invalid_cursor" },
    });
  }
}
