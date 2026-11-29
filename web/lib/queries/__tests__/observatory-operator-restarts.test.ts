import { describe, expect, it } from "vitest";

import {
  CRASHED_REWORK_CLAIM_DECISION,
  FAILED_REWORK_CLAIM_DECISION,
  HUMAN_REWORK_ACTION_SOURCE,
  REVIEW_REWORK_CLAIM_DECISION,
} from "@/lib/flows/graph/attempt-decisions";
import {
  rollupCorrectionMetrics,
  type ObservatoryNodeAttemptInput,
} from "@/lib/queries/observatory-core";

// T-B11 (AC-B11) — ADR-161: an operator restart is human intervention, not a
// correction the agent needed, so it must be excluded from BOTH Observatory
// correction counters.
//
// Excluding it from `reworkCount` alone is not enough: `retryCount` is derived
// from `max(attempt) - 1` per (run, node), which an operator restart also
// advances. A single-sided exclusion would still report a fabricated
// correction rate — which is exactly the defect this test fences.

function attempt(
  over: Partial<ObservatoryNodeAttemptInput> = {},
): ObservatoryNodeAttemptInput {
  return {
    id: `att-${Math.random().toString(36).slice(2)}`,
    runId: "run-1",
    nodeId: "implement",
    nodeType: "ai_coding",
    attempt: 1,
    status: "Succeeded",
    ...over,
  } as ObservatoryNodeAttemptInput;
}

function rollup(nodeAttempts: ObservatoryNodeAttemptInput[]) {
  return rollupCorrectionMetrics({
    runs: [{ id: "run-1", active: false }],
    nodeAttempts,
  } as never);
}

describe("T-B11 ADR-161 — operator restarts are excluded from both counters", () => {
  it("reports correctionRate 0 for a run whose only churn was operator restarts", () => {
    const m = rollup([
      attempt({
        attempt: 1,
        status: "Reworked",
        decision: "operator_interrupt",
      }),
      attempt({
        attempt: 2,
        status: "Reworked",
        decision: "operator_interrupt",
      }),
      attempt({ attempt: 3, status: "Succeeded" }),
    ]);

    expect(m.reworkCount).toBe(0);
    // max(attempt) - 1 = 2, minus the 2 operator restarts = 0.
    expect(m.retryCount).toBe(0);
    expect(m.correctionRate).toBe(0);
  });

  it("counts only the genuine reworks in a mixed run", () => {
    const m = rollup([
      attempt({ attempt: 1, status: "Reworked", decision: "rework" }),
      attempt({
        attempt: 2,
        status: "Reworked",
        decision: "operator_interrupt",
      }),
      attempt({ attempt: 3, status: "Succeeded" }),
    ]);

    expect(m.reworkCount).toBe(1);
    // max(attempt) - 1 = 2, minus the 1 operator restart = 1.
    expect(m.retryCount).toBe(1);
    expect(m.correctionRate).toBe(2);
  });

  // Back-compat: a run that never used an operator restart is unchanged.
  it("leaves a run with no operator restarts byte-identical", () => {
    const m = rollup([
      attempt({ attempt: 1, status: "Reworked", decision: "rework" }),
      attempt({ attempt: 2, status: "Succeeded" }),
    ]);

    expect(m.reworkCount).toBe(1);
    expect(m.retryCount).toBe(1);
    expect(m.correctionRate).toBe(2);
  });

  // The single-sided-exclusion trap, pinned explicitly: if only `reworkCount`
  // had been filtered, retryCount would still read 2 here.
  it("does not leave retryCount inflated when reworkCount is filtered", () => {
    const m = rollup([
      attempt({
        attempt: 1,
        status: "Reworked",
        decision: "operator_interrupt",
      }),
      attempt({
        attempt: 2,
        status: "Reworked",
        decision: "operator_interrupt",
      }),
      attempt({ attempt: 3, status: "Running" }),
    ]);

    expect(m.reworkCount).toBe(0);
    expect(m.retryCount).not.toBe(2);
    expect(m.retryCount).toBe(0);
  });
});

