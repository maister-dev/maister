import { z } from "zod";

import { contentDigest } from "@/lib/evaluations/digest";

export const operationKey = z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);
export const operationTuple = z.strictObject({
  kind: z.string().min(1).max(256),
  version: z.number().int().positive().max(2147483647),
  destination: z.string().min(1).max(512),
  key: operationKey,
});
export type OperationTuple = z.infer<typeof operationTuple>;

export function externalRequestDigest(body: unknown): string {
  return contentDigest(["external-request/v1", body]);
}

export function operationIdentity(tokenId: string, tuple: OperationTuple) {
  return {
    integrationScopeKey: "token:" + tokenId,
    operationKind: tuple.kind,
    operationVersion: tuple.version,
    destinationKey: tuple.destination,
    idempotencyKey: "v1:" + contentDigest(["external-key/v1", tuple.key]),
  };
}

export function qualifiedNativeKey(
  tokenId: string,
  tuple: OperationTuple,
): string {
  return (
    "ext:" +
    contentDigest(["external-native/v1", operationIdentity(tokenId, tuple)])
  );
}

// UUIDv8 carries a domain-specific digest for native stores that require UUIDs.
export function qualifiedNativeUUID(
  tokenId: string,
  tuple: OperationTuple,
): string {
  const hash = contentDigest([
    "external-native-uuid/v1",
    operationIdentity(tokenId, tuple),
  ]);
  const variant = ((parseInt(hash[16], 16) & 3) | 8).toString(16);

  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    "8" + hash.slice(13, 16),
    variant + hash.slice(17, 20),
    hash.slice(20, 32),
  ].join("-");
}
