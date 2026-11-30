import { describe, expect, it } from "vitest";

import {
  CRASHED_REWORK_CLAIM_DECISION,
  FAILED_REWORK_CLAIM_DECISION,
  HUMAN_REWORK_ACTION_SOURCE,
  isReworkClaimDecision,
  REWORK_CLAIM_DECISIONS,
  REVIEW_REWORK_CLAIM_DECISION,
  reworkClaimDecisionForStatus,
  reworkClaimOriginStatus,
} from "@/lib/flows/graph/attempt-decisions";
import { claimTakeover } from "@/lib/flows/graph/ledger";
import {
  effectiveAttempts,
  nonCorrectionAttemptCount,
} from "@/lib/flows/graph/rework-baseline";

// T-B10 (AC-B10) — ADR-161: operator restarts must not burn the flow author's
// `rework.maxLoops` budget. The budget expresses tolerance for AUTOMATED rework
// loops; a human stepping in to correct a wandering agent is intervention, not
// a failed iteration. The bound is moved, not removed — a separate
// MAISTER_MAX_OPERATOR_RESTARTS cap bounds them per run.

type Attempt = {
  nodeId: string;
  decision: string | null;
  actionCompletion?: { source?: string | null } | null;
};

function ledger(...decisions: Array<string | null>): Attempt[] {
  return decisions.map((decision) => ({ nodeId: "implement", decision }));
}

describe("T-B10 ADR-161 — operator restarts are outside the rework epoch", () => {
  // Back-compat is the load-bearing property: a run that never used an operator
  // restart must compute byte-identically to pre-ADR-161.
  it("is byte-identical to the two-argument form when there are no operator restarts", () => {
    for (const [attempt, baseline] of [
      [1, null],
      [3, 0],
      [5, 2],
      [7, null],
    ] as const) {
      expect(effectiveAttempts(attempt, baseline, 0)).toBe(
        effectiveAttempts(attempt, baseline),
      );
    }
  });

  it("counts only this node's operator_interrupt attempts", () => {
    const attempts: Attempt[] = [
      { nodeId: "implement", decision: "operator_interrupt" },
      { nodeId: "implement", decision: "rework" },
      { nodeId: "checks", decision: "operator_interrupt" },
      { nodeId: "implement", decision: null },
      { nodeId: "implement", decision: "operator_interrupt" },
    ];

    expect(nonCorrectionAttemptCount(attempts, "implement")).toBe(2);
    expect(nonCorrectionAttemptCount(attempts, "checks")).toBe(1);
    expect(nonCorrectionAttemptCount(attempts, "never-ran")).toBe(0);
  });

  // N operator restarts must not advance the epoch: with maxLoops=3, attempt 6
  // reached purely by 3 operator restarts is still effective 3 — not exhausted.
  it("N operator restarts do not advance the rework epoch", () => {
    const maxLoops = 3;
    const attempts = ledger(
      null,
      "operator_interrupt",
      "operator_interrupt",
      "operator_interrupt",
    );
    const restarts = nonCorrectionAttemptCount(attempts, "implement");

    expect(restarts).toBe(3);
    // 6 prior attempts, 3 of them operator restarts → effective 3, still within
    // the bound, so the node may run again. Without the exclusion this would be
    // 6 > 3 and the flow would have been killed by the operator's own help.
    expect(effectiveAttempts(6, 0, restarts)).toBe(3);
    expect(effectiveAttempts(6, 0, restarts) > maxLoops).toBe(false);
    expect(effectiveAttempts(6, 0, 0) > maxLoops).toBe(true);
  });

  // A genuine rework still exhausts exactly where it did before. The loop-top
  // count is taken BEFORE the append, so `effective > maxLoops` permits
  // appending visit maxLoops + 1 (the initial visit plus maxLoops reworks) and
  // refuses the one after it.
  it("a genuine rework still exhausts at maxLoops + 1 total visits", () => {
    const maxLoops = 3;

    // count = 3 → appending the 4th visit is still allowed.
    expect(effectiveAttempts(maxLoops, 0, 0) > maxLoops).toBe(false);
    // count = 4 → appending the 5th visit overruns.
    expect(effectiveAttempts(maxLoops + 1, 0, 0) > maxLoops).toBe(true);
  });

  // Mixed: operator restarts are subtracted, genuine reworks are not.
  it("subtracts only the operator restarts in a mixed run", () => {
    const attempts = ledger(null, "rework", "operator_interrupt", "rework");
    const restarts = nonCorrectionAttemptCount(attempts, "implement");

    expect(restarts).toBe(1);
    // 5 visits, 1 operator restart → effective 4, which overruns maxLoops = 3.
    expect(effectiveAttempts(5, 0, restarts)).toBe(4);
    expect(effectiveAttempts(5, 0, restarts) > 3).toBe(true);
  });

  // The ADR-118 baseline and the ADR-161 exclusion compose.
  it("composes with the ADR-118 rework_baseline reset", () => {
    expect(effectiveAttempts(10, 4, 2)).toBe(4);
  });
});

