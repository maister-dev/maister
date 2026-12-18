import type { KeyObject } from "node:crypto";

import { workloadVariants } from "./execution-host-profile.ts";
import { sign, verify } from "node:crypto";

export const MAX_OBJECT_RESPONSE_BYTES = 8 * 1024 * 1024;
export const MAX_LOGICAL_OBJECT_BYTES = 25 * 1024 * 1024;
export const MAX_MULTI_WINDOW_COUNT = 4;

export const MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY = workloadVariants.uploadRuntimeObject.token;

/** Decision B fixed budgets for negotiated multi-window v2 uploads. */
export const MULTI_WINDOW_ATTEMPT_DEADLINE_MS = 120_000;
export const MULTI_WINDOW_WINDOW_DEADLINE_MS = 20_000;
export const MULTI_WINDOW_TICKET_TTL_MS = 15_000;
export const MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS = 20_000;

export const MULTI_WINDOW_STATES = [
  "single",
  "awaiting_producer",
  "window_ready",
  "window_claimed",
  "awaiting_final_reply",
] as const;

export type RelayWindowState = (typeof MULTI_WINDOW_STATES)[number];

export type PlannedUploadWindow = Readonly<{
  windowIndex: number;
  offset: number;
  length: number;
  isFinal: boolean;
}>;

export type ObjectWindowOfferPayload = Readonly<{
  attemptId: string;
  transferId: string;
  operation: "uploadRuntimeObject";
  direction: "toHost";
  windowIndex: number;
  offset: string;
  length: number;
  windowSha256: string;
  totalLength: number;
  objectSha256: string;
  expiresAt: string;
  nonce: string;
}>;

export type ObjectWindowOffer = Readonly<{
  sessionId: string;
  generation: string;
  correlationId: string;
  kind: "window_offer";
  payload: ObjectWindowOfferPayload;
}>;

export type ObjectWindowAckPayload = Readonly<{
  attemptId: string;
  transferId: string;
  windowIndex: number;
  offset: string;
  length: number;
  windowSha256: string;
  status: "accepted" | "failed";
  reason?: string;
}>;

export type ObjectWindowAck = Readonly<{
  sessionId: string;
  generation: string;
  correlationId: string;
  kind: "window_ack";
  payload: ObjectWindowAckPayload;
}>;

export type WindowDownloadHeaders = Readonly<{
  contentLength: number;
  range: string | null;
  contentRange: string | null;
  contentDigest: string;
  reprDigest: string;
  etag: string;
}>;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const WATERMARK_PATTERN = /^(0|[1-9][0-9]{0,18})$/u;
const POSITIVE_GENERATION_PATTERN = /^[1-9][0-9]{0,18}$/u;
const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/u;
const ACK_REASON_PATTERN = /^[a-z0-9_]{1,128}$/u;

function exactRecord(
  value: unknown,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  if (
    keys.some((key) => !allowed.has(key)) ||
    requiredKeys.some((key) => !Object.prototype.hasOwnProperty.call(record, key))
  ) {
    return undefined;
  }
  return record;
}

function sha256StructuredField(sha256: string): string {
  return `sha-256=:${Buffer.from(sha256, "hex").toString("base64")}:`;
}

function etagHeader(generation: number, sha256: string): string {
  return `"${generation}-${sha256}"`;
}

export function planObjectUploadWindows(
  totalLength: number,
): PlannedUploadWindow[] {
  if (
    typeof totalLength !== "number" ||
    !Number.isSafeInteger(totalLength) ||
    totalLength < 0
  ) {
    throw new Error("Invalid logical runtime object size");
  }
  if (totalLength > MAX_LOGICAL_OBJECT_BYTES) {
    throw new Error("Logical runtime object size exceeds 25 MiB limit");
  }
  if (totalLength === 0) {
    return [{ windowIndex: 0, offset: 0, length: 0, isFinal: true }];
  }
  const windows: PlannedUploadWindow[] = [];
  let offset = 0;
  let windowIndex = 0;
  while (offset < totalLength) {
    const length = Math.min(MAX_OBJECT_RESPONSE_BYTES, totalLength - offset);
    const isFinal = offset + length === totalLength;
    windows.push({ windowIndex, offset, length, isFinal });
    offset += length;
    windowIndex += 1;
  }
  if (windows.length > MAX_MULTI_WINDOW_COUNT) {
    throw new Error("Planned upload windows exceed maximum window count");
  }
  return windows;
}

