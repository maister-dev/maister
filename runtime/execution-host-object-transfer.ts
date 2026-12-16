import type { KeyObject } from "node:crypto";
import type { ImmutableObjectReference } from "./command-evidence";

import { connectorCapabilities } from "./execution-host-profile";
import { sign, verify } from "node:crypto";

import {
  exactRecord,
  executionHostCommandIdPattern as uuid,
  isRuntimeEventWatermark,
} from "./execution-host-reads";
import {
  MAX_LOGICAL_OBJECT_BYTES,
  MAX_OBJECT_RESPONSE_BYTES,
} from "./object-integrity";
export {
  MAX_LOGICAL_OBJECT_BYTES,
  MAX_OBJECT_RESPONSE_BYTES,
  MAX_MULTI_WINDOW_COUNT,
  MULTI_WINDOW_ATTEMPT_DEADLINE_MS,
  MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS,
  MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
  MULTI_WINDOW_STATES,
  MULTI_WINDOW_TICKET_TTL_MS,
  MULTI_WINDOW_WINDOW_DEADLINE_MS,
  WindowProgressionTracker,
  buildWindowDownloadHeaders,
  computeWindowTicketExpiry,
  isLegacySingleWindowOffer,
  objectWindowDownloadAuthorization,
  objectWindowWssAuthorization,
  planObjectUploadWindows,
  readObjectWindowAck,
  readObjectWindowOffer,
  readObjectWindowWssAuthorization,
  verifyObjectWindowDownload,
  verifyObjectWindowWssAuthorization,
  verifyWindowDownloadHeaders,
  type ObjectWindowAck,
  type ObjectWindowAckPayload,
  type ObjectWindowOffer,
  type ObjectWindowOfferPayload,
  type PlannedUploadWindow,
  type RelayWindowState,
  type WindowDownloadHeaders,
} from "./object-transfer-windows";
import type { ObjectWindowOfferPayload } from "./object-transfer-windows";

export const OBJECT_DATA_PROTOCOL = "maister.execution-host.data.v1";
export const OBJECT_DATA_CHUNK_BYTES = 64 * 1024;
export const OBJECT_DATA_WINDOW_MS = 15_000;
export const HTTPS_POLL_OBJECT_READ_CAPABILITY = connectorCapabilities.read;
export const HTTPS_POLL_OBJECT_UPLOAD_CAPABILITY = connectorCapabilities.upload;
export type ObjectRange = Readonly<{ start: number; end: number }>;
export type ObjectDataCommand = Readonly<{
  operation: "openRuntimeObjectContent";
  arguments: [objectId: string, range: ObjectRange | null];
}>;
export type ObjectTransferDirection =
  | Readonly<{ operation: "openRuntimeObjectContent"; direction: "toWeb" }>
  | Readonly<{ operation: "uploadRuntimeObject"; direction: "toHost" }>;
export type ObjectTransferOffer = Readonly<{
  sessionId: string;
  generation: string;
  correlationId: string;
  kind: "transfer";
  payload: ObjectTransferDirection &
    Readonly<{
      transferId: string;
      length: number;
      offset: string;
      sha256: string;
      expiresAt: string;
    }>;
}>;
export type HttpsObjectReadRelay = ObjectDataCommand &
  Readonly<{
    transfer: ObjectTransferOffer["payload"];
    expectedReference?: ImmutableObjectReference;
  }>;
export type HttpsObjectUploadRelay = Readonly<{
  operation: "uploadRuntimeObject";
  arguments: [commandId: string];
  transfer: ObjectTransferOffer["payload"];
}>;
export type HttpsMultiWindowUploadRelay = Readonly<{
  operation: "uploadRuntimeObject";
  arguments: [commandId: string];
  multiWindow: Readonly<{
    attemptId: string;
    totalLength: number;
    objectSha256: string;
    generation: number;
    assignmentId?: string;
    commandAttempts?: number;
    windowOffer?: ObjectWindowOfferPayload;
  }>;
}>;
export type ObjectTransferHeaders = Readonly<{
  contentLength: number;
  contentRange: string | null;
  contentDigest: string;
  reprDigest: string;
  etag: string;
}>;

