import { isMaisterErrorCode } from "@/lib/errors-core";
import {
  isHitlRespondReason,
  type HitlAnswerState,
  type HitlRespondReason,
} from "@/lib/hitl-response-contract";

export { isMaisterErrorCode } from "@/lib/errors-core";

export type UiErrorMessageKey = `error.${string}`;

export function resolveUiErrorMessageKey(value: unknown): UiErrorMessageKey {
  return isMaisterErrorCode(value) ? `error.${value}` : "error.generic";
}

export type HitlErrorMessage = {
  key: `error.${string}` | `errorReasons.${string}`;
  values?: { answerState: HitlAnswerState };
  causeCode?: string;
};

const REASON_CODES: Record<HitlRespondReason, string> = {
  permission_resume_in_flight: "CONFLICT",
  assignment_fenced: "CONFLICT",
  prompt_owner_deferred: "PRECONDITION",
  prompt_owner_invariant: "CONFLICT",
  already_delivered: "CONFLICT",
  option_mismatch: "CONFLICT",
  not_awaiting_input: "CONFLICT",
  agent_session_ended: "HITL_TIMEOUT",
  delivery_unavailable: "EXECUTOR_UNAVAILABLE",
  json_body_too_large: "CONFIG",
  permission_delivery_rejected: "HITL_TIMEOUT",
  session_ended: "CONFLICT",
  permission_not_pending: "HITL_TIMEOUT",
  edit_lock_not_held: "CONFLICT",
  event_outbox_backpressure: "EXECUTOR_UNAVAILABLE",
  budget_restart_preview_required: "PRECONDITION",
  structured_ask_option_unavailable: "NEEDS_INPUT",
  human_hitl_session_only: "UNAUTHORIZED",
  review_workspace_dirty: "PRECONDITION",
  session_policy_locked: "CONFLICT",
  workspace_checkpoint_unknown: "PRECONDITION",
  stale_review_preview_fingerprint: "CONFLICT",
  new_attempt_requires_session_launch_authority: "UNAUTHORIZED",
  chosen_disposition_required: "NEEDS_INPUT",
  invalid_chosen_disposition: "CONFIG",
  disposition_escalation_forbidden: "CONFIG",
  unpreserved_workspace_changes: "PRECONDITION",
  transfer_already_committed: "CONFLICT",
  checkpoint_no_longer_paused: "CONFLICT",
  checkpoint_already_consumed: "CONFLICT",
  stale_checkpoint_question: "CONFLICT",
  continuation_authority_required: "UNAUTHORIZED",
  stop_authority_required: "UNAUTHORIZED",
  seed_unavailable: "PRECONDITION",
  seed_preservation_unavailable: "PRECONDITION",
  worktree_seed_unavailable: "PRECONDITION",
  new_attempt_disposition_required: "PRECONDITION",
  launch_request_key_conflict: "CONFLICT",
  transfer_precondition_changed: "CONFLICT",
  resumed_worktree_missing: "PRECONDITION",
  writable_resume_snapshot_limit: "PRECONDITION",
  resumed_capability_evidence_unavailable: "PRECONDITION",
  resumed_worktree_commit_changed: "PRECONDITION",
  resumed_worktree_dirty_bytes_changed: "PRECONDITION",
  writable_adapter_resume_unsupported: "PRECONDITION",
  resumed_session_mismatch: "PRECONDITION",
  resumed_link_revoked: "PRECONDITION",
  resumed_task_owner_changed: "PRECONDITION",
  resumed_task_paused: "PRECONDITION",
  resumed_workspace_generation_changed: "PRECONDITION",
};

export function resolveHitlErrorMessage(input: {
  code?: unknown;
  details?: { reason?: unknown; causeCode?: unknown } | null;
  surface?: "flow" | "scratch";
  answerState?: HitlAnswerState;
}): HitlErrorMessage {
  const { code, details, surface = "flow", answerState = "open" } = input;
  const reason = details?.reason;

  if (isHitlRespondReason(reason) && REASON_CODES[reason] === code) {
    const key =
      surface === "scratch" &&
      (reason === "agent_session_ended" ||
        reason === "session_ended" ||
        reason === "permission_delivery_rejected")
        ? (`errorReasons.${reason}_scratch` as const)
        : (`errorReasons.${reason}` as const);
    const causeCode = details?.causeCode;

    return {
      key,
      ...(reason.startsWith("prompt_owner_") &&
      typeof causeCode === "string" &&
      /^[a-z][a-z0-9_]{0,63}$/.test(causeCode)
        ? { causeCode }
        : {}),
    };
  }

  if (code === "EXECUTOR_UNAVAILABLE") {
    return {
      key: "error.EXECUTOR_UNAVAILABLE_HITL",
      values: { answerState },
    };
  }

  return { key: resolveUiErrorMessageKey(code) };
}

// Codes that refuse an action because server state has moved past what the
// caller's view shows: the row is gone or already closed (PRECONDITION), the
// run left the state the action assumed (CONFLICT — the respond route returns
// it for superseded rows, a terminal or no-longer-awaiting run, and every
// prompt-owner invariant), or the window expired (HITL_TIMEOUT). Retrying the
// same payload against the same screen cannot succeed, so the view must
// re-sync. Deliberately excludes the retryable (EXECUTOR_UNAVAILABLE) and
// validation (NEEDS_INPUT, CONFIG) codes, whose entered payload must survive.
const STALE_VIEW_ERROR_CODES = new Set([
  "CONFLICT",
  "PRECONDITION",
  "HITL_TIMEOUT",
]);

export function isStaleViewErrorCode(value: unknown): boolean {
  return typeof value === "string" && STALE_VIEW_ERROR_CODES.has(value);
}
