// FR-F1/F2: staged launch progress for the streaming-POST launch (Option 2,
// sub-plan 2026-06-17). These frames travel on the launch request's OWN
// `text/event-stream` response — NOT the run SSE — so they carry no `id:`
// line (they are not durable canonical execution-event entries), mirroring the
// run-stream's synthetic timeout event.

export type LaunchStage =
  | "precondition"
  | "worktree_created"
  | "materializing"
  | "spawning"
  | "session_ready"
  | "workspace_preparing";

export const LAUNCH_STAGES: readonly LaunchStage[] = [
  "precondition",
  "worktree_created",
  "materializing",
  "spawning",
  "session_ready",
  "workspace_preparing",
];

export type LaunchProgressEvent = {
  type: "scratch.launch_progress";
  stage: LaunchStage;
  adapter?: string;
  runId?: string;
  dialogUrl?: string;
};

export function launchProgress(
  stage: LaunchStage,
  adapter?: string,
  readyRoute?: { runId: string; dialogUrl: string },
): LaunchProgressEvent {
  return {
    type: "scratch.launch_progress",
    stage,
    ...(adapter ? { adapter } : {}),
    ...(readyRoute ?? {}),
  };
}

function sseData(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export function formatLaunchProgressFrame(ev: LaunchProgressEvent): string {
  return sseData(ev);
}

export function formatLaunchResultFrame(result: unknown): string {
  return sseData({ type: "scratch.launch_result", result });
}

export type LaunchErrorDetails = {
  reason: "flow_runner_unresolved" | "consensus_runner_unresolved";
  slotKey: string;
  label: string;
};

/** Expose only the role identifiers needed for launch remediation. */
export function readLaunchErrorDetails(
  value: unknown,
): LaunchErrorDetails | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !("reason" in value) ||
    (value.reason !== "flow_runner_unresolved" &&
      value.reason !== "consensus_runner_unresolved") ||
    !("slotKey" in value) ||
    typeof value.slotKey !== "string" ||
    !("label" in value) ||
    typeof value.label !== "string"
  )
    return undefined;

  return { reason: value.reason, slotKey: value.slotKey, label: value.label };
}

export const SCRATCH_LAUNCH_ERROR_REASONS = [
  "request_id_conflict",
  "launch_key_conflict",
  "linked_task_requires_project_visibility",
  "private_scratch_managed_branch",
  "workspace_protocol_unsupported",
  "workspace_file_ref_unsupported",
  "runner_unqualified",
  "file_limit_exceeded",
  "invalid_file_reference",
  "transfer_interrupted",
  "pending_recovery",
  "unsafe_to_retry",
  "capacity_exhausted",
  "host_unavailable",
] as const;

export type ScratchLaunchErrorReason =
  (typeof SCRATCH_LAUNCH_ERROR_REASONS)[number];

const SCRATCH_LAUNCH_ERROR_REASON_SET = new Set<string>(
  SCRATCH_LAUNCH_ERROR_REASONS,
);

export function readScratchLaunchErrorReason(
  value: unknown,
): ScratchLaunchErrorReason | undefined {
  return typeof value === "string" && SCRATCH_LAUNCH_ERROR_REASON_SET.has(value)
    ? (value as ScratchLaunchErrorReason)
    : undefined;
}

const SCRATCH_SAFE_MESSAGES: Readonly<Record<ScratchLaunchErrorReason, string>> = {
  request_id_conflict: "This launch request ID was already used with different inputs.",
  launch_key_conflict: "This launch key was already used with different inputs.",
  linked_task_requires_project_visibility: "Scratch runs linked to a task must use project visibility.",
  private_scratch_managed_branch: "Private scratch runs cannot launch from managed branches.",
  workspace_protocol_unsupported: "The selected execution host does not support workspace preparation.",
  workspace_file_ref_unsupported: "The selected execution host does not support workspace file references.",
  runner_unqualified: "The selected runner does not satisfy this launch's capability requirements.",
  file_limit_exceeded: "Attachments exceed the allowed file count or size limit.",
  invalid_file_reference: "One or more workspace file references are invalid.",
  transfer_interrupted: "Attachment transfer was interrupted before completion.",
  pending_recovery: "Launch is still reconciling with the execution host.",
  unsafe_to_retry: "Launch cannot be retried safely in its current state.",
  capacity_exhausted: "Execution capacity is currently full. Try again shortly.",
  host_unavailable: "No eligible execution host is currently available.",
};

