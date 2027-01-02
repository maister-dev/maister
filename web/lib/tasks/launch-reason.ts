const REASON_KEYS: Readonly<Record<string, string>> = {
  launch_input_changed: "inputChanged",
  launch_parent_capacity_wait: "parentCapacity",
  launch_attachment_capacity_wait: "attachmentCapacity",
  launch_capacity_wait: "capacity",
  launch_runner_unavailable: "runner",
  flow_runner_unresolved: "runner",
  launch_flow_assets_changed: "assetsChanged",
  launch_capabilities_changed: "assetsChanged",
  launch_settings_changed: "settingsChanged",
  launch_isolation_unavailable: "isolationUnavailable",
  launch_isolation_access_exceeds_ceiling: "isolationAccessExceedsCeiling",
  launch_isolation_executor_unavailable: "isolationExecutorUnavailable",
  launch_workspace_changed: "workspaceChanged",
  launch_source_deadline_expired: "sourceDeadline",
  launch_source_host_unavailable: "executionHostUnavailable",
  launch_not_found: "authorityRevoked",
  workspace_preparation_refused: "workspacePreparationRefused",
  shared_root_host_conflict: "sharedRootHostConflict",
  shared_root_host_unavailable: "sharedRootHostUnavailable",
  launch_execution_host_unavailable: "executionHostUnavailable",
  execution_host_permanently_lost: "executionHostPermanentlyLost",
  launch_execution_host_capacity: "executionHostCapacity",
  launch_execution_host_draining: "executionHostDraining",
  execution_host_quiescence_pending: "executionHostQuiescence",
  host_pressured: "executionHostPressured",
  launch_authority_revoked: "authorityRevoked",
  launch_already_reserved: "alreadyReserved",
  launch_flagged: "held",
  launch_task_held: "held",
  launch_dispatch_committed: "executionStarted",
  launch_state_changed: "statusChanged",
  queue_paused: "paused",
  qualification_required: "qualification",
  qualification_stale: "qualification",
  qualification_evidence_stale: "qualification",
  qualification_parent_unavailable: "parentUnavailable",
  qualification_child_stale: "childChanged",
  launch_status_unavailable: "statusUnavailable",
  launch_storage_unavailable: "storageUnavailable",
  launch_request_invalid: "requestInvalid",
  target_ineligible: "targetIneligible",
  assignment_changed: "assignmentChanged",
  concurrent_primary_agent_forbidden: "concurrentPrimaryAgentForbidden",
  delivery_policy_inconsistent: "deliveryPolicyInconsistent",
  automatic_participation_unavailable: "automaticParticipationUnavailable",
  automatic_agent_not_authorized: "automaticAgentNotAuthorized",
  execution_target_runner_forbidden: "executionTargetRunnerForbidden",
  agent_link_disabled: "targetIneligible",
  launch_automation_not_armed: "automaticAgentNotAuthorized",
  continuation_unsupported: "continuationUnsupported",
};

type IsolationLaunchCode = "PRECONDITION" | "EXECUTOR_UNAVAILABLE";
const ISOLATION_LAUNCH_REASONS: Readonly<
  Record<string, Readonly<Partial<Record<IsolationLaunchCode, string>>>>
> = {
  isolation_unavailable: {
    PRECONDITION: "launch_isolation_unavailable",
    EXECUTOR_UNAVAILABLE: "launch_isolation_executor_unavailable",
  },
  launch_isolation_unavailable: {
    PRECONDITION: "launch_isolation_unavailable",
  },
  access_exceeds_ceiling: {
    PRECONDITION: "launch_isolation_access_exceeds_ceiling",
  },
  launch_isolation_access_exceeds_ceiling: {
    PRECONDITION: "launch_isolation_access_exceeds_ceiling",
  },
  launch_isolation_executor_unavailable: {
    EXECUTOR_UNAVAILABLE: "launch_isolation_executor_unavailable",
  },
};

/** Include internal aliases when choosing the sanitized launch presenter. */
export function isIsolationLaunchReason(reason: unknown): boolean {
  return (
    typeof reason === "string" &&
    Object.hasOwn(ISOLATION_LAUNCH_REASONS, reason)
  );
}

/** Map isolation refusals to the public reason appropriate to the error code. */
export function taskLaunchPublicReason(
  code: string | undefined,
  reason: string,
): string {
  if (!isIsolationLaunchReason(reason)) return reason;

  const publicReason =
    code === "PRECONDITION" || code === "EXECUTOR_UNAVAILABLE"
      ? ISOLATION_LAUNCH_REASONS[reason]?.[code]
      : undefined;

  return publicReason ?? "launch_technical_precondition";
}

/** Public reasons are translated by category; backend messages and enum codes stay in diagnostics. */
export function taskLaunchReasonKey(reason: string): string {
  return `admission.reason.${Object.hasOwn(REASON_KEYS, reason) ? REASON_KEYS[reason] : "technical"}`;
}

/** Public schedule history carries only known admission codes. */
export function scheduleLaunchReason(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;

  return Object.hasOwn(REASON_KEYS, value) ||
    [
      "unconfigured",
      "target_terminal",
      "clarification_pending",
      "blocked",
      "launch_task_missing",
      "launch_manual_authority_required",
    ].includes(value)
    ? value
    : undefined;
}
