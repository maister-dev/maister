import "server-only";

import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { ExecutionHost } from "@/lib/db/schema";

import { and, eq } from "drizzle-orm";

import {
  parseCapabilityEvidenceEnvelope,
  parseStructuredAskTuple,
} from "../../../runtime/structured-ask-capability";
import { workloadVariants } from "../../../runtime/execution-host-profile";
import { MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY } from "../../../runtime/object-transfer-windows";
import { executionAssignments, executionHosts } from "@/lib/db/schema";

import { evidenceMatchesActiveLease } from "./capability-evidence";
import { readActiveDeliveryLease } from "./enrollment/session-lease";

export type CapabilityDecisionReason =
  | "allowed"
  | "assignment_inactive"
  | "host_unavailable"
  | "evidence_stale_or_missing"
  | "outbound_lease_inactive"
  | "data_plane_unsupported"
  | "multi_window_upload_unsupported"
  | "workspace_file_ref_unsupported"
  | "steer_unsupported"
  | "checkpoint_unsupported"
  | "output_verification_unsupported"
  | "structured_ask_unqualified"
  | "runner_not_qualified"
  | "domain_flag_disabled";

export type CapabilityDecision = Readonly<{
  allowed: boolean;
  reason: CapabilityDecisionReason;
}>;

export type AiFileQuestionDomain =
  | "task"
  | "specialist"
  | "librarian"
  | "space"
  | "scratch"
  | "flow";

export type CapabilityRequest =
  | Readonly<{
      kind: "data_plane_media";
      requireMultiWindowUpload?: boolean;
      requireWorkspaceFileRef?: boolean;
    }>
  | Readonly<{
      kind: "ai_file_question";
      runner: { adapter: string; model: string } | null;
      domain?: AiFileQuestionDomain;
    }>
  | Readonly<{
      kind: "steer";
    }>
  | Readonly<{
      kind: "session_checkpoint";
    }>
  | Readonly<{
      kind: "output_verification";
    }>;

export type CapabilityHostSnapshot = Pick<
  ExecutionHost,
  "id" | "kind" | "readiness" | "retiredAt" | "lastBootId" | "capabilities"
>;

const OUTBOUND_RUNTIME_OBJECT_OPERATIONS = [
  "reserveRuntimeObject",
  "uploadRuntimeObject",
  "openRuntimeObjectContent",
] as const;

/**
 * Direct-host capability evidence freshness bound, aligned with the 60 s
 * `system_sweep` direct-registration refresh and 30 s `HOST_MEMO_TTL_MS`.
 */
export const DIRECT_CAPABILITY_EVIDENCE_MAX_AGE_MS = 2 * 60_000;
const DIRECT_CAPABILITY_EVIDENCE_FUTURE_SKEW_MS = 60_000;

export type CapabilityEvaluationOptions = Readonly<{
  nowMs?: number;
  maxDirectAgeMs?: number;
}>;

const DOMAIN_FLAG_ENV: Readonly<
  Partial<Record<AiFileQuestionDomain, string>>
> = {
  task: "MAISTER_R3_TASK_FILE_QUESTIONS",
  specialist: "MAISTER_R3_SPECIALIST_FILE_QUESTIONS",
  librarian: "MAISTER_R3_LIBRARIAN_FILE_QUESTIONS",
  space: "MAISTER_R3_SPACE_FILE_QUESTIONS",
};

function domainFlagEnabled(domain: AiFileQuestionDomain | undefined): boolean {
  if (!domain) return true;
  const envVar = DOMAIN_FLAG_ENV[domain];

  if (!envVar) return true;

  return process.env[envVar] === "1";
}

function readDataPlaneRuntimeObjects(
  capabilities: Record<string, unknown>,
): boolean {
  const dataPlane = capabilities.dataPlane;

  if (!dataPlane || typeof dataPlane !== "object" || Array.isArray(dataPlane)) {
    return false;
  }

  return (dataPlane as { runtimeObjects?: unknown }).runtimeObjects === true;
}

export function isDirectEvidenceFresh(
  evidence: NonNullable<ReturnType<typeof parseCapabilityEvidenceEnvelope>>,
  host: CapabilityHostSnapshot,
  nowMs: number = Date.now(),
  maxDirectAgeMs: number = DIRECT_CAPABILITY_EVIDENCE_MAX_AGE_MS,
): boolean {
  if (
    evidence.sourceMode !== "direct" ||
    host.lastBootId === null ||
    evidence.bootId !== host.lastBootId
  ) {
    return false;
  }
  const observedMs = Date.parse(evidence.observedAt);
  if (!Number.isFinite(observedMs)) return false;
  const ageMs = nowMs - observedMs;

  return (
    ageMs <= maxDirectAgeMs &&
    ageMs >= -DIRECT_CAPABILITY_EVIDENCE_FUTURE_SKEW_MS
  );
}