const SCRATCH_SAFE_CODE_MESSAGES: Readonly<Record<string, string>> = {
  CONFIG: "Invalid scratch run launch configuration.",
  PRECONDITION: "Scratch run launch precondition failed.",
  CONFLICT: "Scratch run launch conflicted with current state.",
  UNAUTHORIZED: "You are not authorized to launch this scratch run.",
  NOT_FOUND: "Requested project or launch target was not found.",
  EXECUTOR_UNAVAILABLE: "Execution host is currently unavailable.",
  INTERNAL: "Scratch run launch failed due to an internal error.",
};

const SCRATCH_REASON_FROM_INTERNAL: Readonly<Record<string, ScratchLaunchErrorReason>> = {
  launch_workspace_changed: "unsafe_to_retry",
  workspace_input_changed: "unsafe_to_retry",
  project_git_source_unavailable: "unsafe_to_retry",
  launch_execution_host_capacity: "capacity_exhausted",
  host_capacity_full: "capacity_exhausted",
  host_overloaded: "capacity_exhausted",
  host_pressured: "capacity_exhausted",
  launch_execution_host_unavailable: "host_unavailable",
  launch_execution_host_draining: "host_unavailable",
  project_binding_required: "host_unavailable",
  facade_web_unreachable: "host_unavailable",
  evidence_stale_or_missing: "host_unavailable",
  outbound_lease_inactive: "host_unavailable",
  host_unavailable: "host_unavailable",
  host_not_ready: "host_unavailable",
  host_retired: "host_unavailable",
  host_channel_unavailable: "host_unavailable",
  placement_unavailable: "host_unavailable",
  no_eligible_host: "host_unavailable",
  workspace_protocol_unsupported: "workspace_protocol_unsupported",
  workspace_file_ref_unsupported: "workspace_file_ref_unsupported",
  multi_window_upload_unsupported: "workspace_protocol_unsupported",
  data_plane_unsupported: "workspace_protocol_unsupported",
  runner_unqualified: "runner_unqualified",
  launch_runner_readiness_required: "runner_unqualified",
  structured_ask_runner_unqualified: "runner_unqualified",
  file_limit_exceeded: "file_limit_exceeded",
  invalid_file_reference: "invalid_file_reference",
  transfer_interrupted: "transfer_interrupted",
  pending_recovery: "pending_recovery",
  request_id_conflict: "request_id_conflict",
  launch_key_conflict: "launch_key_conflict",
  linked_task_requires_project_visibility: "linked_task_requires_project_visibility",
  private_scratch_managed_branch: "private_scratch_managed_branch",
};

const RETRYABLE_SCRATCH_REASONS = new Set<ScratchLaunchErrorReason>([
  "capacity_exhausted",
  "host_unavailable",
  "transfer_interrupted",
  "pending_recovery",
]);

export type SanitizedScratchLaunchError = {
  code:
    | "CONFIG"
    | "PRECONDITION"
    | "CONFLICT"
    | "UNAUTHORIZED"
    | "NOT_FOUND"
    | "EXECUTOR_UNAVAILABLE"
    | "INTERNAL";
  message: string;
  reason?: ScratchLaunchErrorReason;
  retryable: boolean;
};

const ALLOWED_SCRATCH_ERROR_CODES = new Set<SanitizedScratchLaunchError["code"]>([
  "CONFIG",
  "PRECONDITION",
  "CONFLICT",
  "UNAUTHORIZED",
  "NOT_FOUND",
  "EXECUTOR_UNAVAILABLE",
  "INTERNAL",
]);

/**
 * Produce a browser-safe Scratch launch SSE error frame without echoing raw
 * `err.message`, filenames, host paths, digests, or stack text.
 */
