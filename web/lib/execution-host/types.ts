import {
  COMMAND_KINDS,
  type CommandKind,
} from "../../../runtime/command-kinds";

export { COMMAND_KINDS, type CommandKind };

// Execution-host contract vocabulary (ADR-166). Pure constants + branded ids:
// no node:* imports, no DB, no env — `lib/db/schema.ts` aliases these arrays
// for its CHECK constraints, so the wire, the ledger, and the schema can never
// drift apart by hand-mirroring.

export const EXECUTION_HOST_KINDS = ["local_direct", "outbound"] as const;
export type ExecutionHostKind = (typeof EXECUTION_HOST_KINDS)[number];

export const EXECUTION_HOST_READINESS = [
  "unknown",
  "ready",
  "unavailable",
] as const;
export type ExecutionHostReadiness = (typeof EXECUTION_HOST_READINESS)[number];
export const EXECUTION_HOST_PERMANENTLY_LOST = "execution_host_permanently_lost";

export const ASSIGNMENT_STATES = ["active", "superseded", "released"] as const;
export type AssignmentState = (typeof ASSIGNMENT_STATES)[number];

export const PLACEMENT_REASONS = [
  "launch",
  "resume",
  "recover",
  "wait_resume",
  "rework_return",
  "gate_chat",
  "sync_resolver",
  "scratch_recover",
  "node_interrupt",
  "legacy_backfill",
  // ADR-185: each librarian turn claims the conversation run anew.
  "librarian_turn",
  "node_restart",
] as const;
export type PlacementReason = (typeof PLACEMENT_REASONS)[number];

export const RUNTIME_OBJECT_KINDS = [
  "session_log",
  "raw_transcript",
  "cost_diagnostic",
  "checkpoint",
  "attachment",
  "capability_profile",
  "capability_instructions",
  "agent_memory_snapshot",
  "node_result",
  "evidence",
  "generated_artifact",
  "plan_review",
  "diagnostic",
] as const;
export type RuntimeObjectKind = (typeof RUNTIME_OBJECT_KINDS)[number];

export const RUNTIME_OBJECT_RETENTION_CLASSES = [
  "run",
  "delivery",
  "ephemeral",
] as const;
export type RuntimeObjectRetentionClass =
  (typeof RUNTIME_OBJECT_RETENTION_CLASSES)[number];

export const RUNTIME_OBJECT_HOLD_REASONS = [
  "referenced_artifact",
  "referenced_attachment",
  "required_evidence",
  "live_session",
  "open_command",
  "delivery_unconfirmed",
  "delete_pending",
] as const;
export type RuntimeObjectHoldReason =
  (typeof RUNTIME_OBJECT_HOLD_REASONS)[number];
/** Why the retention sweep kept an object: actionable, never a path or a body. */
export type RuntimeObjectRetentionHold = {
  reason: RuntimeObjectHoldReason;
  at: string;
};

export const RUNTIME_OBJECT_STATES = [
  "pending",
  "available",
  "deleting",
  "missing",
  "deleted",
  "expired",
  "corrupt",
] as const;
export type RuntimeObjectState = (typeof RUNTIME_OBJECT_STATES)[number];

export type RuntimeObjectLocator = {
  kind: "execution-object";
  objectId: string;
};

export const COMMAND_STATES = [
  "queued",
  "delivering",
  "accepted",
  "succeeded",
  "failed",
  "fenced",
] as const;
export type CommandState = (typeof COMMAND_STATES)[number];

export const COMMAND_TRANSPORT_STATES = [
  "not_sent",
  "dispatching",
  "acknowledged",
  "unknown",
  "reconciliation_required",
] as const;
export const COMMAND_APPLICATION_STATES = [
  "pending",
  "applying",
  "applied",
  "superseded",
  "poisoned",
] as const;
/** Which evidence first settled a prompt: its ingested canonical terminal
 * event, or the host's verified event span (ADR-167 D5 amendment). */
export const PROMPT_SETTLEMENT_FEEDS = ["canonical", "host_span"] as const;
export type PromptSettlementFeed = (typeof PROMPT_SETTLEMENT_FEEDS)[number];
/** The outcome of the latest host-span read that ran to an answer without
 * settling the prompt. `busy` is no verdict on the span (the host asked for a
 * retry); `refused` is one. Cleared when a new read claims the command, so NULL
 * also means a read is in flight or none has finished (ADR-177 amendment). */
