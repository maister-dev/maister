import { supportsAssignedSessionResume } from "@/lib/acp-runners/adapter-support";

export type AssignedQuestionRequestedDisposition =
  | "resume"
  | "new_attempt"
  | "record_only"
  | "human_choice";

export type AssignedQuestionChosenDisposition =
  | "resume"
  | "new_attempt"
  | "record_only";

export type AssignedQuestionContinuationOutcome =
  | "pending"
  | "queued"
  | "continued"
  | "refused"
  | "skipped"
  | "terminal";

export const ASSIGNED_QUESTION_BLOCKER_REASONS = [
  "writable_resume_snapshot_limit",
  "resumed_capability_evidence_unavailable",
  "resumed_worktree_missing",
  "resumed_worktree_commit_changed",
  "resumed_worktree_dirty_bytes_changed",
  "writable_adapter_resume_unsupported",
  "resumed_session_mismatch",
  "resumed_link_revoked",
  "resumed_task_owner_changed",
  "resumed_task_paused",
  "resumed_workspace_generation_changed",
  "unpreserved_workspace_changes",
  "capacity_wait",
  "record_only_parked",
  "new_attempt_pending_confirmation",
] as const;

export type AssignedQuestionBlockerReason =
  (typeof ASSIGNED_QUESTION_BLOCKER_REASONS)[number];

const BLOCKER_REASON_SET = new Set<string>(ASSIGNED_QUESTION_BLOCKER_REASONS);

export function isAssignedQuestionBlockerReason(
  value: unknown,
): value is AssignedQuestionBlockerReason {
  return typeof value === "string" && BLOCKER_REASON_SET.has(value);
}

export type AssignedQuestionContinuationView = Readonly<{
  version: 1;
  requestedDisposition: AssignedQuestionRequestedDisposition;
  chosenDisposition: AssignedQuestionChosenDisposition | null;
  continuationOutcome: AssignedQuestionContinuationOutcome | null;
  continuationReason: string | null;
  successorRunId: string | null;
  feasibleDispositions: readonly AssignedQuestionChosenDisposition[];
  canResume: boolean;
  canEnd: boolean;
  canStartNewAttempt: boolean;
  blockerReason: AssignedQuestionBlockerReason | null;
  recoverableCheckpoint: boolean;
}>;

export type AssignedQuestionDisposition = Pick<
  AssignedQuestionContinuationView,
  "requestedDisposition" | "feasibleDispositions" | "blockerReason"
>;

export type AssignedQuestionProjectionInput = Readonly<{
  schema?: unknown;
  assignedQuestionVersion: number | null | undefined;
  requestedDisposition: string | null | undefined;
  chosenDisposition: string | null | undefined;
  continuationOutcome: string | null | undefined;
  continuationReason: string | null | undefined;
  successorRunId: string | null | undefined;
  respondedAt: Date | string | null | undefined;
  runStatus: string;
  adapter: string | null | undefined;
}>;

export function hasAssignedSnapshotLimit(schema: unknown): boolean {
  if (!schema || typeof schema !== "object" || !("parkedWorkspaceSnapshot" in schema)) return false;
  const snapshot = schema.parkedWorkspaceSnapshot;

  return Boolean(snapshot && typeof snapshot === "object" && "limitAxis" in snapshot);
}

function normalizeRequestedDisposition(
  raw: string | null | undefined,
): AssignedQuestionRequestedDisposition {
  if (
    raw === "resume" ||
    raw === "new_attempt" ||
    raw === "record_only" ||
    raw === "human_choice"
  ) {
    return raw;
  }

  return "resume";
}

function normalizeChosenDisposition(
  raw: string | null | undefined,
): AssignedQuestionChosenDisposition | null {
  if (raw === "resume" || raw === "new_attempt" || raw === "record_only") {
    return raw;
  }

  return null;
}

