import { sign, verify, type KeyObject } from "node:crypto";

import { exactRecord, isRuntimeEventWatermark } from "./execution-host-reads.ts";
import { MAX_OBJECT_RESPONSE_BYTES } from "./object-integrity.ts";

export type TransferWindow = Readonly<{
  ticketId: string;
  objectId: string;
  hostId: string;
  storeId: string;
  sessionId: string;
  generation: string;
  correlationId: string;
  direction: "toHost" | "fromHost";
  offset: number;
  length: number;
  sha256: string;
  expiresAt: string;
}>;

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const isUuid = (value: unknown): value is string =>
  typeof value === "string" && uuid.test(value);
const isId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 128;

export function readTransferWindow(input: unknown): TransferWindow {
  const w = exactRecord(input, [
    "ticketId",
    "objectId",
    "hostId",
    "storeId",
    "sessionId",
    "generation",
    "correlationId",
    "direction",
    "offset",
    "length",
    "sha256",
    "expiresAt",
  ]);
  if (
    !w ||
    !isUuid(w.ticketId) ||
    !isUuid(w.objectId) ||
    !isUuid(w.sessionId) ||
    !isUuid(w.correlationId) ||
    !isId(w.hostId) ||
    !isId(w.storeId) ||
    !isRuntimeEventWatermark(w.generation) ||
    w.generation === "0" ||
    (w.direction !== "fromHost" && w.direction !== "toHost") ||
    typeof w.offset !== "number" ||
    !Number.isSafeInteger(w.offset) ||
    w.offset < 0 ||
    typeof w.length !== "number" ||
    !Number.isSafeInteger(w.length) ||
    w.length <= 0 ||
    w.length > MAX_OBJECT_RESPONSE_BYTES ||
    !Number.isSafeInteger(w.offset + w.length) ||
    typeof w.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(w.sha256) ||
    typeof w.expiresAt !== "string" ||
    !Number.isFinite(Date.parse(w.expiresAt)) ||
    new Date(w.expiresAt).toISOString() !== w.expiresAt
  )
    throw new Error("Invalid project transfer window");
  return {
    ticketId: w.ticketId,
    objectId: w.objectId,
    hostId: w.hostId,
    storeId: w.storeId,
    sessionId: w.sessionId,
    generation: w.generation,
    correlationId: w.correlationId,
    direction: w.direction,
    offset: w.offset,
    length: w.length,
    sha256: w.sha256,
    expiresAt: w.expiresAt,
  };
}

export function projectTransferPath(ticketId: string): string {
  if (!isUuid(ticketId)) throw new Error("Invalid project transfer ticket");
  return "/api/execution-host/v1/project-transfers/" + ticketId;
}

function signedWindow(w: TransferWindow): Buffer {
  return Buffer.from(
    JSON.stringify([
      "project-transfer.v1",
      w.direction === "fromHost" ? "PUT" : "GET",
      projectTransferPath(w.ticketId),
      w.ticketId,
      w.objectId,
      w.hostId,
      w.storeId,
      w.sessionId,
      w.generation,
      w.correlationId,
      w.direction,
      w.offset,
      w.length,
      w.sha256,
      w.expiresAt,
    ]),
  );
}
export function projectTransferAuthorization(
  window: TransferWindow,
  key: KeyObject,
): string {
  return (
    "Bearer ept1." + sign(null, signedWindow(window), key).toString("base64url")
  );
}
export function validProjectTransferAuthorization(
  window: TransferWindow,
  key: KeyObject,
  authorization: string | null,
): boolean {
  const match = /^Bearer ept1\.([A-Za-z0-9_-]{86})$/u.exec(authorization ?? "");
  if (!match) return false;
  const signature = Buffer.from(match[1], "base64url");
  return (
    signature.toString("base64url") === match[1] &&
    verify(null, signedWindow(window), key, signature)
  );
}
