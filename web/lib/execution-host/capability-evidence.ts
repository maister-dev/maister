import "server-only";

import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { ExecutionHost } from "@/lib/db/schema";
import type { ExecutionHostDescriptor } from "../../../runtime/execution-host-descriptor";

import { sql, type SQL } from "drizzle-orm";

import { parseCapabilityEvidenceEnvelope } from "../../../runtime/structured-ask-capability";
import { IsolationCapabilitySchema, isolationCapabilityDigest, type IsolationCapability } from "../../../runtime/execution-isolation";
import { negotiatedExecutionIsolation } from "../../../runtime/execution-host-profile";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { executionHosts } from "@/lib/db/schema";

export function executionProfileDigest(
  lease: Pick<ActiveDeliveryLease, "generation" | "mode" | "effectiveOperations">,
): string {
  return workspaceEvidenceDigest({
    generation: lease.generation.toString(),
    mode: lease.mode,
    operations: [...lease.effectiveOperations].sort(),
  });
}

/**
 * Strip volatile/fenced capability keys from `execution_hosts.capabilities`
 * while preserving unrelated fields (`dataPlane`, `workspaceProtocol`, etc.).
 */
export function stripStaleCapabilityEvidenceSql(): SQL {
  return sql`${executionHosts.capabilities} - 'structuredAskMediaVersion' - 'structuredAskFileRunners' - 'multiWindowUploadV2' - 'workspaceFileRefV1' - 'workspaceSyncResolver' - 'workspaceGitRecovery' - 'workspaceBranchUpdate' - 'operationalWorkspace' - 'workspaceOutputVerification' - 'isolation' - 'capabilityEvidence'`;
}

/** Align direct observations with the periodic registry refresh and host memo lifetime. */
export const DIRECT_CAPABILITY_EVIDENCE_MAX_AGE_MS = 2 * 60_000;
const DIRECT_CAPABILITY_EVIDENCE_FUTURE_SKEW_MS = 60_000;

export function isDirectEvidenceFresh(
  evidence: NonNullable<ReturnType<typeof parseCapabilityEvidenceEnvelope>>,
  host: Pick<ExecutionHost, "lastBootId">,
  nowMs: number = Date.now(),
  maxDirectAgeMs: number = DIRECT_CAPABILITY_EVIDENCE_MAX_AGE_MS,
): boolean {
  if (evidence.sourceMode !== "direct" || host.lastBootId === null || evidence.bootId !== host.lastBootId)
    return false;
  const ageMs = nowMs - Date.parse(evidence.observedAt);
  return ageMs <= maxDirectAgeMs && ageMs >= -DIRECT_CAPABILITY_EVIDENCE_FUTURE_SKEW_MS;
}

export function isolationMatchesEnrolledDescriptor(
  capability: IsolationCapability,
  descriptor: ExecutionHostDescriptor,
): boolean {
  const environment = descriptor.executionEnvironment;
  return descriptor.source === "enrolled" &&
    descriptor.supervisor?.buildId === capability.build &&
    environment?.os === capability.os &&
    environment.version === capability.osVersion &&
    environment.arch === capability.arch;
}

export type IsolationDeliveryEvidence = Pick<
  ActiveDeliveryLease,
  | "bootId"
  | "credentialGeneration"
  | "effectiveOperations"
  | "generation"
  | "hostId"
  | "mode"
  | "observationId"
  | "sessionId"
  | "storeId"
>;

export function readQualifiedIsolationCapability(
  host: Pick<ExecutionHost, "id" | "hostKey" | "kind" | "readiness" | "retiredAt" | "lastBootId" | "capabilities">,
  lease: IsolationDeliveryEvidence | null,
  nowMs?: number,
): Readonly<{ capability: IsolationCapability; digest: string }> | null {
  if (host.retiredAt !== null) return null;
  const evidence = parseCapabilityEvidenceEnvelope(host.capabilities.capabilityEvidence);
  const parsed = IsolationCapabilitySchema.safeParse(host.capabilities.isolation);
  if (!evidence || !parsed.success) return null;
  const capability = parsed.data;
  if (capability.hostKey !== host.hostKey || capability.bootId !== evidence.bootId ||
    capability.storeId !== evidence.storeId || host.lastBootId !== capability.bootId) return null;
  if (host.kind === "outbound") {
    if (!lease || lease.hostId !== host.id || !negotiatedExecutionIsolation(lease.effectiveOperations) ||
      !evidenceMatchesActiveLease(evidence, lease)) return null;
  } else if (host.readiness !== "ready" || !isDirectEvidenceFresh(evidence, host, nowMs)) {
    return null;
  }
  return { capability, digest: isolationCapabilityDigest(capability) };
}

export function evidenceMatchesActiveLease(
  rawEvidence: unknown,
  lease: IsolationDeliveryEvidence,
): boolean {
  const evidence = parseCapabilityEvidenceEnvelope(rawEvidence);

  if (
    !evidence ||
    evidence.sourceMode !== "outbound" ||
    lease.observationId === null
  ) {
    return false;
  }

  return (
    evidence.bootId === lease.bootId &&
    evidence.storeId === lease.storeId &&
    evidence.observationId === lease.observationId &&
    evidence.deliveryGeneration === lease.generation.toString() &&
    String(evidence.credentialGeneration ?? "") ===
      lease.credentialGeneration.toString() &&
    evidence.sessionId === lease.sessionId &&
    evidence.mode === lease.mode &&
    evidence.effectiveProfileDigest === executionProfileDigest(lease)
  );
}
