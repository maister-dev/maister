import "server-only";

import type { NextResponse } from "next/server";
import type { MaisterErrorCode } from "@/lib/errors";

import { randomUUID } from "node:crypto";

import pino from "pino";

import { privateJson } from "@/lib/api/private-json";
import { httpStatusForAuthz } from "@/lib/authz";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { isMaisterError, MaisterError } from "@/lib/errors";

const log = pino({
  name: "project-agent-conversation-http",
  level: process.env.LOG_LEVEL ?? "info",
});

// Public copy and allowed code/status combinations are closed. Never serialize
// the original message, details, selector, query or nested cause.
const refusals = {
  invalid_body: [400, "CONFIG", "Invalid request"],
  invalid_query: [400, "CONFIG", "Invalid query"],
  duplicate_query_param: [400, "CONFIG", "Duplicate query parameter"],
  unknown_field: [400, "CONFIG", "Unknown request field"],
  invalid_cursor: [400, "CONFIG", "Restart from the first page"],
  missing_idempotency_key: [400, "CONFIG", "Idempotency key required"],
  invalid_idempotency_key: [400, "CONFIG", "Invalid idempotency key"],
  session_required: [401, "UNAUTHENTICATED", "Sign in to continue"],
  account_inactive: [403, "ACCOUNT_INACTIVE", "Account inactive"],
  password_change_required: [
    403,
    "PASSWORD_CHANGE_REQUIRED",
    "Change your password to continue",
  ],
  invalid_origin: [403, "UNAUTHORIZED", "Same-origin request required"],
  forbidden_action: [403, "UNAUTHORIZED", "Action not permitted"],
  conversation_resource_not_found: [404, "PRECONDITION", "Resource not found"],
  preview_expired: [409, "PRECONDITION", "Preview expired"],
  preview_mismatch: [
    409,
    "CONFLICT",
    "Preview no longer matches the request",
  ],
  version_conflict: [409, "CONFLICT", "Refresh before continuing"],
  idempotency_payload_mismatch: [
    409,
    "CONFLICT",
    "Key already used for another request",
  ],
  active_turn_exists: [409, "CONFLICT", "A turn is already active"],
  conversation_archived: [409, "PRECONDITION", "Conversation archived"],
  conversation_not_archived: [409, "PRECONDITION", "Conversation is open"],
  turn_not_active: [409, "PRECONDITION", "Turn is no longer active"],
  turn_not_retryable: [409, "PRECONDITION", "Turn cannot be retried"],
  attachment_changed: [409, "CONFLICT", "Agent attachment changed"],
  base_revision_stale: [409, "CONFLICT", "Review the current revision"],
  binding_changed: [409, "CONFLICT", "Review the current binding"],
  payload_too_large: [413, "CONFIG", "Request body too large"],
  unsupported_scope: [422, "CONFIG", "Unsupported scope"],
  profile_unqualified: [422, "PRECONDITION", "Execution profile not qualified"],
  purpose_isolation_unavailable: [
    422,
    "PRECONDITION",
    "Conversation isolation unavailable",
  ],
  selection_limit_exceeded: [422, "CONFIG", "Narrow the selection"],
  context_budget_exceeded: [422, "CONFIG", "Reduce the selected context"],
  thread_limit_exceeded: [422, "PRECONDITION", "Start a new conversation"],
  source_not_exportable: [422, "PRECONDITION", "Source cannot be exported"],
  unsupported_agent_kind: [422, "CONFIG", "Unsupported agent kind"],
  execution_host_unavailable: [
    503,
    "EXECUTOR_UNAVAILABLE",
    "Execution host unavailable",
  ],
  host_pressured: [503, "EXECUTOR_UNAVAILABLE", "Execution host busy"],
  native_subagent_prohibition_unproven: [
    503,
    "EXECUTOR_UNAVAILABLE",
    "Execution capability unavailable",
  ],
} as const satisfies Record<
  string,
  readonly [number, MaisterErrorCode, string]
>;

export type ConversationRefusal = keyof typeof refusals;

export function conversationRefusal(reason: ConversationRefusal): MaisterError {
  const [, code, message] = refusals[reason];

  return new MaisterError(code, message, { details: { reason } });
}

function publicReason(error: MaisterError): ConversationRefusal | null {
  const reason = error.details?.reason;

  switch (error.code) {
    case "UNAUTHENTICATED":
      return "session_required";
    case "ACCOUNT_INACTIVE":
      return "account_inactive";
    case "PASSWORD_CHANGE_REQUIRED":
      return "password_change_required";
    case "UNAUTHORIZED":
      return reason === "launch_interactive_origin_required" ||
        reason === "invalid_origin"
        ? "invalid_origin"
        : "forbidden_action";
  }
  if (typeof reason !== "string" || !Object.hasOwn(refusals, reason))
    return null;
  const key = reason as ConversationRefusal;

  return error.code === refusals[key][1] ? key : null;
}

export function conversationErrorResponse(error: unknown): NextResponse {
  if (isMaisterError(error)) {
    const reason = publicReason(error);

    if (reason) {
      const [expected, , message] = refusals[reason];
      const { code } = error;
      const status = httpStatusForAuthz(code) ?? expected;

      log.warn({ code, reason, status }, "conversation request refused");

      return privateJson({ code, message, details: { reason } }, status);
    }
  }
  const correlationId = randomUUID();

  log.error(
    { correlationId, ...queryErrorDiagnostics(error) },
    "conversation request failed",
  );

  return privateJson(
    {
      code: "CRASH",
      message: "Internal error",
      details: { reason: "internal_error", correlationId },
    },
    500,
  );
}
