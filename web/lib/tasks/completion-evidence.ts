import type { StoredDeliveryPolicy } from "@/lib/runs/delivery-policy";

import { isAgentTaskResultCompletable } from "@/lib/run-results/agent-task-schema";
import {
  snapshotDeliveryObligation,
  snapshotResolvesTask,
} from "@/lib/runs/delivery-policy";

export type TaskCompletionNewestResult = {
  revision: number;
  validity: string;
  schemaSha256: string;
  value: unknown;
};

export type TaskCompletionRunEvidence = {
  id: string;
  status: string;
  runKind?: string;
  agentWorkspace?: string | null;
  executionRole?: string | null;
  taskLaunchIntentId?: string | null;
  executionWitness?: {
    targetRevision?: number;
    predecessorRunId?: string | null;
    predecessorHandoff?: unknown;
  } | null;
  promotionMode: string | null;
  promotionState: string | null;
  prState: string | null;
  deliveryPolicySnapshot: unknown | null;
  resultContract?: { kind?: string; sha256?: string } | null;
  newestResult?: TaskCompletionNewestResult | null;
};

// The assignment migration left legacy Flow tasks at revision zero. An
// unstamped attempt cannot own any later revision, even after switching back.
export function ownsTaskTargetRevision(
  run: Pick<
    TaskCompletionRunEvidence,
    "executionWitness" | "executionRole" | "runKind"
  >,
  targetRevision: number,
): boolean {
  if (run.executionWitness) {
    return run.executionWitness.targetRevision === targetRevision;
  }

  return (
    targetRevision === 0 && run.executionRole == null && run.runKind === "flow"
  );
}

export function isNonCodeReportRunEvidence(
  latest: Pick<
    TaskCompletionRunEvidence,
    "agentWorkspace" | "deliveryPolicySnapshot" | "resultContract"
  >,
): boolean {
  return (
    latest.resultContract?.kind === "agent_task" &&
    snapshotDeliveryObligation(latest.deliveryPolicySnapshot) ===
      "non_code_report" &&
    latest.agentWorkspace !== "worktree"
  );
}

export type TaskCompletionEvidence =
  | { ok: true; runId: string }
  | {
      ok: false;
      reason:
        | "run_missing"
        | "run_not_done"
        | "delivery_not_done"
        | "pull_request_not_merged"
        | "result_missing"
        | "result_invalid"
        | "result_not_complete"
        | "non_code_acceptance_required";
      message: string;
      details: Record<string, unknown>;
    };

function deliveryStrategy(latest: TaskCompletionRunEvidence): string | null {
  // Review can override the launch strategy. Only older deliveries without a
  // recorded promotion mode need the immutable launch snapshot.
  if (latest.promotionMode !== null) return latest.promotionMode;
  const snapshot = latest.deliveryPolicySnapshot;
  if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
    const strategy = (snapshot as Partial<StoredDeliveryPolicy>).strategy;

    if (typeof strategy === "string") return strategy;
  }

  return null;
}

export function evaluateAgentTaskResultEvidence(
  latest: Pick<
    TaskCompletionRunEvidence,
    "id" | "resultContract" | "newestResult"
  >,
):
  | { ok: true }
  | {
      ok: false;
      reason: "result_missing" | "result_invalid" | "result_not_complete";
      message: string;
      details: Record<string, unknown>;
    } {
  if (latest.resultContract?.kind !== "agent_task") {
    return { ok: true };
  }

  const newest = latest.newestResult ?? null;

  if (!newest) {
    return {
      ok: false,
      reason: "result_missing",
      message: "assigned agent run has no valid task result",
      details: { runId: latest.id },
    };
  }

  if (
    newest.validity !== "valid" ||
    (latest.resultContract.sha256 !== undefined &&
      newest.schemaSha256 !== latest.resultContract.sha256)
  ) {
    return {
      ok: false,
      reason: "result_invalid",
      message: "current assigned agent task result is invalid or stale",
      details: { runId: latest.id, revision: newest.revision },
    };
  }

  if (!isAgentTaskResultCompletable(newest.value)) {
    return {
      ok: false,
      reason: "result_not_complete",
      message: "assigned agent task result outcome is not complete",
      details: { runId: latest.id, revision: newest.revision },
    };
  }

  return { ok: true };
}