export function computeWindowTicketExpiry(
  nowMs: number,
  windowDeadlineMs: number,
  attemptDeadlineMs: number,
): number {
  return Math.min(
    nowMs + MULTI_WINDOW_TICKET_TTL_MS,
    windowDeadlineMs,
    attemptDeadlineMs,
  );
}

export function readObjectWindowOffer(value: unknown): ObjectWindowOffer {
  const frame = exactRecord(value, [
    "sessionId",
    "generation",
    "correlationId",
    "kind",
    "payload",
  ]);
  const payload = exactRecord(frame?.payload, [
    "attemptId",
    "transferId",
    "operation",
    "direction",
    "windowIndex",
    "offset",
    "length",
    "windowSha256",
    "totalLength",
    "objectSha256",
    "expiresAt",
    "nonce",
  ]);
  if (
    frame?.kind !== "window_offer" ||
    typeof frame.sessionId !== "string" ||
    !UUID_PATTERN.test(frame.sessionId) ||
    typeof frame.generation !== "string" ||
    !POSITIVE_GENERATION_PATTERN.test(frame.generation) ||
    typeof frame.correlationId !== "string" ||
    !UUID_PATTERN.test(frame.correlationId) ||
    !payload ||
    typeof payload.attemptId !== "string" ||
    !UUID_PATTERN.test(payload.attemptId) ||
    typeof payload.transferId !== "string" ||
    !UUID_PATTERN.test(payload.transferId) ||
    payload.operation !== "uploadRuntimeObject" ||
    payload.direction !== "toHost" ||
    typeof payload.windowIndex !== "number" ||
    !Number.isSafeInteger(payload.windowIndex) ||
    payload.windowIndex < 0 ||
    payload.windowIndex >= MAX_MULTI_WINDOW_COUNT ||
    typeof payload.offset !== "string" ||
    !WATERMARK_PATTERN.test(payload.offset) ||
    typeof payload.length !== "number" ||
    !Number.isSafeInteger(payload.length) ||
    payload.length < 0 ||
    payload.length > MAX_OBJECT_RESPONSE_BYTES ||
    typeof payload.windowSha256 !== "string" ||
    !SHA256_PATTERN.test(payload.windowSha256) ||
    typeof payload.totalLength !== "number" ||
    !Number.isSafeInteger(payload.totalLength) ||
    payload.totalLength < 0 ||
    payload.totalLength > MAX_LOGICAL_OBJECT_BYTES ||
    typeof payload.objectSha256 !== "string" ||
    !SHA256_PATTERN.test(payload.objectSha256) ||
    typeof payload.expiresAt !== "string" ||
    payload.expiresAt.length > 35 ||
    !Number.isFinite(Date.parse(payload.expiresAt)) ||
    new Date(payload.expiresAt).toISOString() !== payload.expiresAt ||
    typeof payload.nonce !== "string" ||
    !NONCE_PATTERN.test(payload.nonce)
  ) {
    throw new Error("Invalid runtime object window offer");
  }

  const offsetNum = Number(payload.offset);
  if (
    !Number.isSafeInteger(offsetNum) ||
    offsetNum + payload.length > payload.totalLength ||
    (payload.totalLength === 0 && (payload.windowIndex !== 0 || payload.length !== 0)) ||
    (payload.totalLength > 0 && payload.length === 0) ||
    (payload.length === payload.totalLength &&
      payload.windowSha256 !== payload.objectSha256)
  ) {
    throw new Error("Invalid runtime object window offer bounds");
  }

  return {
    sessionId: frame.sessionId,
    generation: frame.generation,
    correlationId: frame.correlationId,
    kind: "window_offer",
    payload: {
      attemptId: payload.attemptId,
      transferId: payload.transferId,
      operation: "uploadRuntimeObject",
      direction: "toHost",
      windowIndex: payload.windowIndex,
      offset: payload.offset,
      length: payload.length,
      windowSha256: payload.windowSha256,
      totalLength: payload.totalLength,
      objectSha256: payload.objectSha256,
      expiresAt: payload.expiresAt,
      nonce: payload.nonce,
    },
  };
}

