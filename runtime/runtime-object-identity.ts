import { createHash } from "node:crypto";

const RUNTIME_OBJECT_UUID_NAMESPACE = Buffer.from(
  "6ba7b8119dad11d180b400c04fd430c8",
  "hex",
);

/** Bind retried manager operations to the original object bytes. */
export function deterministicRuntimeObjectId(input: {
  runId: string;
  sourceKey: string;
  sha256: string;
}): string {
  const name = [
    "urn:maister:runtime-object",
    `run:${encodeURIComponent(input.runId)}`,
    `source:${encodeURIComponent(input.sourceKey)}`,
    `sha256:${input.sha256}`,
  ].join(":");
  const bytes = Buffer.from(
    createHash("sha1")
      .update(RUNTIME_OBJECT_UUID_NAMESPACE.toString("hex"), "hex")
      .update(name, "utf8")
      .digest()
      .subarray(0, 16),
  );

  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export type CapabilityCompanionKind = "capability_profile" | "capability_instructions";

/** A retry keeps the node attempt, while a replacement assignment owns new objects. */
export function capabilityCompanionObjectId(input: Readonly<{
  runId: string;
  sourceId: string;
  assignmentId: string;
  kind: CapabilityCompanionKind;
  sha256: string;
}>): string {
  return deterministicRuntimeObjectId({
    runId: input.runId,
    sourceKey: `${input.kind}:${input.sourceId}:assignment:${input.assignmentId}`,
    sha256: input.sha256,
  });
}