export const HOST_SPAN_VERDICTS = ["busy", "refused"] as const;
export type HostSpanVerdict = (typeof HOST_SPAN_VERDICTS)[number];
export type CommandApplicationFailure = Readonly<{
  reason: string;
  phase: "prepare" | "apply" | "continuation";
  causeCode?: string;
  stage?: string;
  causeReason?: string;
  causeMessage?: string;
  causeDetails?: Readonly<Record<string, unknown>>;
  classification?: "transient" | "invariant" | "exhausted" | "deferred";
  recoveryError?: Readonly<{ code: string; reason?: string; message: string }>;
}>;
export type CommandApplicationError = CommandApplicationFailure &
  Readonly<{
    deferredSince?: string;
    serviceRetryStartedAt?: string;
    serviceRetryAttempts?: number;
    recoveryRequestedAt?: string;
    previousAttempts?: number;
    recoveryOrigin?: CommandApplicationFailure;
  }>;

export const TERMINAL_COMMAND_STATES = [
  "succeeded",
  "failed",
  "fenced",
] as const satisfies readonly CommandState[];

export const OPEN_COMMAND_STATES = [
  "queued",
  "delivering",
  "accepted",
] as const satisfies readonly CommandState[];

export const WORKSPACE_KINDS = [
  "git_worktree",
  "repo_checkout",
  "directory",
] as const;
export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

export const REASON_TOKENS = [
  "host_mismatch",
  "assignment_mismatch",
  "run_mismatch",
  "assignment_fenced",
  "turn_lost",
  "unknown_workspace",
  "workspace_released",
  "workspace_rejected",
  "legacy_field",
  "missing_envelope",
  // ADR-180: the host parked the session with its deferreds cancelled, so a
  // late answer RESUMES it instead of failing the run. Rides the unchanged 410.
  "session_checkpointed",
  // ADR-177 2026-09-26 amendment: why else no deferred exists — the child died
  // (`session_ended`) or the live session holds no such request
  // (`permission_not_pending`). Same 410; the web never fails a run on either.
  "session_ended",
  "permission_not_pending",
  // ADR-182: the definitive `session.steer` refusals (409 CONFLICT).
  "steer_unsupported",
  "steer_no_active_turn",
  "steer_timeout",
] as const;
export type ReasonToken = (typeof REASON_TOKENS)[number];

export const WORKSPACE_RULES = [
  "relative_path",
  "parent_segment",
  "not_found",
  "outside_roots",
  "symlink_escape",
  "gitdir_mismatch",
  "not_a_repo",
  "repo_path_mismatch",
  "inside_state_dir",
  "outside_workspace",
  "owner_mismatch",
] as const;
export type WorkspaceRule = (typeof WORKSPACE_RULES)[number];

// Web-minted reason (never on the wire): the registrar refused a host whose
// identity changed while the old row still owns non-terminal runs.
export const HOST_IDENTITY_MISMATCH_REASON = "host_identity_mismatch" as const;

declare const brand: unique symbol;
type Brand<T, Name extends string> = T & { readonly [brand]: Name };

// The supervisor's own session id (URL key of every /sessions/:id route) —
// distinct from the adapter's ACP session id, which is the resume handle.
// Branding them apart is what closes the hitl.ts:3545 class of bug.
export type HostSessionId = Brand<string, "HostSessionId">;
export type AcpSessionId = Brand<string, "AcpSessionId">;
export type ExecutionWorkspaceId = Brand<string, "ExecutionWorkspaceId">;
export type AssignmentId = Brand<string, "AssignmentId">;
export type CommandId = Brand<string, "CommandId">;
export type ExecutionHostId = Brand<string, "ExecutionHostId">;

export const EXECUTION_WORKSPACE_ID_PATTERN = /^ws_[0-9a-f]{32}$/;
export const HOST_KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export function asHostSessionId(value: string): HostSessionId {
  return value as HostSessionId;
}

export function asAcpSessionId(value: string): AcpSessionId {
  return value as AcpSessionId;
}

export function asExecutionWorkspaceId(value: string): ExecutionWorkspaceId {
  return value as ExecutionWorkspaceId;
}

export function asAssignmentId(value: string): AssignmentId {
  return value as AssignmentId;
}

export function asCommandId(value: string): CommandId {
  return value as CommandId;
}

export type CommandFence = {
  hostKey: string;
  assignmentId: AssignmentId;
  assignmentEpoch: number;
  runId: string;
};

export type CommandEnvelope<TPayload = Record<string, unknown>> = {
  requestVersion?: 2;
  target?: { hostSessionId: string };
  command: { id: CommandId; kind: CommandKind; issuedAt: string };
  fence: CommandFence;
  payload: TPayload;
};

// Retention for terminal `execution_commands` rows and host receipts (D5/D6).
export const EXECUTION_COMMAND_RETENTION_DAYS = 7;

// A `delivering` row younger than this is treated as in-flight by recovery.
export const DELIVERING_IN_FLIGHT_GRACE_MS = 60_000;