export function readObjectWindowAck(value: unknown): ObjectWindowAck {
  const frame = exactRecord(value, [
    "sessionId",
    "generation",
    "correlationId",
    "kind",
    "payload",
  ]);
  const payload = exactRecord(
    frame?.payload,
    [
      "attemptId",
      "transferId",
      "windowIndex",
      "offset",
      "length",
      "windowSha256",
      "status",
    ],
    ["reason"],
  );
  if (
    frame?.kind !== "window_ack" ||
    typeof frame.sessionId !== "string" ||
    !UUID_PATTERN.test(frame.sessionId) ||
    typeof frame.generation !== "string" ||
    !POSITIVE_GENERATION_PATTERN.test(frame.generation) ||
    typeof frame.correlationId !== "string" ||
    !UUID_PATTERN.test(frame.correlationId) ||
    !payload ||
    typeof payload.attemptId !== "string" ||
    !UUID_PATTERN.test(payload.attemptId) ||
    typeof payload.transferId !== "string" ||
    !UUID_PATTERN.test(payload.transferId) ||
    typeof payload.windowIndex !== "number" ||
    !Number.isSafeInteger(payload.windowIndex) ||
    payload.windowIndex < 0 ||
    payload.windowIndex >= MAX_MULTI_WINDOW_COUNT ||
    typeof payload.offset !== "string" ||
    !WATERMARK_PATTERN.test(payload.offset) ||
    typeof payload.length !== "number" ||
    !Number.isSafeInteger(payload.length) ||
    payload.length < 0 ||
    payload.length > MAX_OBJECT_RESPONSE_BYTES ||
    typeof payload.windowSha256 !== "string" ||
    !SHA256_PATTERN.test(payload.windowSha256) ||
    (payload.status !== "accepted" && payload.status !== "failed") ||
    (payload.reason !== undefined &&
      (typeof payload.reason !== "string" ||
        !ACK_REASON_PATTERN.test(payload.reason)))
  ) {
    throw new Error("Invalid runtime object window ack");
  }

  return {
    sessionId: frame.sessionId,
    generation: frame.generation,
    correlationId: frame.correlationId,
    kind: "window_ack",
    payload: {
      attemptId: payload.attemptId,
      transferId: payload.transferId,
      windowIndex: payload.windowIndex,
      offset: payload.offset,
      length: payload.length,
      windowSha256: payload.windowSha256,
      status: payload.status,
      ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
    },
  };
}

export class WindowProgressionTracker {
  readonly attemptId: string;
  readonly totalLength: number;
  readonly objectSha256: string;
  private nextWindowIndex = 0;
  private nextOffset = 0;
  private completed = false;
  private readonly seenNonces = new Set<string>();

  constructor(opts: {
    attemptId: string;
    totalLength: number;
    objectSha256: string;
  }) {
    if (
      !UUID_PATTERN.test(opts.attemptId) ||
      !Number.isSafeInteger(opts.totalLength) ||
      opts.totalLength < 0 ||
      opts.totalLength > MAX_LOGICAL_OBJECT_BYTES ||
      !SHA256_PATTERN.test(opts.objectSha256)
    ) {
      throw new Error("Invalid window progression parameters");
    }
    this.attemptId = opts.attemptId;
    this.totalLength = opts.totalLength;
    this.objectSha256 = opts.objectSha256;
  }

  isComplete(): boolean {
    return this.completed;
  }

  expectedWindowIndex(): number {
    return this.nextWindowIndex;
  }

  expectedOffset(): number {
    return this.nextOffset;
  }