export function objectHttpsTransferPath(id: string): string {
  return `/api/execution-host/v1/transfers/${id}`;
}

function httpsUploadProofBytes(
  offer: ObjectTransferOffer,
  headers: ObjectTransferHeaders,
): Buffer {
  const { transferId, direction, offset, length, sha256, expiresAt } =
    offer.payload;
  return Buffer.from(
    JSON.stringify([
      "maister.execution-host.https-data.v1",
      "PUT",
      objectHttpsTransferPath(transferId),
      offer.sessionId,
      offer.generation,
      offer.correlationId,
      direction,
      offset,
      length,
      sha256,
      expiresAt,
      headers.contentLength,
      headers.contentRange,
      headers.contentDigest,
      headers.reprDigest,
      headers.etag,
    ]),
  );
}

export function objectHttpsUploadAuthorization(
  offer: ObjectTransferOffer,
  headers: ObjectTransferHeaders,
  key: KeyObject,
): string {
  return signTransfer(httpsUploadProofBytes(offer, headers), key);
}

export function verifyObjectHttpsUpload(
  offer: ObjectTransferOffer,
  headers: ObjectTransferHeaders,
  authorization: string | null,
  key: KeyObject,
): boolean {
  return verifyTransfer(
    httpsUploadProofBytes(offer, headers),
    authorization,
    key,
  );
}

function signTransfer(bytes: Buffer, key: KeyObject): string {
  return `Bearer eot1.${sign(null, bytes, key).toString("base64url")}`;
}

function verifyTransfer(
  bytes: Buffer,
  authorization: string | null,
  key: KeyObject,
): boolean {
  const match = /^Bearer eot1\.([A-Za-z0-9_-]{86})$/u.exec(authorization ?? "");
  if (!match) return false;
  const signature = Buffer.from(match[1], "base64url");
  return (
    signature.toString("base64url") === match[1] &&
    verify(null, bytes, key, signature)
  );
}

function httpsDownloadProofBytes(
  offer: ObjectTransferOffer,
  range: string | null,
  etag: string,
): Buffer {
  const { transferId, direction, offset, length, sha256, expiresAt } =
    offer.payload;
  return Buffer.from(
    JSON.stringify([
      "maister.execution-host.https-data.v1",
      "GET",
      objectHttpsTransferPath(transferId),
      offer.sessionId,
      offer.generation,
      offer.correlationId,
      direction,
      offset,
      length,
      sha256,
      expiresAt,
      range,
      etag,
    ]),
  );
}

export function objectHttpsDownloadAuthorization(
  offer: ObjectTransferOffer,
  range: string | null,
  etag: string,
  key: KeyObject,
): string {
  return signTransfer(httpsDownloadProofBytes(offer, range, etag), key);
}

export function verifyObjectHttpsDownload(
  offer: ObjectTransferOffer,
  range: string | null,
  etag: string,
  authorization: string | null,
  key: KeyObject,
): boolean {
  return verifyTransfer(
    httpsDownloadProofBytes(offer, range, etag),
    authorization,
    key,
  );
}

export function* objectDataFrames(
  bytes: Uint8Array,
): Generator<Uint8Array, void, void> {
  for (
    let offset = 0;
    offset < bytes.byteLength;
    offset += OBJECT_DATA_CHUNK_BYTES
  )
    yield bytes.subarray(offset, offset + OBJECT_DATA_CHUNK_BYTES);
}

export function readObjectDataArguments(
  args: unknown,
): ObjectDataCommand["arguments"] {
  if (
    !Array.isArray(args) ||
    args.length !== 2 ||
    typeof args[0] !== "string" ||
    !uuid.test(args[0])
  )
    throw new Error("Invalid runtime object read arguments");
  if (args[1] === null) return [args[0], null];
  const range = exactRecord(args[1], ["start", "end"]);
  if (
    !range ||
    typeof range.start !== "number" ||
    typeof range.end !== "number" ||
    !Number.isSafeInteger(range.start) ||
    !Number.isSafeInteger(range.end) ||
    range.start < 0 ||
    range.start > range.end ||
    range.end - range.start >= MAX_OBJECT_RESPONSE_BYTES
  )
    throw new Error("Invalid runtime object transfer range");
  return [args[0], { start: range.start, end: range.end }];
}

