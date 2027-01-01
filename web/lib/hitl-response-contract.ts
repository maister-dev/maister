import type { TaskLaunchRequest } from "@/lib/tasks/launch-schema";

export type HumanAnswerAttribution =
  | { version: 1; answeredVia: "session"; ownerUserId: string }
  | {
      version: 1;
      answeredVia: "personal_token";
      ownerUserId: string;
      tokenId: string;
      tokenLabel: string;
    };

export function ownsStructuredAskFileDelivery(request: {
  kind: string;
  flowNodeAttemptId: unknown;
  scratchQuestionSource: unknown;
}): boolean {
  return (
    (request.kind === "form" || request.kind === "human") &&
    request.flowNodeAttemptId == null &&
    request.scratchQuestionSource == null
  );
}

export const STRUCTURED_ASK_RESPONSE_MAX_BYTES = 32 * 1024;

export const HITL_RESPOND_REASONS = [
  "permission_resume_in_flight",
  "assignment_fenced",
  "prompt_owner_deferred",
  "prompt_owner_invariant",
  "already_delivered",
  "option_mismatch",
  "not_awaiting_input",
  // Deprecated: no producer since 2026-09-26 (a dead session answers 409
  // `session_ended`); kept for clients that still branch on it.
  "agent_session_ended",
  "delivery_unavailable",
  "json_body_too_large",
  "permission_delivery_rejected",
  "session_ended",
  "permission_not_pending",
  "edit_lock_not_held",
  // ADR-183: the host refused the answer at its HARD outbox bound — reachable
  // from an answer only there, since the soft gate admits resolve commands.
  "event_outbox_backpressure",
  "budget_restart_preview_required",
  "structured_ask_option_unavailable",
  "human_hitl_session_only",
  "review_workspace_dirty",
  "session_policy_locked",
  "workspace_checkpoint_unknown",
  "stale_review_preview_fingerprint",
  "new_attempt_requires_session_launch_authority",
  "chosen_disposition_required",
  "invalid_chosen_disposition",
  "disposition_escalation_forbidden",
  "unpreserved_workspace_changes",
  "transfer_already_committed",
  "checkpoint_no_longer_paused",
  "checkpoint_already_consumed",
  "stale_checkpoint_question",
  "continuation_authority_required",
  "stop_authority_required",
  "seed_unavailable",
  "seed_preservation_unavailable",
  "worktree_seed_unavailable",
  "new_attempt_disposition_required",
  "launch_request_key_conflict",
  "transfer_precondition_changed",
  "resumed_worktree_missing",
  "writable_resume_snapshot_limit",
  "resumed_capability_evidence_unavailable",
  "resumed_worktree_commit_changed",
  "resumed_worktree_dirty_bytes_changed",
  "writable_adapter_resume_unsupported",
  "resumed_session_mismatch",
  "resumed_link_revoked",
  "resumed_task_owner_changed",
  "resumed_task_paused",
  "resumed_workspace_generation_changed",
] as const;

export type HitlRespondReason = (typeof HITL_RESPOND_REASONS)[number];

export function isHitlRespondReason(
  value: unknown,
): value is HitlRespondReason {
  return (
    typeof value === "string" &&
    (HITL_RESPOND_REASONS as readonly string[]).includes(value)
  );
}

export type HitlPermissionResponse = { optionId: string };
export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type HitlStructuredResponse = {
  response: JsonValue;
  confidence?: number;
};
export type HitlStoredResponse =
  | HitlPermissionResponse
  | HitlStructuredResponse
  | { optionId: "restart"; restartLaunch: TaskLaunchRequest };

export type HitlAnswerState = "open" | "answer_stored" | "closed";

/** A respond refusal that still stored the answer: the host could not take it
 * now (`delivery_unavailable`) or refused it at its hard outbox bound
 * (`event_outbox_backpressure`, ADR-183). Every card holds such an answer
 * read-only with a retry. */
export function isStoredAnswerDeliveryReason(reason: unknown): boolean {
  return (
    reason === "delivery_unavailable" || reason === "event_outbox_backpressure"
  );
}

export function isPendingHitlDeliveryState(value: unknown): boolean {
  return value === "resume-in-progress" || value === "delivery-in-progress";
}

export function canReplayHitlAnswer(kind: string, schema: unknown): boolean {
  if (kind === "permission" || kind === "form" || kind === "agent_question")
    return true;
  if (kind !== "human") return false;
  if (schema === null || typeof schema !== "object") return true;

  const value = schema as Record<string, unknown>;

  return (
    value.review !== true &&
    value.kind !== "consensus" &&
    value.kind !== "consensus_resolution"
  );
}

/** Only the public ordinary-node question projection carries a requesting agent. */
export function flowQuestionAgent(schema: unknown): string | null {
  if (!schema || typeof schema !== "object" || !("requestingAgent" in schema))
    return null;

  return typeof schema.requestingAgent === "string"
    ? schema.requestingAgent
    : null;
}
