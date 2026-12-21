import "server-only";

import type { ActiveDeliveryLease } from "./enrollment/session-lease";

import { sql, type SQL } from "drizzle-orm";

import { parseCapabilityEvidenceEnvelope } from "../../../runtime/structured-ask-capability";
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
  return sql`${executionHosts.capabilities} - 'structuredAskMediaVersion' - 'structuredAskFileRunners' - 'multiWindowUploadV2' - 'workspaceFileRefV1' - 'workspaceSyncResolver' - 'workspaceGitRecovery' - 'operationalWorkspace' - 'workspaceOutputVerification' - 'capabilityEvidence'`;
}

export function evidenceMatchesActiveLease(
  rawEvidence: unknown,
  lease: ActiveDeliveryLease,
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