  acceptOffer(input: {
    attemptId: string;
    windowIndex: number;
    offset: number;
    length: number;
    totalLength: number;
    objectSha256: string;
    nonce: string;
  }): { isFinal: boolean } {
    if (this.completed) {
      throw new Error("Window sequence is already complete");
    }
    if (input.attemptId !== this.attemptId) {
      throw new Error("Window offer attemptId mismatch");
    }
    if (
      input.totalLength !== this.totalLength ||
      input.objectSha256 !== this.objectSha256
    ) {
      throw new Error("Window offer object metadata mismatch");
    }
    if (input.windowIndex !== this.nextWindowIndex) {
      throw new Error(
        `Window offer out of order: expected windowIndex ${this.nextWindowIndex}`,
      );
    }
    if (input.offset !== this.nextOffset) {
      const kind = input.offset < this.nextOffset ? "overlap" : "gap";
      throw new Error(
        `Window offer offset ${kind}: expected ${this.nextOffset}`,
      );
    }
    if (
      !Number.isSafeInteger(input.length) ||
      input.length < 0 ||
      input.length > MAX_OBJECT_RESPONSE_BYTES
    ) {
      throw new Error("Window offer length out of bounds");
    }
    if (this.totalLength > 0 && input.length === 0) {
      throw new Error("Non-empty object cannot contain an empty window");
    }
    if (input.offset + input.length > this.totalLength) {
      throw new Error("Window offer overflow exceeds totalLength");
    }
    if (this.seenNonces.has(input.nonce)) {
      throw new Error("Window offer nonce replay detected");
    }

    const isFinal =
      this.totalLength === 0
        ? input.windowIndex === 0 && input.length === 0
        : input.offset + input.length === this.totalLength;
    if (!isFinal && input.windowIndex >= MAX_MULTI_WINDOW_COUNT - 1) {
      throw new Error("Window offer exceeds maximum window count");
    }

    this.seenNonces.add(input.nonce);
    this.nextWindowIndex += 1;
    this.nextOffset += input.length;
    if (isFinal) {
      this.completed = true;
    }
    return { isFinal };
  }
}

export function buildWindowDownloadHeaders(input: {
  offset: number;
  length: number;
  totalLength: number;
  generation: number;
  windowSha256: string;
  objectSha256: string;
}): WindowDownloadHeaders {
  if (
    !Number.isSafeInteger(input.generation) || input.generation <= 0 ||
    !SHA256_PATTERN.test(input.windowSha256) || !SHA256_PATTERN.test(input.objectSha256) ||
    !Number.isSafeInteger(input.offset) ||
    input.offset < 0 ||
    !Number.isSafeInteger(input.length) ||
    input.length < 0 ||
    input.length > MAX_OBJECT_RESPONSE_BYTES ||
    !Number.isSafeInteger(input.totalLength) ||
    input.totalLength < 0 ||
    input.totalLength > MAX_LOGICAL_OBJECT_BYTES ||
    input.offset + input.length > input.totalLength ||
    (input.totalLength > 0 && input.length === 0) ||
    (input.length === input.totalLength &&
      input.windowSha256 !== input.objectSha256)
  ) {
    throw new Error("Invalid window download header bounds");
  }
  const range =
    input.totalLength === 0
      ? null
      : `bytes=${input.offset}-${input.offset + input.length - 1}`;
  const contentRange =
    input.totalLength === 0
      ? null
      : `bytes ${input.offset}-${input.offset + input.length - 1}/${input.totalLength}`;
  return {
    contentLength: input.length,
    range,
    contentRange,
    contentDigest: sha256StructuredField(input.windowSha256),
    reprDigest: sha256StructuredField(input.objectSha256),
    etag: etagHeader(input.generation, input.objectSha256),
  };
}