export function taskCompletionEvidence(
  latest: TaskCompletionRunEvidence | null | undefined,
): TaskCompletionEvidence {
  if (!latest) {
    return {
      ok: false,
      reason: "run_missing",
      message: "task completion requires a delivered primary run",
      details: {},
    };
  }

  if (latest.status !== "Done") {
    return {
      ok: false,
      reason: "run_not_done",
      message: `latest primary run is not Done (got ${latest.status})`,
      details: { runId: latest.id, runStatus: latest.status },
    };
  }

  const resultCheck = evaluateAgentTaskResultEvidence(latest);

  if (!resultCheck.ok) {
    return resultCheck;
  }

  if (isNonCodeReportRunEvidence(latest)) {
    return {
      ok: false,
      reason: "non_code_acceptance_required",
      message:
        "non-code report tasks require explicit human acceptance of the reviewed result",
      details: {
        runId: latest.id,
        resultRevision: latest.newestResult?.revision ?? null,
      },
    };
  }

  if (latest.promotionState !== "done") {
    return {
      ok: false,
      reason: "delivery_not_done",
      message: "latest primary run has not been delivered",
      details: {
        runId: latest.id,
        promotionState: latest.promotionState ?? null,
      },
    };
  }

  const strategy = deliveryStrategy(latest);

  if (strategy === "pull_request" && latest.prState !== "merged") {
    return {
      ok: false,
      reason: "pull_request_not_merged",
      message: "pull request delivery is not merged",
      details: { runId: latest.id, prState: latest.prState ?? null },
    };
  }

  return { ok: true, runId: latest.id };
}

// ADR-207 / ADR-255: the single decision owner for automatic completion after a
// confirmed PR merge. "skip" = nothing to decide yet (no activity); "refuse" =
// merge confirmed but the task must not complete (one deduped activity).
export type MergeCompletionRefusal =
  | "task_not_in_flight"
  | "superseded_by_newer_attempt"
  | "partial_resolution"
  | "result_not_complete"
  | "result_invalid";

export type MergeCompletionState = {
  taskStatus: string;
  taskTargetRevision?: number;
  hasCompetingReservation?: boolean;
  mergedRun: {
    id: string;
    runKind: string;
    executionRole?: string | null;
    prState: string | null;
  } | null;
  newest: TaskCompletionRunEvidence | null;
};

export type MergeCompletionDecision =
  | { kind: "apply"; runId: string }
  | {
      kind: "skip";
      reason: "not_flow" | "not_merged" | "already_done" | "run_not_done";
    }
  | { kind: "refuse"; reason: MergeCompletionRefusal };

function isPrimaryMergeRun(
  mergedRun: NonNullable<MergeCompletionState["mergedRun"]>,
): boolean {
  if (mergedRun.executionRole === "primary") return true;
  if (mergedRun.executionRole === "auxiliary") return false;

  return mergedRun.runKind === "flow";
}

export function evaluateMergeCompletion(
  state: MergeCompletionState,
): MergeCompletionDecision {
  const { mergedRun, newest } = state;

  if (!mergedRun || !isPrimaryMergeRun(mergedRun)) {
    return { kind: "skip", reason: "not_flow" };
  }
  if (mergedRun.prState !== "merged") {
    return { kind: "skip", reason: "not_merged" };
  }
  if (state.taskStatus === "Done") {
    return { kind: "skip", reason: "already_done" };
  }
  if (state.taskStatus !== "InFlight") {
    return { kind: "refuse", reason: "task_not_in_flight" };
  }
  if (newest?.id !== mergedRun.id) {
    return { kind: "refuse", reason: "superseded_by_newer_attempt" };
  }
  if (state.hasCompetingReservation === true) {
    return { kind: "refuse", reason: "superseded_by_newer_attempt" };
  }
  if (
    state.taskTargetRevision !== undefined &&
    !ownsTaskTargetRevision(newest, state.taskTargetRevision)
  ) {
    return { kind: "refuse", reason: "superseded_by_newer_attempt" };
  }
  if (deliveryStrategy(newest) !== "pull_request") {
    return { kind: "skip", reason: "not_merged" };
  }
  // Merged on the provider before finalize: the finalize's run.done re-evaluates.
  if (newest.status !== "Done" || newest.promotionState !== "done") {
    return { kind: "skip", reason: "run_not_done" };
  }
  const resultCheck = evaluateAgentTaskResultEvidence(newest);

  if (!resultCheck.ok) {
    return {
      kind: "refuse",
      reason:
        resultCheck.reason === "result_not_complete"
          ? "result_not_complete"
          : "result_invalid",
    };
  }
  if (!taskCompletionEvidence(newest).ok) {
    return { kind: "skip", reason: "run_not_done" };
  }
  if (!snapshotResolvesTask(newest.deliveryPolicySnapshot)) {
    return { kind: "refuse", reason: "partial_resolution" };
  }

  return { kind: "apply", runId: newest.id };
}