// T-CR8 (AC-08) — ADR-175: a crash recover advances the attempt counter for the
// same non-reason an operator restart does, so it is carved out by the SAME
// term. The two are one set, not two filters — a filter that names one member
// is how the next provenance decision gets missed.
describe("T-CR8 ADR-175 — crash recovers are outside the rework epoch too", () => {
  it("counts crash_recover alongside operator_interrupt, per node", () => {
    const attempts: Attempt[] = [
      { nodeId: "implement", decision: "crash_recover" },
      { nodeId: "implement", decision: "operator_interrupt" },
      { nodeId: "implement", decision: "rework" },
      { nodeId: "implement", decision: "review_rework_claim" },
      { nodeId: "checks", decision: "crash_recover" },
      { nodeId: "implement", decision: null },
    ];

    expect(nonCorrectionAttemptCount(attempts, "implement")).toBe(2);
    expect(nonCorrectionAttemptCount(attempts, "checks")).toBe(1);
    // A review rework claim IS a correction — it must keep counting.
    expect(nonCorrectionAttemptCount(attempts, "never-ran")).toBe(0);
  });

  it("N crash recovers do not advance the rework epoch, and a real rework still exhausts it", () => {
    const maxLoops = 2;
    const crashes = ledger(null, "crash_recover", "crash_recover");

    // Attempt 3 reached purely by two crash recovers is still effective 1.
    expect(
      effectiveAttempts(
        3,
        null,
        nonCorrectionAttemptCount(crashes, "implement"),
      ),
    ).toBe(1);

    // The bound is not removed, only moved off crashes: genuine reworks still
    // exhaust at maxLoops + 1.
    const reworks = ledger(null, "rework", "rework");

    expect(
      effectiveAttempts(
        3,
        null,
        nonCorrectionAttemptCount(reworks, "implement"),
      ),
    ).toBe(3);
    expect(3 > maxLoops).toBe(true);
  });
});