/**
 * Single authoritative 5-step Decision A capability evaluator:
 * 1. Current implementation & fresh evidence
 * 2. Negotiated operations & transport
 * 3. Host binding & readiness
 * 4. Explicitly separated consumer-class dimension (`data_plane_media` vs `ai_file_question` vs `steer`)
 * 5. Native owner & domain feature-flag policy
 */
export function evaluateHostCapability(
  host: CapabilityHostSnapshot | null | undefined,
  lease: ActiveDeliveryLease | null | undefined,
  request: CapabilityRequest,
  opts?: CapabilityEvaluationOptions,
): CapabilityDecision {
  // Step 1 & 3: host lifecycle & fresh authority evidence.
  if (!host || host.retiredAt !== null) {
    return { allowed: false, reason: "host_unavailable" };
  }

  const nowMs = opts?.nowMs ?? Date.now();
  const maxDirectAgeMs =
    opts?.maxDirectAgeMs ?? DIRECT_CAPABILITY_EVIDENCE_MAX_AGE_MS;
  const capabilities = host.capabilities ?? {};
  const evidence = parseCapabilityEvidenceEnvelope(
    capabilities.capabilityEvidence,
  );
  if (capabilities.capabilityEvidence !== undefined && !evidence) {
    return { allowed: false, reason: "evidence_stale_or_missing" };
  }

  if (host.kind === "outbound") {
    if (!lease || lease.hostId !== host.id) {
      return { allowed: false, reason: "outbound_lease_inactive" };
    }
  } else {
    if (host.readiness !== "ready") {
      return { allowed: false, reason: "host_unavailable" };
    }
    if (
      request.kind !== "steer" &&
      request.kind !== "session_checkpoint" &&
      evidence &&
      !isDirectEvidenceFresh(evidence, host, nowMs, maxDirectAgeMs)
    ) {
      return { allowed: false, reason: "evidence_stale_or_missing" };
    }
  }

  // Step 2 & 4: transport / consumer-class separation.
  if (request.kind === "steer") {
    if (host.kind === "outbound") {
      return lease!.effectiveOperations.includes("steer") &&
        lease!.effectiveOperations.includes(workloadVariants.steer.token)
        ? { allowed: true, reason: "allowed" }
        : { allowed: false, reason: "steer_unsupported" };
    }

    return { allowed: true, reason: "allowed" };
  }

  if (request.kind === "session_checkpoint") {
    if (host.kind === "outbound") {
      return lease!.effectiveOperations.includes("checkpointSession")
        ? { allowed: true, reason: "allowed" }
        : { allowed: false, reason: "checkpoint_unsupported" };
    }

    return { allowed: true, reason: "allowed" };
  }

  if (request.kind === "output_verification") {
    if (host.kind === "outbound") {
      if (
        evidence &&
        !evidenceMatchesActiveLease(capabilities.capabilityEvidence, lease!)
      ) {
        return { allowed: false, reason: "evidence_stale_or_missing" };
      }

      return lease!.effectiveOperations.includes("verifyWorkspaceOutputs") &&
        lease!.effectiveOperations.includes(
          workloadVariants.verifyWorkspaceOutputs.token,
        )
        ? { allowed: true, reason: "allowed" }
        : { allowed: false, reason: "output_verification_unsupported" };
    }

    if (!evidence) {
      return { allowed: false, reason: "evidence_stale_or_missing" };
    }

    return capabilities.workspaceOutputVerification === 1
      ? { allowed: true, reason: "allowed" }
      : { allowed: false, reason: "output_verification_unsupported" };
  }

  if (request.kind === "data_plane_media") {
    if (host.kind === "outbound") {
      const hasOps = OUTBOUND_RUNTIME_OBJECT_OPERATIONS.every((op) =>
        lease!.effectiveOperations.includes(op),
      );

      if (!hasOps) {
        return { allowed: false, reason: "data_plane_unsupported" };
      }
      if (
        evidence &&
        !evidenceMatchesActiveLease(capabilities.capabilityEvidence, lease!)
      ) {
        return { allowed: false, reason: "evidence_stale_or_missing" };
      }
      if (
        (request.requireMultiWindowUpload || request.requireWorkspaceFileRef) &&
        !evidence
      ) {
        return { allowed: false, reason: "evidence_stale_or_missing" };
      }
    } else if (!readDataPlaneRuntimeObjects(capabilities)) {
      return { allowed: false, reason: "data_plane_unsupported" };
    } else if (
      (request.requireMultiWindowUpload || request.requireWorkspaceFileRef) &&
      !evidence
    ) {
      return { allowed: false, reason: "evidence_stale_or_missing" };
    }

    if (request.requireMultiWindowUpload) {
      if (
        capabilities.multiWindowUploadV2 !== true ||
        (host.kind === "outbound" &&
          !lease!.effectiveOperations.includes(
            MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
          ))
      ) {
        return { allowed: false, reason: "multi_window_upload_unsupported" };
      }
    }

    if (
      request.requireWorkspaceFileRef &&
      capabilities.workspaceFileRefV1 !== true
    ) {
      return { allowed: false, reason: "workspace_file_ref_unsupported" };
    }

    // Host-only data-plane media does NOT require MAISTER_STRUCTURED_ASK_FILE_RUNNERS.
    return { allowed: true, reason: "allowed" };
  }

  // Consumer class: `ai_file_question`.
  // Keep strict Decision A order: Step 1 (freshness) -> Step 2 (ops) -> Step 4 (tuple + runner) -> Step 5 (domain flag).
  if (host.kind === "outbound") {
    if (
      !evidence ||
      !evidenceMatchesActiveLease(capabilities.capabilityEvidence, lease!)
    ) {
      return { allowed: false, reason: "evidence_stale_or_missing" };
    }
    const hasOps =
      lease!.effectiveOperations.includes("capabilities") &&
      OUTBOUND_RUNTIME_OBJECT_OPERATIONS.every((op) =>
        lease!.effectiveOperations.includes(op),
      );

    if (!hasOps) {
      return { allowed: false, reason: "data_plane_unsupported" };
    }
  } else {
    if (!evidence) {
      return { allowed: false, reason: "evidence_stale_or_missing" };
    }
    if (!readDataPlaneRuntimeObjects(capabilities)) {
      return { allowed: false, reason: "data_plane_unsupported" };
    }
  }

  const tuple = parseStructuredAskTuple(
    capabilities.structuredAskMediaVersion,
    capabilities.structuredAskFileRunners,
  );

  if (
    !tuple.ok ||
    tuple.structuredAskMediaVersion !== 2 ||
    !tuple.structuredAskFileRunners?.length
  ) {
    return { allowed: false, reason: "structured_ask_unqualified" };
  }

  if (!request.runner) {
    return { allowed: false, reason: "runner_not_qualified" };
  }

  const runnerPair = `${request.runner.adapter}:${request.runner.model}`;

  if (!tuple.structuredAskFileRunners.includes(runnerPair)) {
    return { allowed: false, reason: "runner_not_qualified" };
  }

  if (!domainFlagEnabled(request.domain)) {
    return { allowed: false, reason: "domain_flag_disabled" };
  }

  return { allowed: true, reason: "allowed" };
}

