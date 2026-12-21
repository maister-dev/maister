import type { platformAcpRunners } from "@/lib/db/schema";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { CapabilityHostSnapshot } from "./capability-decision";

import { runnerSmokeProfileDigest } from "../../../runtime/runner-smoke-profile";
import { runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import { PROJECT_RUNNER_CHECK_CAPABILITY } from "../../../runtime/execution-host-runner-check";
import { MAX_OBJECT_RESPONSE_BYTES } from "../../../runtime/object-integrity";
import { EXECUTION_HOST_CAPABILITY_LIMITS } from "../../../runtime/structured-ask-capability";

import { evaluateHostCapability } from "./capability-decision";

export function supportsRunnerCheck(operations: readonly string[]): boolean {
  return (
    operations.includes("checkProjectRunner") &&
    operations.includes(PROJECT_RUNNER_CHECK_CAPABILITY)
  );
}

export function runnerTransportRefusal(
  operations: readonly string[],
  options?: Readonly<{ requiresRepositorySource?: boolean }>,
) {
  if (!supportsRunnerCheck(operations))
    return "runner_check_unsupported" as const;
  const required =
    options?.requiresRepositorySource === false
      ? [
          "health",
          "capabilities",
          "diagnostics",
          "applyProjectBinding",
          "probeProjectFacade",
        ]
      : [
          "health",
          "capabilities",
          "diagnostics",
          "applyProjectBinding",
          "resolveWorkspaceRevision",
          "probeProjectFacade",
        ];
  // A runner probe must not demand unrelated review, session or Git actions.
  if (!required.every((method) => operations.includes(method)))
    return "host_transport_operations_unavailable" as const;

  return null;
}

export function projectRunnerSmokeDigest(runner: typeof platformAcpRunners.$inferSelect): string {
  return runnerSmokeProfileDigest(runnerSupervisorInput({
    snapshot: { ...runner, providerKind: runner.provider.kind },
  }));
}

type ProjectReadinessEvidence = Readonly<{
  runnerRevision: string;
  effectiveProfileDigest: string;
  reason: string | null;
  runnerSmokeProfileDigest: string | null;
}>;

/** Callers scope these rows to the current grant, workload observation and unexpired witness. */
export function matchesProjectRunnerEvidence(
  evidence: ProjectReadinessEvidence | null,
  runnerRevision: string,
  effectiveProfileDigest: string,
  expectedSmoke: string,
  options?: Readonly<{ requiresRepositorySource?: boolean }>,
): boolean {
  if (
    evidence === null ||
    evidence.runnerRevision !== runnerRevision ||
    evidence.effectiveProfileDigest !== effectiveProfileDigest
  ) {
    return false;
  }
  if (evidence.reason === null) {
    return evidence.runnerSmokeProfileDigest === expectedSmoke;
  }
  if (
    options?.requiresRepositorySource === false &&
    evidence.reason === "git_source_unavailable"
  ) {
    return evidence.runnerSmokeProfileDigest === expectedSmoke;
  }
  return true;
}

export type PlacementUploadCapabilityDemand = Readonly<{
  maxUploadBytes?: number;
  requireWorkspaceFileRef?: boolean;
}>;

export function placementUploadCapabilityRefusal(
  host: CapabilityHostSnapshot,
  lease: ActiveDeliveryLease | null | undefined,
  demand: PlacementUploadCapabilityDemand,
): string | null {
  if (
    demand.maxUploadBytes !== undefined &&
    demand.maxUploadBytes > EXECUTION_HOST_CAPABILITY_LIMITS.maxObjectBytes
  ) {
    return "attachment_too_large";
  }

  const needsDataPlaneMedia = demand.maxUploadBytes !== undefined;
  const needsMultiWindow =
    host.kind === "outbound" &&
    demand.maxUploadBytes !== undefined &&
    demand.maxUploadBytes > MAX_OBJECT_RESPONSE_BYTES;
  const needsWorkspaceFileRef = demand.requireWorkspaceFileRef === true;

  if (!needsDataPlaneMedia && !needsMultiWindow && !needsWorkspaceFileRef) {
    return null;
  }

  const decision = evaluateHostCapability(host, lease, {
    kind: "data_plane_media",
    requireMultiWindowUpload: needsMultiWindow,
    requireWorkspaceFileRef: needsWorkspaceFileRef,
  });

  if (decision.allowed) return null;

  return decision.reason;
}