export function sanitizeScratchLaunchError(input: {
  code?: string;
  details?: Record<string, unknown>;
  isCapacityConflict?: boolean;
}): SanitizedScratchLaunchError {
  const rawCode = input.code ?? "INTERNAL";
  const code: SanitizedScratchLaunchError["code"] =
    ALLOWED_SCRATCH_ERROR_CODES.has(
      rawCode as SanitizedScratchLaunchError["code"],
    )
      ? (rawCode as SanitizedScratchLaunchError["code"])
      : "INTERNAL";
  const rawReason =
    typeof input.details?.reason === "string" ? input.details.reason : undefined;
  let reason: ScratchLaunchErrorReason | undefined =
    readScratchLaunchErrorReason(rawReason) ??
    (rawReason && Object.hasOwn(SCRATCH_REASON_FROM_INTERNAL, rawReason)
      ? SCRATCH_REASON_FROM_INTERNAL[rawReason]
      : undefined);

  if (!reason && input.isCapacityConflict) {
    reason = "capacity_exhausted";
  } else if (!reason && code === "EXECUTOR_UNAVAILABLE") {
    reason = "host_unavailable";
  }

  const message =
    reason && Object.hasOwn(SCRATCH_SAFE_MESSAGES, reason)
      ? SCRATCH_SAFE_MESSAGES[reason]
      : Object.hasOwn(SCRATCH_SAFE_CODE_MESSAGES, code)
        ? SCRATCH_SAFE_CODE_MESSAGES[code]
        : SCRATCH_SAFE_CODE_MESSAGES.INTERNAL;
  const retryable = reason
    ? RETRYABLE_SCRATCH_REASONS.has(reason)
    : code === "EXECUTOR_UNAVAILABLE";

  return {
    code,
    message,
    ...(reason ? { reason } : {}),
    retryable,
  };
}

export function formatScratchLaunchErrorFrame(
  err: SanitizedScratchLaunchError,
): string {
  return sseData({
    type: "error",
    code: err.code,
    message: err.message,
    ...(err.reason ? { reason: err.reason } : {}),
    retryable: err.retryable,
  });
}

export function formatLaunchErrorFrame(
  code: string,
  message: string,
  details?: unknown,
): string {
  return sseData({
    type: "error",
    code,
    message,
    details: readLaunchErrorDetails(details),
  });
}

export type LaunchStreamApiError = {
  code?: string;
  message?: string;
  reason?: ScratchLaunchErrorReason;
  retryable?: boolean;
  details?: LaunchErrorDetails;
};

// Client-side reader for the launch POST's `text/event-stream` response: drives
// `onStage` per progress frame and returns the terminal result/error frame.
// Generic over the result payload (scratch `ScratchRunResponse` / flow
// `{runId,status,queuePosition?}`).
export async function readLaunchStream<T>(
  response: Response,
  onStage: (stage: LaunchStage, event: LaunchProgressEvent) => void,
): Promise<{ result?: T; error?: LaunchStreamApiError }> {
  const reader = response.body?.getReader();

  if (!reader) return {};
  const decoder = new TextDecoder();
  let buffer = "";
  let result: T | undefined;
  let error: LaunchStreamApiError | undefined;

  for (;;) {
    const { done, value } = await reader.read();

    if (value) buffer += decoder.decode(value, { stream: true });

    let boundary = buffer.indexOf("\n\n");

    while (boundary !== -1) {
      const block = buffer.slice(0, boundary).trim();

      buffer = buffer.slice(boundary + 2);
      if (block.startsWith("data:")) {
        let frame:
          | {
              type?: string;
              stage?: LaunchStage;
              adapter?: string;
              runId?: string;
              dialogUrl?: string;
              result?: T;
              code?: string;
              message?: string;
              reason?: unknown;
              retryable?: unknown;
              details?: unknown;
            }
          | undefined;

        try {
          frame = JSON.parse(block.slice(block.indexOf("data:") + 5).trim());
        } catch {
          // Skip a malformed/partial frame and keep reading the stream rather
          // than aborting the whole launch read on one bad line.
          frame = undefined;
        }

        if (frame?.type === "scratch.launch_progress" && frame.stage) {
          onStage(frame.stage, frame as LaunchProgressEvent);
        } else if (frame?.type === "scratch.launch_result") {
          result = frame.result;
        } else if (frame?.type === "error") {
          const details = readLaunchErrorDetails(frame.details);
          const reason = readScratchLaunchErrorReason(frame.reason);

          error = {
            code: frame.code,
            message: frame.message,
            ...(reason ? { reason } : {}),
            ...(typeof frame.retryable === "boolean"
              ? { retryable: frame.retryable }
              : {}),
            ...(details ? { details } : {}),
          };
        }
      }
      boundary = buffer.indexOf("\n\n");
    }
    if (done) break;
  }

  return { result, error };
}