/**
 * Evaluate a capability request against the currently active execution assignment
 * (locking the assignment/host rows `FOR SHARE` inside the caller's transaction).
 */
export async function evaluateAssignmentCapability(
  tx: Db,
  assignmentId: string | null | undefined,
  request: CapabilityRequest,
  opts?: CapabilityEvaluationOptions,
): Promise<CapabilityDecision> {
  if (!assignmentId) {
    return { allowed: false, reason: "assignment_inactive" };
  }

  const [host] = await tx
    .select({
      id: executionHosts.id,
      kind: executionHosts.kind,
      readiness: executionHosts.readiness,
      retiredAt: executionHosts.retiredAt,
      lastBootId: executionHosts.lastBootId,
      capabilities: executionHosts.capabilities,
    })
    .from(executionAssignments)
    .innerJoin(
      executionHosts,
      eq(executionHosts.id, executionAssignments.executionHostId),
    )
    .where(
      and(
        eq(executionAssignments.id, assignmentId),
        eq(executionAssignments.state, "active"),
      ),
    )
    .for("share");

  if (!host) {
    return { allowed: false, reason: "assignment_inactive" };
  }

  const lease =
    host.kind === "outbound"
      ? await readActiveDeliveryLease(tx, host.id)
      : undefined;

  return evaluateHostCapability(host, lease, request, opts);
}