export function readObjectTransferOffer(value: unknown): ObjectTransferOffer {
  const frame = exactRecord(value, [
    "sessionId",
    "generation",
    "correlationId",
    "kind",
    "payload",
  ]);
  const payload = exactRecord(frame?.payload, [
    "transferId",
    "operation",
    "direction",
    "length",
    "offset",
    "sha256",
    "expiresAt",
  ]);
  const direction =
    payload?.operation === "openRuntimeObjectContent" &&
    payload.direction === "toWeb"
      ? ({
          operation: payload.operation,
          direction: payload.direction,
        } as const)
      : payload?.operation === "uploadRuntimeObject" &&
          payload.direction === "toHost"
        ? ({
            operation: payload.operation,
            direction: payload.direction,
          } as const)
        : undefined;
  if (
    frame?.kind !== "transfer" ||
    typeof frame.sessionId !== "string" ||
    !uuid.test(frame.sessionId) ||
    !isRuntimeEventWatermark(frame.generation) ||
    frame.generation === "0" ||
    typeof frame.correlationId !== "string" ||
    !uuid.test(frame.correlationId) ||
    !payload ||
    !direction ||
    typeof payload.transferId !== "string" ||
    !uuid.test(payload.transferId) ||
    typeof payload.length !== "number" ||
    !Number.isSafeInteger(payload.length) ||
    payload.length < 0 ||
    payload.length > MAX_OBJECT_RESPONSE_BYTES ||
    !isRuntimeEventWatermark(payload.offset) ||
    BigInt(payload.offset) + BigInt(payload.length) >
      BigInt(Number.MAX_SAFE_INTEGER) ||
    typeof payload.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(payload.sha256) ||
    typeof payload.expiresAt !== "string" ||
    payload.expiresAt.length > 35 ||
    !Number.isFinite(Date.parse(payload.expiresAt))
  )
    throw new Error("Invalid runtime object transfer offer");
  return {
    kind: frame.kind,
    sessionId: frame.sessionId,
    generation: frame.generation,
    correlationId: frame.correlationId,
    payload: {
      ...direction,
      transferId: payload.transferId,
      length: payload.length,
      offset: payload.offset,
      sha256: payload.sha256,
      expiresAt: payload.expiresAt,
    },
  };
}

function proofBytes(offer: ObjectTransferOffer): Buffer {
  const {
    transferId,
    operation,
    direction,
    offset,
    length,
    sha256,
    expiresAt,
  } = offer.payload;
  return Buffer.from(
    JSON.stringify([
      OBJECT_DATA_PROTOCOL,
      "GET",
      "/api/execution-host/v1/channel",
      offer.sessionId,
      offer.generation,
      offer.correlationId,
      transferId,
      operation,
      direction,
      offset,
      length,
      sha256,
      expiresAt,
    ]),
    "utf8",
  );
}

export function objectDataAuthorization(
  offer: ObjectTransferOffer,
  key: KeyObject,
): string {
  return `Bearer eob1.${offer.payload.transferId}.${sign(null, proofBytes(offer), key).toString("base64url")}`;
}

export function readObjectDataAuthorization(
  value: string | undefined,
): { id: string; signature: string } | undefined {
  const match = /^Bearer eob1\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{86})$/u.exec(
    value ?? "",
  );
  if (match && uuid.test(match[1]))
    return { id: match[1], signature: match[2] };
}

export function verifyObjectDataAuthorization(
  offer: ObjectTransferOffer,
  signature: string,
  key: KeyObject,
): boolean {
  const decoded = Buffer.from(signature, "base64url");
  return (
    decoded.length === 64 &&
    decoded.toString("base64url") === signature &&
    verify(null, proofBytes(offer), key, decoded)
  );
}
