import type { MaisterErrorCode } from "@/lib/errors-core";

import { adminUserErrorKey } from "@/lib/admin-user-error";
import { projectMemberErrorKey } from "@/lib/project-member-error";
import { schedulerJobErrorKey } from "@/lib/scheduler/job-error";

// Client-safe (no server-only): error-body reader for fetch calls against
// the web API. Translates known codes through the `apiErrors` message
// namespace so the UI branches on `code`, never on message text.
const API_ERROR_CODES = [
  "CONFIG",
  "PRECONDITION",
  "CONFLICT",
  "UNAUTHENTICATED",
  "UNAUTHORIZED",
  "PASSWORD_CHANGE_REQUIRED",
  "EXECUTOR_UNAVAILABLE",
  "CRASH",
  "NOT_FOUND",
] as const satisfies readonly (MaisterErrorCode | "NOT_FOUND")[];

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

type Translate = (
  key: string,
  values?: Record<string, string | number>,
) => string;

export type ApiErrorBody = {
  ok?: boolean;
  code?: string;
  message?: string;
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

  const reason = body?.details?.reason;

  if (
    code === "CONFIG" &&
    (reason === "payload_too_large" || reason === "json_body_too_large")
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

  const reasonKey =
    adminUserErrorKey(code, reason) ??
    projectMemberErrorKey(code, reason) ??
    schedulerJobErrorKey(code, reason);

  if (reasonKey) return t(reasonKey);

  if (code && (API_ERROR_CODES as readonly string[]).includes(code)) {
    return t(code);
  }

  return t("requestFailed");
}

export async function readApiError(
  res: Response,
  t: Translate,
): Promise<string> {
  return apiErrorText(await readApiErrorBody(res), t);
}
