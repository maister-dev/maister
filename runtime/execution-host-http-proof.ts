import { createHash, randomUUID, sign, type KeyObject } from "node:crypto";

import { canonicalCommandJson } from "./command-json";

export type ExecutionDeliveryScope = Readonly<{
  sessionId: string;
  generation: string;
}>;
export const deliveryRequestPaths = {
  receive: "/api/execution-host/v1/receive",
  send: "/api/execution-host/v1/send",
} as const;
export type DeliveryRequest = keyof typeof deliveryRequestPaths;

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
): string {
  const nonce = randomUUID();
  const timestamp = String(Math.trunc(clockMs));
  const signature = sign(
    null,
    deliveryProofBytes(scope, request, nonce, timestamp, body),
    privateKey,
  ).toString("base64url");
  return `Bearer ehs1.${scope.sessionId}.${scope.generation}.${nonce}.${timestamp}.${signature}`;
}
