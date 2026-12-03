import type { KeyObject } from "node:crypto";

import { sign, verify } from "node:crypto";

import {
  exactRecord,
  executionHostCommandIdPattern as uuid,
  isRuntimeEventWatermark,
} from "./execution-host-reads";
import { MAX_OBJECT_RESPONSE_BYTES } from "./object-integrity";

export const OBJECT_DATA_PROTOCOL = "maister.execution-host.data.v1";
export const OBJECT_DATA_CHUNK_BYTES = 64 * 1024;
export const OBJECT_DATA_WINDOW_MS = 15_000;
export type ObjectRange = Readonly<{ start: number; end: number }>;
export type ObjectDataCommand = Readonly<{
  operation: "openRuntimeObjectContent";
  arguments: [objectId: string, range: ObjectRange | null];
}>;
export type ObjectTransferOffer = Readonly<{
  sessionId: string;
  generation: string;
  correlationId: string;
  kind: "transfer";
  payload: Readonly<{
    transferId: string;
    operation: "openRuntimeObjectContent";
    direction: "toWeb";
    length: number;
    offset: string;
    sha256: string;
    expiresAt: string;
  }>;
}>;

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
  if (
    frame?.kind !== "transfer" ||
    typeof frame.sessionId !== "string" ||
    !uuid.test(frame.sessionId) ||
    !isRuntimeEventWatermark(frame.generation) ||
    frame.generation === "0" ||
    typeof frame.correlationId !== "string" ||
    !uuid.test(frame.correlationId) ||
    payload?.operation !== "openRuntimeObjectContent" ||
    payload.direction !== "toWeb" ||
    typeof payload.transferId !== "string" ||
    !uuid.test(payload.transferId) ||
    typeof payload.length !== "number" ||
    !Number.isSafeInteger(payload.length) ||
    payload.length < 1 ||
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
      transferId: payload.transferId,
      operation: payload.operation,
      direction: payload.direction,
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