function normalizeOutcome(
  raw: string | null | undefined,
): AssignedQuestionContinuationOutcome | null {
  if (
    raw === "pending" ||
    raw === "queued" ||
    raw === "continued" ||
    raw === "refused" ||
    raw === "skipped" ||
    raw === "terminal"
  ) {
    return raw;
  }

  return null;
}

/**
 * Derive the client-safe continuation view for a versioned assigned primary
 * agent question. Never exposes raw filesystem paths, host handles, or tokens.
 */
export function projectAssignedQuestionContinuationView(
  input: AssignedQuestionProjectionInput,
): AssignedQuestionContinuationView | null {
  if (input.assignedQuestionVersion !== 1) return null;

  const requestedDisposition = normalizeRequestedDisposition(
    input.requestedDisposition,
  );
  const chosenDisposition = normalizeChosenDisposition(input.chosenDisposition);
  const continuationOutcome = normalizeOutcome(input.continuationOutcome);
  const continuationReason = input.continuationReason ?? null;
  const successorRunId = input.successorRunId ?? null;
  const limited = hasAssignedSnapshotLimit(input.schema);
  const resumableAdapter = !limited && supportsAssignedSessionResume(input.adapter);

  const feasibleDispositions: AssignedQuestionChosenDisposition[] = (() => {
    if (requestedDisposition === "record_only") return ["record_only"];
    if (requestedDisposition === "new_attempt") {
      return ["new_attempt", "record_only"];
    }
    if (requestedDisposition === "resume") {
      return resumableAdapter ? ["resume", "record_only"] : ["record_only"];
    }

    // human_choice: allow all feasible dispositions (hiding resume if adapter lacks session_resume).
    return resumableAdapter
      ? ["resume", "new_attempt", "record_only"]
      : ["new_attempt", "record_only"];
  })();

  const answered = input.respondedAt !== null && input.respondedAt !== undefined;
  const recoverableCheckpoint =
    answered &&
    input.runStatus === "NeedsInputIdle" &&
    continuationOutcome !== "continued" &&
    continuationOutcome !== "terminal";

  let blockerReason: AssignedQuestionBlockerReason | null = null;

  if (limited && (!answered || recoverableCheckpoint)) {
    blockerReason = "writable_resume_snapshot_limit";
  } else if (!answered) {
    if (
      !resumableAdapter &&
      (requestedDisposition === "resume" ||
        requestedDisposition === "human_choice")
    ) {
      blockerReason = "writable_adapter_resume_unsupported";
    }
  } else if (recoverableCheckpoint) {
    if (
      continuationOutcome === "refused" &&
      isAssignedQuestionBlockerReason(continuationReason)
    ) {
      blockerReason = continuationReason;
    } else if (continuationOutcome === "queued") {
      blockerReason = "capacity_wait";
    } else if (chosenDisposition === "new_attempt") {
      blockerReason = "new_attempt_pending_confirmation";
    } else if (chosenDisposition === "record_only") {
      blockerReason = "record_only_parked";
    } else if (isAssignedQuestionBlockerReason(continuationReason)) {
      blockerReason = continuationReason;
    }
  }

  const canResume =
    recoverableCheckpoint &&
    resumableAdapter &&
    blockerReason !== "writable_adapter_resume_unsupported" &&
    blockerReason !== "resumed_task_owner_changed" &&
    continuationOutcome !== "queued";

  const canStartNewAttempt =
    recoverableCheckpoint &&
    chosenDisposition === "new_attempt" &&
    successorRunId === null &&
    continuationOutcome !== "queued" &&
    blockerReason !== "resumed_task_owner_changed";

  const canEnd = recoverableCheckpoint;

  return {
    version: 1,
    requestedDisposition,
    chosenDisposition,
    continuationOutcome,
    continuationReason,
    successorRunId,
    feasibleDispositions,
    canResume,
    canEnd,
    canStartNewAttempt,
    blockerReason,
    recoverableCheckpoint,
  };
}