export function verifyWindowDownloadHeaders(
  headers: Pick<
    WindowDownloadHeaders,
    "contentLength" | "contentRange" | "contentDigest" | "reprDigest"
  >,
  expected: {
    offset: number;
    length: number;
    totalLength: number;
    windowSha256: string;
    objectSha256: string;
  },
): boolean {
  if (
    !SHA256_PATTERN.test(expected.windowSha256) || !SHA256_PATTERN.test(expected.objectSha256) ||
    (expected.totalLength > 0 && expected.length === 0) ||
    (expected.length === expected.totalLength &&
      expected.windowSha256 !== expected.objectSha256)
  ) {
    return false;
  }
  const expectedRange =
    expected.totalLength === 0
      ? null
      : `bytes ${expected.offset}-${expected.offset + expected.length - 1}/${expected.totalLength}`;
  return (
    headers.contentLength === expected.length &&
    headers.contentRange === expectedRange &&
    headers.contentDigest === sha256StructuredField(expected.windowSha256) &&
    headers.reprDigest === sha256StructuredField(expected.objectSha256)
  );
}

function windowHttpsDownloadProofBytes(
  offer: ObjectWindowOffer,
  range: string | null,
  etag: string,
): Buffer {
  const p = offer.payload;
  return Buffer.from(
    JSON.stringify([
      "maister.execution-host.https-window.v2",
      "GET",
      `/api/execution-host/v1/transfers/${p.transferId}`,
      offer.sessionId,
      offer.generation,
      offer.correlationId,
      p.attemptId,
      p.operation,
      p.direction,
      p.windowIndex,
      p.offset,
      p.length,
      p.windowSha256,
      p.totalLength,
      p.objectSha256,
      p.expiresAt,
      p.nonce,
      range,
      etag,
    ]),
    "utf8",
  );
}

export function objectWindowDownloadAuthorization(
  offer: ObjectWindowOffer,
  range: string | null,
  etag: string,
  key: KeyObject,
): string {
  return `Bearer eot2.${sign(null, windowHttpsDownloadProofBytes(offer, range, etag), key).toString("base64url")}`;
}

export function verifyObjectWindowDownload(
  offer: ObjectWindowOffer,
  range: string | null,
  etag: string,
  authorization: string | null,
  key: KeyObject,
): boolean {
  const match = /^Bearer eot2\.([A-Za-z0-9_-]{86})$/u.exec(authorization ?? "");
  if (!match) return false;
  const signature = Buffer.from(match[1], "base64url");
  return (
    signature.toString("base64url") === match[1] &&
    verify(null, windowHttpsDownloadProofBytes(offer, range, etag), key, signature)
  );
}

function windowWssProofBytes(offer: ObjectWindowOffer): Buffer {
  const p = offer.payload;
  return Buffer.from(
    JSON.stringify([
      "maister.execution-host.data.v2",
      "GET",
      "/api/execution-host/v1/channel",
      offer.sessionId,
      offer.generation,
      offer.correlationId,
      p.attemptId,
      p.transferId,
      p.operation,
      p.direction,
      p.windowIndex,
      p.offset,
      p.length,
      p.windowSha256,
      p.totalLength,
      p.objectSha256,
      p.expiresAt,
      p.nonce,
    ]),
    "utf8",
  );
}

export function objectWindowWssAuthorization(
  offer: ObjectWindowOffer,
  key: KeyObject,
): string {
  return `Bearer eob2.${offer.payload.transferId}.${sign(null, windowWssProofBytes(offer), key).toString("base64url")}`;
}

export function readObjectWindowWssAuthorization(
  value: string | undefined,
): { id: string; signature: string; version: 2 } | undefined {
  const match = /^Bearer eob2\.([0-9a-fA-F-]{36})\.([A-Za-z0-9_-]{86})$/u.exec(
    value ?? "",
  );
  if (match && UUID_PATTERN.test(match[1]))
    return { id: match[1], signature: match[2], version: 2 };
  return undefined;
}

export function verifyObjectWindowWssAuthorization(
  offer: ObjectWindowOffer,
  signature: string,
  key: KeyObject,
): boolean {
  const decoded = Buffer.from(signature, "base64url");
  return (
    decoded.length === 64 &&
    decoded.toString("base64url") === signature &&
    verify(null, windowWssProofBytes(offer), key, decoded)
  );
}
