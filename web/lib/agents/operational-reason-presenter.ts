/**
 * Client-safe presenter mapping the §8B allowlisted operational & execution-host
 * reason codes to localized message keys without ever exposing host paths,
 * tokens, secrets, or raw backend error strings.
 */

export type OperationalReasonCategory =
  | "authorization"
  | "availability"
  | "protocol"
  | "drift"
  | "integrity"
  | "cleanup";

export type OperationalSafeReasonSpec = Readonly<{
  category: OperationalReasonCategory;
  /** Translation key under `operationalAgents.safeReasons.*` and `apiErrors.*`. */
  key: string;
}>;

export const OPERATIONAL_SAFE_REASONS = {
  // Authorization / binding
  execution_host_not_authorized: {
    category: "authorization",
    key: "execution_host_not_authorized",
  },
  project_binding_required: {
    category: "authorization",
    key: "project_binding_required",
  },
  company_host_grant_required: {
    category: "authorization",
    key: "company_host_grant_required",
  },
  company_host_offer_required: {
    category: "authorization",
    key: "company_host_offer_required",
  },
  company_binding_required: {
    category: "authorization",
    key: "company_binding_required",
  },
  context_project_grant_required: {
    category: "authorization",
    key: "context_project_grant_required",
  },
  stand_connector_route_unavailable: {
    category: "authorization",
    key: "stand_connector_route_unavailable",
  },

  // Host availability / capacity
  execution_host_unavailable: {
    category: "availability",
    key: "execution_host_unavailable",
  },
  execution_host_draining: {
    category: "availability",
    key: "execution_host_draining",
  },
  execution_host_capacity_exhausted: {
    category: "availability",
    key: "execution_host_capacity_exhausted",
  },
  execution_host_runner_unavailable: {
    category: "availability",
    key: "execution_host_runner_unavailable",
  },
  git_source_unavailable: {
    category: "availability",
    key: "git_source_unavailable",
  },

  // Protocol / capability / profile mismatch
  workspace_protocol_unsupported: {
    category: "protocol",
    key: "workspace_protocol_unsupported",
  },
  operational_integrity_unsupported: {
    category: "protocol",
    key: "operational_integrity_unsupported",
  },
  operational_workspace_ref_required: {
    category: "protocol",
    key: "operational_workspace_ref_required",
  },
  read_only_process_unavailable: {
    category: "protocol",
    key: "read_only_process_unavailable",
  },
  unsupported_adapter_skill_discovery: {
    category: "protocol",
    key: "unsupported_adapter_skill_discovery",
  },
  adapter_resume_unsupported: {
    category: "protocol",
    key: "adapter_resume_unsupported",
  },
  workload_probe_required: {
    category: "protocol",
    key: "workload_probe_required",
  },
  operational_delivery_forbidden: {
    category: "protocol",
    key: "operational_delivery_forbidden",
  },
  operational_combination_unsupported: {
    category: "protocol",
    key: "operational_combination_unsupported",
  },

  // Source or qualification drift
  launch_source_host_unavailable: {
    category: "drift",
    key: "launch_source_host_unavailable",
  },
  qualification_evidence_stale: {
    category: "drift",
    key: "qualification_evidence_stale",
  },
  qualification_stale: {
    category: "drift",
    key: "qualification_stale",
  },
  operational_context_snapshot_changed: {
    category: "drift",
    key: "operational_context_snapshot_changed",
  },
  retry_source_unsupported: {
    category: "drift",
    key: "retry_source_unsupported",
  },

  // Integrity verdict & limits
  operational_integrity_refused: {
    category: "integrity",
    key: "operational_integrity_refused",
  },
  operational_context_integrity_refused: {
    category: "integrity",
    key: "operational_context_integrity_refused",
  },
  operational_source_changed: {
    category: "integrity",
    key: "operational_source_changed",
  },
  operational_history_changed: {
    category: "integrity",
    key: "operational_history_changed",
  },
  operational_index_changed: {
    category: "integrity",
    key: "operational_index_changed",
  },
  operational_owned_refs_changed: {
    category: "integrity",
    key: "operational_owned_refs_changed",
  },
  operational_integrity_probe_failed: {
    category: "integrity",
    key: "operational_integrity_probe_failed",
  },
  operational_integrity_limit: {
    category: "integrity",
    key: "operational_integrity_limit",
  },
  operational_execution_not_quiescent: {
    category: "integrity",
    key: "operational_execution_not_quiescent",
  },

  // Preservation / cleanup failure
  operational_evidence_limit: {
    category: "cleanup",
    key: "operational_evidence_limit",
  },
  operational_evidence_race: {
    category: "cleanup",
    key: "operational_evidence_race",
  },
  operational_preservation_failed: {
    category: "cleanup",
    key: "operational_preservation_failed",
  },
  operational_cleanup_fenced: {
    category: "cleanup",
    key: "operational_cleanup_fenced",
  },
  retained_disposition_required: {
    category: "cleanup",
    key: "retained_disposition_required",
  },
} as const satisfies Readonly<Record<string, OperationalSafeReasonSpec>>;

export type OperationalSafeReasonCode = keyof typeof OPERATIONAL_SAFE_REASONS;

export function isAllowlistedOperationalReason(
  reason: unknown,
): reason is OperationalSafeReasonCode {
  return (
    typeof reason === "string" &&
    Object.hasOwn(OPERATIONAL_SAFE_REASONS, reason)
  );
}

export function describeOperationalSafeReason(
  reason: unknown,
): OperationalSafeReasonSpec | null {
  if (!isAllowlistedOperationalReason(reason)) return null;
  return OPERATIONAL_SAFE_REASONS[reason];
}

export function operationalSafeReasonMessageKey(reason: unknown): string | null {
  const spec = describeOperationalSafeReason(reason);
  return spec ? `safeReasons.${spec.key}` : null;
}

export function operationalReasonApiErrorKey(reason: unknown): string | null {
  const spec = describeOperationalSafeReason(reason);
  return spec ? spec.key : null;
}
