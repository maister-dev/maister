import type { ExecutionHostDescriptor } from "./execution-host-descriptor.ts";

import { createHash } from "node:crypto";

import { canonicalCommandJson } from "./command-json.ts";

export const executionHostModes = ["wss", "httpsPoll"] as const;
export type ExecutionHostMode = (typeof executionHostModes)[number];
export const SUPPORTED_EXECUTION_HOST_WIRE_VERSIONS: readonly number[] = [1];
export const EXECUTION_HOST_SESSION_OFFER_TTL_MS = 30_000;
export type ExecutionHostFallback = Readonly<{
  reason: "upgrade_unavailable_observed";
  observedStatus?: number;
}>;

export type ExecutionHostOutboxContinuity = Readonly<{
  streamId: string;
  nextSequence: string;
  acknowledgedThrough: string | null;
}>;

export type ExecutionHostHello = Readonly<{
  helloVersion: 1;
  instanceId: string;
  hostKey: string;
  bootId: string;
  storeId: string;
  observationId: string;
  supportedWireVersions: readonly number[];
  capabilities: readonly string[];
  ownerSlots: number;
  transportFallback?: ExecutionHostFallback;
  outboxContinuity?: ExecutionHostOutboxContinuity;
}> &
  Pick<
    ExecutionHostDescriptor,
    "supervisor" | "backend" | "daemonEnvironment" | "executionEnvironment"
  >;

export function helloOfferDigest(
  mode: ExecutionHostMode,
  hello: ExecutionHostHello,
): string {
  return createHash("sha256")
    .update(canonicalCommandJson({ mode, hello }))
    .digest("hex");
}
