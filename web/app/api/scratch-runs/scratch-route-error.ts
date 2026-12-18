import "server-only";

import type pino from "pino";
import type { NextResponse } from "next/server";

import { privateJson } from "@/lib/api/private-json";
import { isMaisterError, type MaisterError } from "@/lib/errors";
import { HOST_PRESSURED_REASON } from "@/lib/execution-host/host-pressure";
import { SCRATCH_LAUNCH_ERROR_REASONS } from "@/lib/runs/launch-progress";
import { isRunUnavailableError } from "@/lib/scratch-runs/visibility";
import { SCRATCH_SHARE_CONFIRMATION_REQUIRED } from "@/lib/scratch-runs/visibility-contract";

const LAUNCH_ERROR_FORWARDED_DETAILS: Readonly<
  Record<string, readonly string[]>
> = Object.fromEntries(
  SCRATCH_LAUNCH_ERROR_REASONS.map((reason) => [reason, []]),
);

// Closed allow-list of `details.reason` tokens and extra string fields safe to
// serialize in JSON error responses. Everything else keeps `{ code, message }`.
const FORWARDED_DETAILS: Readonly<Record<string, readonly string[]>> = {
  ...LAUNCH_ERROR_FORWARDED_DETAILS,
  run_unavailable: [],
  scratch_visibility_author_only: [],
  scratch_linked_to_task: [],
  scratch_already_linked: [],
  scratch_personal_memory_protected: [],
  stale_lesson_preview: [],
  lesson_source_ineligible: [],
  forgotten_memory: [],
  idempotency_payload_mismatch: [],
  knowledge_reference_unavailable: [],
  not_found: [],
  [SCRATCH_SHARE_CONFIRMATION_REQUIRED]: [],
  project_git_source_unavailable: [],
  launch_interactive_origin_required: [],
  launch_runner_readiness_required: [],
  launch_execution_host_capacity: [],
  launch_execution_host_unavailable: [],
  launch_execution_host_draining: [],
  project_binding_required: [],
  facade_web_unreachable: [],
  context_exhausted: [],
  busy: [],
  payload_too_large: [],
  json_body_too_large: [],
  knowledge_body_too_large: [],
  scratch_not_recoverable: ["status", "next"],
  scratch_checkpoint_unavailable: [],
  unsafe_to_retry: [],
  scratch_branch_attachment_unavailable: [],
  validation_error: [],
  answer_media_delivery_unavailable: [],
  decoder_busy: [],
  invalid_media: [],
  sender_grant_revoked: [],
  workspace_input_changed: [],
  addressed_stop_pending: [],
  multi_window_upload_unsupported: [],
  workspace_file_ref_unsupported: [],
  data_plane_unsupported: [],
  evidence_stale_or_missing: [],
  outbound_lease_inactive: [],
  [HOST_PRESSURED_REASON]: [],
  host_ineligible: [],
  invalid_placement: [],
  launch_workspace_changed: [],
};

function httpStatusForError(err: MaisterError): number {
  if (
    isRunUnavailableError(err) ||
    (err.code === "PRECONDITION" &&
      (err.details?.reason === "knowledge_reference_unavailable" ||
        err.details?.reason === "not_found"))
  )
    return 404;
  if (
    err.details?.reason === "payload_too_large" ||
    err.details?.reason === "json_body_too_large" ||
    err.details?.reason === "knowledge_body_too_large"
  ) {
    return 413;
  }

  switch (err.code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "CONFIG":
      return 400;
    case "PRECONDITION":
    case "CONFLICT":
    case "CHECKPOINT":
      return 409;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    default:
      return 500;
  }
}

export function scratchRouteErrorResponse(
  err: unknown,
  ctx: { log: pino.Logger; route: string; runId?: string },
): NextResponse {
  if (isMaisterError(err)) {
    const status = httpStatusForError(err);
    const details = err.details as Record<string, unknown> | undefined;
    const rawReason = details?.reason;
    const reason = typeof rawReason === "string" ? rawReason : undefined;
    const forwarded =
      reason && Object.hasOwn(FORWARDED_DETAILS, reason)
        ? FORWARDED_DETAILS[reason]
        : undefined;

    if (status === 404 || status === 403 || status === 409) {
      ctx.log.warn(
        {
          route: ctx.route,
          ...(ctx.runId ? { runId: ctx.runId } : {}),
          code: err.code,
          status,
          ...(reason ? { reason } : {}),
        },
        "scratch route refused",
      );
    } else if (status >= 500) {
      ctx.log.error(
        {
          route: ctx.route,
          ...(ctx.runId ? { runId: ctx.runId } : {}),
          code: err.code,
          status,
          ...(reason ? { reason } : {}),
        },
        "scratch route error",
      );
    }

    return privateJson(
      {
        code: err.code,
        message: err.message,
        ...(forwarded
          ? {
              details: {
                reason,
                ...Object.fromEntries(
                  forwarded
                    .filter(
                      (key) =>
                        details !== undefined &&
                        Object.hasOwn(details, key) &&
                        typeof details[key] === "string",
                    )
                    .map((key) => [key, details?.[key]]),
                ),
              },
            }
          : {}),
      },
      status,
    );
  }

  const errorType = err instanceof Error ? err.name : typeof err;

  ctx.log.error(
    {
      route: ctx.route,
      ...(ctx.runId ? { runId: ctx.runId } : {}),
      errorType,
    },
    "scratch route unhandled error",
  );

  return privateJson({ code: "CRASH", message: "internal error" }, 500);
}
