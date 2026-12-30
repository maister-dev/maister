import { describe, expect, it } from "vitest";

import {
  isAssignedQuestionResumable,
  isAssignedQuestionResumeGrantEligible,
  type AssignedQuestionResumableRow,
} from "@/lib/services/hitl/assigned-question-state";

function makeRow(
  overrides: Partial<AssignedQuestionResumableRow> = {},
): AssignedQuestionResumableRow {
  return {
    assignedQuestionVersion: 1,
    respondedAt: new Date("2026-12-30T10:00:00.000Z"),
    supersededAt: null,
    chosenDisposition: "record_only",
    continuationOutcome: "skipped",
    successorRunId: null,
    runId: "run-1",
    response: { answer: "yes" },
    ...overrides,
  };
}

describe("assigned-question-state resume grant vs active continuation (F11)", () => {
  it("keeps record_only and new_attempt non-resumable until explicit Resume queues them", () => {
    const recordOnly = makeRow({
      chosenDisposition: "record_only",
      continuationOutcome: "skipped",
    });
    const newAttempt = makeRow({
      chosenDisposition: "new_attempt",
      continuationOutcome: "pending",
    });

    expect(isAssignedQuestionResumeGrantEligible(recordOnly)).toBe(false);
    expect(isAssignedQuestionResumable(recordOnly)).toBe(false);
    expect(isAssignedQuestionResumeGrantEligible(newAttempt)).toBe(false);
    expect(isAssignedQuestionResumable(newAttempt)).toBe(false);
  });

  it("keeps an explicit Resume distinct from an accepted new-attempt transfer before binding", () => {
    const question = makeRow({
      chosenDisposition: "new_attempt",
      continuationOutcome: "queued",
      continuationReason: "explicit_resume",
    });

    expect(isAssignedQuestionResumable(question)).toBe(true);
    expect(isAssignedQuestionResumable({
      ...question,
      continuationReason: "new_attempt_accepted",
    })).toBe(false);
  });

  it("allows explicit Resume once queued and preserves validity after prompt acceptance flips outcome to continued", () => {
    for (const chosenDisposition of ["record_only", "new_attempt"] as const) {
      const queued = makeRow({
        chosenDisposition,
        continuationOutcome: "queued",
        successorRunId: "run-1",
      });

      expect(isAssignedQuestionResumeGrantEligible(queued)).toBe(true);
      expect(isAssignedQuestionResumable(queued)).toBe(true);

      // After confirmAssignedQuestionPromptAccepted flips outcome -> "continued"
      // with the issued `_agentResume` grant still recorded:
      // - Initiating a brand-new grant is no longer eligible (queued-only)
      // - Verifying the already-issued continuation grant MUST remain valid!
      const continued = makeRow({
        chosenDisposition,
        continuationOutcome: "continued",
        successorRunId: "run-1",
        response: {
          answer: "yes",
          _agentResume: { assignmentId: "asgn-2", turnId: "turn-2" },
        },
      });

      expect(isAssignedQuestionResumeGrantEligible(continued)).toBe(false);
      expect(isAssignedQuestionResumable(continued)).toBe(true);

      // Without `_agentResume` or with a different successorRunId, `continued`
      // MUST NOT authorize resuming run-1.
      expect(
        isAssignedQuestionResumable({
          ...continued,
          response: { answer: "yes" },
        }),
      ).toBe(false);
      expect(
        isAssignedQuestionResumable({
          ...continued,
          successorRunId: "run-successor-2",
        }),
      ).toBe(false);
    }
  });

  it("always rejects refused, terminal, unanswered, or superseded assigned questions", () => {
    expect(
      isAssignedQuestionResumable(
        makeRow({
          chosenDisposition: "resume",
          continuationOutcome: "refused",
        }),
      ),
    ).toBe(false);
    expect(
      isAssignedQuestionResumable(
        makeRow({
          chosenDisposition: "resume",
          continuationOutcome: "terminal",
        }),
      ),
    ).toBe(false);
    expect(
      isAssignedQuestionResumable(
        makeRow({
          chosenDisposition: "resume",
          respondedAt: null,
        }),
      ),
    ).toBe(false);
    expect(
      isAssignedQuestionResumable(
        makeRow({
          chosenDisposition: "resume",
          supersededAt: new Date("2026-12-30T10:01:00.000Z"),
        }),
      ),
    ).toBe(false);
  });
});