// T-CR8 (AC-08) — ADR-175: a crash recover advances `attempt` exactly like an
// operator restart, so it is excluded from BOTH counters for the same reason.
// Moving one alone leaves the metric inflated — the file's own thesis.
describe("T-CR8 ADR-175 — crash recovers are excluded from both counters", () => {
  it("reports correctionRate 0 for a run whose only churn was crash recovers", () => {
    const m = rollup([
      attempt({ attempt: 1, status: "Reworked", decision: "crash_recover" }),
      attempt({ attempt: 2, status: "Reworked", decision: "crash_recover" }),
      attempt({ attempt: 3, status: "Succeeded" }),
    ]);

    expect(m.reworkCount).toBe(0);
    // max(attempt) - 1 = 2, minus the 2 crash recovers = 0.
    expect(m.retryCount).toBe(0);
    expect(m.correctionRate).toBe(0);
  });

  it("counts the genuine rework in a run that also crashed and recovered", () => {
    const m = rollup([
      attempt({ attempt: 1, status: "Reworked", decision: "crash_recover" }),
      attempt({ attempt: 2, status: "Reworked", decision: "rework" }),
      attempt({
        attempt: 3,
        status: "Reworked",
        decision: "operator_interrupt",
      }),
      attempt({ attempt: 4, status: "Succeeded" }),
    ]);

    expect(m.reworkCount).toBe(1);
    // max(attempt) - 1 = 3, minus one crash recover and one operator restart.
    expect(m.retryCount).toBe(1);
    expect(m.correctionRate).toBe(2);
  });
});

describe("T-FC2 ADR-228 — failed/crashed rework claims and human_rework excluded from both Observatory counters", () => {
  it("T-FC2: excludes failed_rework_claim and crashed_rework_claim from both reworkCount and retryCount", () => {
    const m = rollup([
      attempt({
        attempt: 1,
        status: "Reworked",
        decision: FAILED_REWORK_CLAIM_DECISION,
      }),
      attempt({
        attempt: 2,
        status: "Reworked",
        decision: CRASHED_REWORK_CLAIM_DECISION,
      }),
      attempt({ attempt: 3, status: "Succeeded" }),
    ]);

    expect(m.reworkCount).toBe(0);
    expect(m.retryCount).toBe(0);
    expect(m.correctionRate).toBe(0);
  });

  it("T-FC2: excludes isHumanReworkCompletion / human_rework attempts even when decision is overwritten or null", () => {
    const m = rollup([
      attempt({ attempt: 1, status: "Failed", decision: null }),
      attempt({
        attempt: 2,
        status: "Reworked",
        decision: FAILED_REWORK_CLAIM_DECISION,
      }),
      attempt({
        attempt: 3,
        status: "Failed",
        decision: null,
        isHumanReworkCompletion: true,
      }),
      attempt({
        attempt: 4,
        status: "Reworked",
        decision: FAILED_REWORK_CLAIM_DECISION,
      }),
      attempt({
        attempt: 5,
        status: "Succeeded",
        decision: "pass",
        actionCompletion: { source: HUMAN_REWORK_ACTION_SOURCE },
      }),
    ]);

    expect(m.reworkCount).toBe(0);
    expect(m.retryCount).toBe(0);
    expect(m.correctionRate).toBe(0);
  });

  it("T-FC2: double-overlap guard counts an attempt with both failed_rework_claim and human_rework at most once", () => {
    const m = rollup([
      attempt({ attempt: 1, status: "Reworked", decision: "rework" }),
      attempt({
        attempt: 2,
        status: "Reworked",
        decision: FAILED_REWORK_CLAIM_DECISION,
        isHumanReworkCompletion: true,
      }),
      attempt({ attempt: 3, status: "Succeeded" }),
    ]);

    expect(m.reworkCount).toBe(1);
    expect(m.retryCount).toBe(1);
    expect(m.correctionRate).toBe(2);
  });

  it("T-FC2: mixed run subtracts only non-correction human rework attempts and keeps review_rework_claim counted", () => {
    const m = rollup([
      attempt({ attempt: 1, status: "Reworked", decision: "rework" }),
      attempt({
        attempt: 2,
        status: "Reworked",
        decision: FAILED_REWORK_CLAIM_DECISION,
      }),
      attempt({
        attempt: 3,
        status: "Reworked",
        decision: "rework",
        isHumanReworkCompletion: true,
      }),
      attempt({ attempt: 4, status: "Succeeded" }),
    ]);

    expect(m.reworkCount).toBe(1);
    expect(m.retryCount).toBe(1);
    expect(m.correctionRate).toBe(2);

    const reviewOnly = rollup([
      attempt({
        attempt: 1,
        status: "Reworked",
        decision: REVIEW_REWORK_CLAIM_DECISION,
      }),
      attempt({ attempt: 2, status: "Succeeded" }),
    ]);

    expect(reviewOnly.reworkCount).toBe(1);
    expect(reviewOnly.retryCount).toBe(1);
    expect(reviewOnly.correctionRate).toBe(2);
  });
});
