import type { MaisterErrorCode } from "@/lib/errors-core";

import { adminUserErrorKey } from "@/lib/admin-user-error";
import { operationalReasonApiErrorKey } from "@/lib/agents/operational-reason-presenter";
import { projectMemberErrorKey } from "@/lib/project-member-error";
import { schedulerJobErrorKey } from "@/lib/scheduler/job-error";
import {
  isIsolationLaunchReason,
  taskLaunchPublicReason,
} from "@/lib/tasks/launch-reason";

// Client-safe (no server-only): error-body reader for fetch calls against
// the web API. Translates known codes through the `apiErrors` message
// namespace so the UI branches on `code`, never on message text.
// Map wire error codes to `apiErrors` translation keys; `INTERNAL` shares the
// `CRASH` message until/unless a distinct `apiErrors.INTERNAL` key is defined.
const API_ERROR_CODES = {
  CONFIG: "CONFIG",
  PRECONDITION: "PRECONDITION",
  CONFLICT: "CONFLICT",
  UNAUTHENTICATED: "UNAUTHENTICATED",
  UNAUTHORIZED: "UNAUTHORIZED",
  PASSWORD_CHANGE_REQUIRED: "PASSWORD_CHANGE_REQUIRED",
  EXECUTOR_UNAVAILABLE: "EXECUTOR_UNAVAILABLE",
  CRASH: "CRASH",
  INTERNAL: "CRASH",
  NOT_FOUND: "NOT_FOUND",
} as const satisfies Readonly<
  Partial<Record<MaisterErrorCode | "NOT_FOUND" | "INTERNAL", string>>
>;

const SCRATCH_VISIBILITY_ERROR_CODES: Readonly<
  Partial<Record<string, MaisterErrorCode>>
> = {
  run_unavailable: "PRECONDITION",
  scratch_linked_to_task: "CONFLICT",
  scratch_visibility_author_only: "UNAUTHORIZED",
  scratch_already_linked: "CONFLICT",
  linked_task_requires_project_visibility: "PRECONDITION",
  private_scratch_managed_branch: "PRECONDITION",
  project_git_source_unavailable: "PRECONDITION",
  invalid_media: "PRECONDITION",
  workspace_protocol_unsupported: "PRECONDITION",
  payload_too_large: "CONFIG",
};

const ISOLATION_ERROR_CODES: Readonly<
  Partial<Record<string, MaisterErrorCode>>
> = {
  launch_settings_changed: "CONFLICT",
  isolation_settings_invalid: "CONFIG",
  isolation_settings_revision_changed: "CONFLICT",
  isolation_settings_unavailable: "CONFLICT",
};

const SCRATCH_REASON_API_ERROR_KEYS: Readonly<Record<string, string>> = {
  workspace_protocol_unsupported: "workspace_protocol_unsupported",
  multi_window_upload_unsupported: "multi_window_upload_unsupported",
  data_plane_unsupported: "data_plane_unsupported",
  runner_unqualified: "runner_unqualified",
  launch_runner_readiness_required: "runner_unqualified",
  file_limit_exceeded: "file_limit_exceeded",
  payload_too_large: "payload_too_large",
  json_body_too_large: "payload_too_large",
  knowledge_body_too_large: "payload_too_large",
  invalid_media: "invalid_media",
  decoder_busy: "decoder_busy",
  invalid_file_reference: "invalid_file_reference",
  transfer_interrupted: "transfer_interrupted",
  pending_recovery: "pending_recovery",
  addressed_stop_pending: "addressed_stop_pending",
  unsafe_to_retry: "unsafe_to_retry",
  workspace_input_changed: "workspace_input_changed",
  launch_workspace_changed: "launch_workspace_changed",
  request_id_conflict: "request_id_conflict",
  launch_key_conflict: "launch_key_conflict",
  capacity_exhausted: "capacity_exhausted",
  launch_execution_host_capacity: "capacity_exhausted",
  host_pressured: "host_pressured",
  host_unavailable: "host_unavailable",
  launch_execution_host_unavailable: "host_unavailable",
  launch_execution_host_draining: "host_unavailable",
  project_binding_required: "host_unavailable",
  facade_web_unreachable: "host_unavailable",
  evidence_stale_or_missing: "evidence_stale_or_missing",
  outbound_lease_inactive: "outbound_lease_inactive",
  host_ineligible: "host_ineligible",
  invalid_placement: "invalid_placement",
  pre_create_deadline_exceeded: "pre_create_deadline_exceeded",
  launch_interactive_origin_required: "launch_interactive_origin_required",
  context_exhausted: "context_exhausted",
  busy: "busy",
  validation_error: "validation_error",
  answer_media_delivery_unavailable: "answer_media_delivery_unavailable",
  sender_grant_revoked: "sender_grant_revoked",
};

type Translate = (
  key: string,
  values?: Record<string, string | number>,
) => string;

export type ApiErrorBody = {
  ok?: boolean;
  code?: string;
  message?: string;
  reason?: string;
  details?: {
    reason?: string;
    field?: string;
    mutationAccepted?: boolean;
    memberRef?: string;
    linkReason?: string | null;
    trustAccepted?: boolean;
    projectSlug?: string;
    declarationId?: string;
  };
} | null;

export async function readApiErrorBody(res: Response): Promise<ApiErrorBody> {
  return (await res.json().catch(() => null)) as ApiErrorBody;
}

export function apiErrorText(body: ApiErrorBody, t: Translate): string {
  const code = body?.code;

  if (code === "CONFLICT" && body?.details?.reason === "operation_busy")
    return t("configPublicationBusy");

  const rawReason = body?.details?.reason ?? body?.reason;
  const reason =
    typeof rawReason === "string"
      ? taskLaunchPublicReason(code, rawReason)
      : undefined;

  if (
    reason &&
    (isIsolationLaunchReason(reason) ||
      (Object.hasOwn(ISOLATION_ERROR_CODES, reason) &&
        ISOLATION_ERROR_CODES[reason] === code))
  ) {
    return t(reason);
  }

  if (
    code === "CONFIG" &&
    (reason === "payload_too_large" ||
      reason === "json_body_too_large" ||
      reason === "knowledge_body_too_large")
  ) {
    return t("payload_too_large");
  }

  if (
    reason &&
    Object.hasOwn(SCRATCH_VISIBILITY_ERROR_CODES, reason) &&
    SCRATCH_VISIBILITY_ERROR_CODES[reason] === code
  ) {
    return t(reason);
  }

  const operationalKey = operationalReasonApiErrorKey(reason);

  if (operationalKey) return t(operationalKey);

  if (reason && Object.hasOwn(SCRATCH_REASON_API_ERROR_KEYS, reason)) {
    return t(SCRATCH_REASON_API_ERROR_KEYS[reason]!);
  }

  const reasonKey =
    adminUserErrorKey(code, reason) ??
    projectMemberErrorKey(code, reason) ??
    schedulerJobErrorKey(code, reason);

  if (reasonKey) return t(reasonKey);

  if (code && Object.hasOwn(API_ERROR_CODES, code)) {
    return t(API_ERROR_CODES[code as keyof typeof API_ERROR_CODES]);
  }

  return t("requestFailed");
}

export async function readApiError(
  res: Response,
  t: Translate,
): Promise<string> {
  return apiErrorText(await readApiErrorBody(res), t);
}