describe("T-FC2 ADR-228 — failed/crashed rework claim & human_rework provenance", () => {
  it("T-FC2: round-trips rework claim decision helpers and rejects unknown/null values", () => {
    expect(REWORK_CLAIM_DECISIONS).toEqual([
      REVIEW_REWORK_CLAIM_DECISION,
      FAILED_REWORK_CLAIM_DECISION,
      CRASHED_REWORK_CLAIM_DECISION,
    ]);
    expect(isReworkClaimDecision(REVIEW_REWORK_CLAIM_DECISION)).toBe(true);
    expect(isReworkClaimDecision(FAILED_REWORK_CLAIM_DECISION)).toBe(true);
    expect(isReworkClaimDecision(CRASHED_REWORK_CLAIM_DECISION)).toBe(true);
    expect(isReworkClaimDecision("operator_interrupt")).toBe(false);
    expect(isReworkClaimDecision("rework")).toBe(false);
    expect(isReworkClaimDecision(null)).toBe(false);
    expect(isReworkClaimDecision(undefined)).toBe(false);
    expect(isReworkClaimDecision("")).toBe(false);

    expect(reworkClaimOriginStatus(REVIEW_REWORK_CLAIM_DECISION)).toBe(
      "Review",
    );
    expect(reworkClaimOriginStatus(FAILED_REWORK_CLAIM_DECISION)).toBe(
      "Failed",
    );
    expect(reworkClaimOriginStatus(CRASHED_REWORK_CLAIM_DECISION)).toBe(
      "Crashed",
    );
    expect(reworkClaimOriginStatus("operator_interrupt")).toBeNull();
    expect(reworkClaimOriginStatus("unknown")).toBeNull();
    expect(reworkClaimOriginStatus(null)).toBeNull();
    expect(reworkClaimOriginStatus(undefined)).toBeNull();

    expect(reworkClaimDecisionForStatus("Review")).toBe(
      REVIEW_REWORK_CLAIM_DECISION,
    );
    expect(reworkClaimDecisionForStatus("Failed")).toBe(
      FAILED_REWORK_CLAIM_DECISION,
    );
    expect(reworkClaimDecisionForStatus("Crashed")).toBe(
      CRASHED_REWORK_CLAIM_DECISION,
    );
    expect(reworkClaimDecisionForStatus("Running")).toBeNull();
    expect(reworkClaimDecisionForStatus("HumanWorking")).toBeNull();
    expect(reworkClaimDecisionForStatus("Done")).toBeNull();
    expect(reworkClaimDecisionForStatus(null)).toBeNull();
    expect(reworkClaimDecisionForStatus(undefined)).toBeNull();
  });

  it("T-FC2: excludes failed/crashed rework claims and human_rework attempts without double-counting, while preserving review_rework_claim", () => {
    const attempts: Attempt[] = [
      { nodeId: "implement", decision: FAILED_REWORK_CLAIM_DECISION },
      { nodeId: "implement", decision: CRASHED_REWORK_CLAIM_DECISION },
      {
        nodeId: "implement",
        decision: "pass",
        actionCompletion: { source: HUMAN_REWORK_ACTION_SOURCE },
      },
      {
        nodeId: "implement",
        decision: "rework",
        actionCompletion: { source: HUMAN_REWORK_ACTION_SOURCE },
      },
      {
        nodeId: "implement",
        decision: null,
        actionCompletion: { source: HUMAN_REWORK_ACTION_SOURCE },
      },
      {
        nodeId: "implement",
        decision: FAILED_REWORK_CLAIM_DECISION,
        actionCompletion: { source: HUMAN_REWORK_ACTION_SOURCE },
      },
      { nodeId: "implement", decision: REVIEW_REWORK_CLAIM_DECISION },
      { nodeId: "implement", decision: "rework" },
      {
        nodeId: "checks",
        decision: "rework",
        actionCompletion: { source: HUMAN_REWORK_ACTION_SOURCE },
      },
    ];

    expect(nonCorrectionAttemptCount(attempts, "implement")).toBe(6);
    expect(nonCorrectionAttemptCount(attempts, "checks")).toBe(1);
    expect(effectiveAttempts(8, 0, 6)).toBe(2);
  });

  it("T-FC2: claimTakeover inherits prior reworkBaseline instead of resetting to null", async () => {
    const makeFakeDb = (
      latestRow: {
        id: string;
        attempt: number;
        checkpointRef: string | null;
        acpSessionId: string | null;
        errorReason: string | null;
        reworkBaseline: number | null;
      } | null,
    ) => {
      let insertedRow: Record<string, unknown> | null = null;
      const db = {
        select: () => ({
          from: () => ({
            where: () => ({
              orderBy: () => ({
                limit: async () => (latestRow ? [latestRow] : []),
              }),
            }),
          }),
        }),
        insert: () => ({
          values: async (row: Record<string, unknown>) => {
            insertedRow = row;
          },
        }),
      };

      return { db, getInserted: () => insertedRow };
    };

    const withBaseline = makeFakeDb({
      id: "att-3",
      attempt: 3,
      checkpointRef: null,
      acpSessionId: null,
      errorReason: null,
      reworkBaseline: 2,
    });
    const res1 = await claimTakeover({
      runId: "run-1",
      nodeId: "implement",
      userId: "user-1",
      nodeType: "ai_coding",
      decision: FAILED_REWORK_CLAIM_DECISION,
      claimHeadSha: "a".repeat(40),
      db: withBaseline.db,
    });

    expect(res1.attempt).toBe(4);
    expect(withBaseline.getInserted()?.attempt).toBe(4);
    expect(withBaseline.getInserted()?.reworkBaseline).toBe(2);

    const withoutPrior = makeFakeDb(null);
    const res2 = await claimTakeover({
      runId: "run-1",
      nodeId: "implement",
      userId: "user-1",
      nodeType: "ai_coding",
      decision: CRASHED_REWORK_CLAIM_DECISION,
      db: withoutPrior.db,
    });

    expect(res2.attempt).toBe(1);
    expect(withoutPrior.getInserted()?.attempt).toBe(1);
    expect(withoutPrior.getInserted()?.reworkBaseline).toBeNull();
  });
});
