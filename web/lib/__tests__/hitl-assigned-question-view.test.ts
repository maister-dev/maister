import { describe, expect, it } from "vitest";

import en from "@/messages/en.json";
import ru from "@/messages/ru.json";

import {
  ASSIGNED_QUESTION_BLOCKER_REASONS,
  projectAssignedQuestionContinuationView,
} from "@/lib/hitl-assigned-question-view";
import { resolveHitlErrorMessage } from "@/lib/ui-error-message";

describe("hitl-assigned-question-view (T21)", () => {
  it("projects feasible dispositions for open assigned questions and hides resume for non-resumable adapters", () => {
    const claudeHumanChoice = projectAssignedQuestionContinuationView({
      assignedQuestionVersion: 1,
      requestedDisposition: "human_choice",
      chosenDisposition: null,
      continuationOutcome: null,
      continuationReason: null,
      successorRunId: null,
      respondedAt: null,
      runStatus: "NeedsInputIdle",
      adapter: "claude",
    });

    expect(claudeHumanChoice).toMatchObject({
      version: 1,
      requestedDisposition: "human_choice",
      feasibleDispositions: ["resume", "new_attempt", "record_only"],
      recoverableCheckpoint: false,
      blockerReason: null,
    });

    const geminiHumanChoice = projectAssignedQuestionContinuationView({
      assignedQuestionVersion: 1,
      requestedDisposition: "human_choice",
      chosenDisposition: null,
      continuationOutcome: null,
      continuationReason: null,
      successorRunId: null,
      respondedAt: null,
      runStatus: "NeedsInputIdle",
      adapter: "gemini",
    });

    expect(geminiHumanChoice?.feasibleDispositions).toEqual([
      "new_attempt",
      "record_only",
    ]);
    expect(geminiHumanChoice?.blockerReason).toBe(
      "writable_adapter_resume_unsupported",
    );
  });

  it("offers a new attempt only for an unclaimed new-attempt answer", () => {
    const answer = {
      assignedQuestionVersion: 1,
      requestedDisposition: "human_choice",
      chosenDisposition: "new_attempt",
      continuationOutcome: "pending",
      continuationReason: null,
      successorRunId: null,
      respondedAt: new Date("2026-12-29T18:00:00Z"),
      runStatus: "NeedsInputIdle",
      adapter: "claude",
    };

    expect(projectAssignedQuestionContinuationView(answer)?.canStartNewAttempt).toBe(true);
    for (const change of [{ continuationOutcome: "queued" }, { successorRunId: "successor" }]) {
      expect(projectAssignedQuestionContinuationView({ ...answer, ...change })?.canStartNewAttempt).toBe(false);
    }

    const missingWorktree = projectAssignedQuestionContinuationView({
      assignedQuestionVersion: 1,
      requestedDisposition: "resume",
      chosenDisposition: "resume",
      continuationOutcome: "refused",
      continuationReason: "resumed_worktree_missing",
      successorRunId: null,
      respondedAt: new Date("2026-12-29T18:00:00Z"),
      runStatus: "NeedsInputIdle",
      adapter: "claude",
    });

    expect(missingWorktree).toMatchObject({
      recoverableCheckpoint: true,
      blockerReason: "resumed_worktree_missing",
      canResume: true,
      canStartNewAttempt: false,
      canEnd: true,
    });

    const recordOnlyParked = projectAssignedQuestionContinuationView({
      assignedQuestionVersion: 1,
      requestedDisposition: "record_only",
      chosenDisposition: "record_only",
      continuationOutcome: "skipped",
      continuationReason: null,
      successorRunId: null,
      respondedAt: new Date("2026-12-29T18:00:00Z"),
      runStatus: "NeedsInputIdle",
      adapter: "claude",
    });

    expect(recordOnlyParked).toMatchObject({
      recoverableCheckpoint: true,
      blockerReason: "record_only_parked",
      canResume: true,
      canStartNewAttempt: false,
      canEnd: true,
    });

    const unsupportedAdapterRefused = projectAssignedQuestionContinuationView({
      assignedQuestionVersion: 1,
      requestedDisposition: "resume",
      chosenDisposition: "resume",
      continuationOutcome: "refused",
      continuationReason: "writable_adapter_resume_unsupported",
      successorRunId: null,
      respondedAt: new Date("2026-12-29T18:00:00Z"),
      runStatus: "NeedsInputIdle",
      adapter: "gemini",
    });

    expect(unsupportedAdapterRefused).toMatchObject({
      recoverableCheckpoint: true,
      blockerReason: "writable_adapter_resume_unsupported",
      canResume: false,
      canStartNewAttempt: false,
      canEnd: true,
    });
  });

  it("maps every assigned-question blocker and preserves offline, legacy 410, and permission expiry semantics", () => {
    for (const reason of ASSIGNED_QUESTION_BLOCKER_REASONS) {
      for (const catalog of [en, ru]) {
        expect(catalog.run.assignedQuestion.blockers[reason].trim()).not.toBe("");
      }
    }

    expect(
      resolveHitlErrorMessage({
        code: "PRECONDITION",
        details: { reason: "unpreserved_workspace_changes" },
      }),
    ).toEqual({ key: "errorReasons.unpreserved_workspace_changes" });

    expect(
      resolveHitlErrorMessage({
        code: "UNAUTHORIZED",
        details: { reason: "new_attempt_requires_session_launch_authority" },
      }),
    ).toEqual({
      key: "errorReasons.new_attempt_requires_session_launch_authority",
    });

    // Preserved existing semantics:
    // 1. Interactive offline refusal (EXECUTOR_UNAVAILABLE) preserves answerState interpolation.
    expect(
      resolveHitlErrorMessage({
        code: "EXECUTOR_UNAVAILABLE",
        answerState: "answer_stored",
      }),
    ).toEqual({
      key: "error.EXECUTOR_UNAVAILABLE_HITL",
      values: { answerState: "answer_stored" },
    });
    // 2. Legacy reasonless 410 HITL_TIMEOUT falls back to error.HITL_TIMEOUT.
    expect(
      resolveHitlErrorMessage({
        code: "HITL_TIMEOUT",
        details: undefined,
      }),
    ).toEqual({ key: "error.HITL_TIMEOUT" });
    // 3. Permission-specific expiry stays mapped cleanly.
    expect(
      resolveHitlErrorMessage({
        code: "HITL_TIMEOUT",
        details: { reason: "permission_not_pending" },
      }),
    ).toEqual({ key: "errorReasons.permission_not_pending" });
  });
});
