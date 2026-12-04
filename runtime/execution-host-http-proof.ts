import {
  createHash,
  randomUUID,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

import { canonicalCommandJson } from "./command-json";

export type ExecutionDeliveryScope = Readonly<{
  sessionId: string;
  generation: string;
}>;

export type ExecutionDeliveryHandover = Readonly<{
  expectedGeneration: string;
  previousProof: string;
}>;

export function deliveryHandoverProofBytes(
  input: Readonly<{
    instanceId: string;
    hostId: string;
    current: ExecutionDeliveryScope;
    offerId: string;
    attachmentId?: string;
    successorPublicKey: string;
  }>,
): Buffer {
  return Buffer.from(
    JSON.stringify([
      "maister-execution-host-handover-v1",
      input.instanceId,
      input.hostId,
      input.current.sessionId,
      input.current.generation,
      input.offerId,
      input.attachmentId ?? null,
      input.successorPublicKey,
    ]),
    "utf8",
  );
}
export const deliveryRequestPaths = {
  receive: "/api/execution-host/v1/receive",
  send: "/api/execution-host/v1/send",
  slotReleases: "/api/execution-host/v1/slot-releases",
  facadeProbe: "/api/execution-host/v1/facade-probe",
} as const;
export type DeliveryRequest = keyof typeof deliveryRequestPaths;

export const executionHostCurrentSessionPath =
  "/api/execution-host/v1/sessions/current";
type SessionAttempt = Readonly<{
  instanceId: string;
  hostId: string;
  attemptId: string;
}>;
type CurrentSessionProof = SessionAttempt &
  Readonly<{ nonce: string; timestamp: string; signature: string }>;

function currentSessionProofBytes(
  proof: Omit<CurrentSessionProof, "signature">,
): Buffer {
  return Buffer.from(
    JSON.stringify([
      "maister-execution-host-current-session-v1",
      "GET",
      executionHostCurrentSessionPath,
      proof.instanceId,
      proof.hostId,
      proof.attemptId,
      proof.nonce,
      proof.timestamp,
    ]),
    "utf8",
  );
}

export function currentSessionAuthorization(
  attempt: SessionAttempt,
  serverTimeMs: number,
  key: KeyObject,
): string {
  const nonce = randomUUID();
  const timestamp = String(Math.trunc(serverTimeMs));
  const signature = sign(
    null,
    currentSessionProofBytes({ ...attempt, nonce, timestamp }),
    key,
  ).toString("base64url");
  return `Bearer ehc1.${attempt.instanceId}.${attempt.hostId}.${attempt.attemptId}.${nonce}.${timestamp}.${signature}`;
}

export function readCurrentSessionAuthorization(
  header: string | null,
): CurrentSessionProof | undefined {
  const proof =
    /^Bearer ehc1\.([a-f0-9-]{36})\.([a-f0-9-]{36})\.([a-f0-9-]{36})\.([a-f0-9-]{36})\.([0-9]{13})\.([A-Za-z0-9_-]{86})$/u.exec(
      header ?? "",
    );
  if (!proof) return;
  const [, instanceId, hostId, attemptId, nonce, timestamp, signature] = proof;
  return { instanceId, hostId, attemptId, nonce, timestamp, signature };
}

export function verifyCurrentSessionAuthorization(
  proof: CurrentSessionProof,
  key: KeyObject,
): boolean {
  const signature = Buffer.from(proof.signature, "base64url");
  return (
    signature.toString("base64url") === proof.signature &&
    verify(null, currentSessionProofBytes(proof), key, signature)
  );
}

export function deliveryProofBytes(
  scope: ExecutionDeliveryScope,
  request: DeliveryRequest,
  nonce: string,
  serverTimeMs: string,
  body: unknown,
): Buffer {
  const digest = createHash("sha256")
    .update(canonicalCommandJson(body))
    .digest("hex");
  return Buffer.from(
    JSON.stringify([
      "maister-execution-host-delivery-proof-v1",
      "POST",
      deliveryRequestPaths[request],
      scope.sessionId,
      scope.generation,
      nonce,
      serverTimeMs,
      digest,
    ]),
    "utf8",
  );
}

export function deliveryAuthorization(
  scope: ExecutionDeliveryScope,
  request: DeliveryRequest,
  clockMs: number,
  body: unknown,
  privateKey: KeyObject,
  nonce: string = randomUUID(),
): string {
  const timestamp = String(Math.trunc(clockMs));
  const signature = sign(
    null,
    deliveryProofBytes(scope, request, nonce, timestamp, body),
    privateKey,
  ).toString("base64url");
  return `Bearer ehs1.${scope.sessionId}.${scope.generation}.${nonce}.${timestamp}.${signature}`;
}
