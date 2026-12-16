import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { CapabilityHostSnapshot } from "./capability-decision";

import { missingProjectRunOperations } from "../../../runtime/execution-host-control";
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

export function runnerTransportRefusal(operations: readonly string[]) {
  if (!supportsRunnerCheck(operations))
    return "runner_check_unsupported" as const;
  if (missingProjectRunOperations(operations).length)
    return "host_transport_operations_unavailable" as const;

  return null;
}

type ProjectReadinessEvidence = Readonly<{
  runnerRevision: string;
  effectiveProfileDigest: string;
}>;

/** Callers scope these rows to the current grant, workload observation and unexpired witness. */
export function matchesProjectRunnerEvidence(
  evidence: ProjectReadinessEvidence | null,
  runnerRevision: string,
  effectiveProfileDigest: string,
): boolean {
  return (
    evidence !== null &&
    evidence.runnerRevision === runnerRevision &&
    evidence.effectiveProfileDigest === effectiveProfileDigest
  );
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

  const needsMultiWindow =
    host.kind === "outbound" &&
    demand.maxUploadBytes !== undefined &&
    demand.maxUploadBytes > MAX_OBJECT_RESPONSE_BYTES;
  const needsWorkspaceFileRef =
    host.kind === "outbound" && demand.requireWorkspaceFileRef === true;

  if (!needsMultiWindow && !needsWorkspaceFileRef) {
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

export function flowFormConsumerKinds(
  nodes: Iterable<{
    nodeType: string;
    session?: string;
    input?: { form_answers?: readonly unknown[] };
    settings?: unknown;
  }>,
): { hasCliCheckFormAnswers: boolean; aiFormConsumerSessions: string[] } {
  let hasCliCheckFormAnswers = false;
  const aiSessions = new Set<string>();

  for (const node of nodes) {
    if (!node.input?.form_answers?.length) continue;
    if (node.nodeType === "cli" || node.nodeType === "check") {
      hasCliCheckFormAnswers = true;
    } else {
      const session =
        node.session ??
        (node.settings as { session?: string } | undefined)?.session ??
        "default";

      aiSessions.add(session);
    }
  }

  return {
    hasCliCheckFormAnswers,
    aiFormConsumerSessions: [...aiSessions],
  };
}
