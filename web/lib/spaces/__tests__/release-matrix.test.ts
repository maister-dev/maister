import { describe, expect, it } from "vitest";

import {
  deriveReleaseQualification,
  planReleaseMatrix,
} from "../release-matrix";

const pins = ["maister", "plugins"].map((projectId) => ({
  projectId,
  commitSha: "a".repeat(40),
}));
const baseline = { pins };
const candidate = {
  pins: pins.map((pin) => ({ ...pin, commitSha: "b".repeat(40) })),
};

describe("release continuity", () => {
  it("separates final behavior from the safety of installing either component first", () => {
    const matrix = planReleaseMatrix(baseline, candidate);
    const allowTargetOnly = matrix.cells.map((cell) => ({
      cellKey: cell.cellKey,
      combinationDigest: cell.combinationDigest,
      outcome:
        cell.cellRole === "intermediate"
          ? ("guarded_refusal" as const)
          : ("passed" as const),
    }));
    expect(deriveReleaseQualification(matrix, allowTargetOnly)).toMatchObject({
      status: "no_safe_order",
      targetPassed: true,
      selectedOrder: null,
      safeIntermediateCount: 0,
    });
    const allowBothOrders = allowTargetOnly.map((entry) => ({
      ...entry,
      outcome: "passed" as const,
    }));
    expect(deriveReleaseQualification(matrix, allowBothOrders)).toMatchObject({
      status: "qualified",
      targetPassed: true,
      selectedOrder: ["maister", "plugins"],
      safeIntermediateCount: 2,
    });
    const rejectTarget = allowBothOrders.map((entry) => ({
      ...entry,
      outcome:
        entry.cellKey === "candidate/candidate"
          ? ("failed" as const)
          : entry.outcome,
    }));
    expect(deriveReleaseQualification(matrix, rejectTarget)).toMatchObject({
      status: "target_failed",
      targetPassed: false,
      selectedOrder: null,
    });
  });

  it("holds unobserved or mismatched pins and uncovered declared transitions", () => {
    const matrix = planReleaseMatrix(baseline, candidate);
    const observations = matrix.cells.map((cell) => ({
      cellKey: cell.cellKey,
      combinationDigest: cell.combinationDigest,
      outcome: "passed" as const,
    }));
    expect(
      deriveReleaseQualification(matrix, observations.slice(1)),
    ).toMatchObject({ status: "held", selectedOrder: null });
    expect(
      deriveReleaseQualification(matrix, [
        { ...observations[0]!, combinationDigest: "8".repeat(64) },
        ...observations.slice(1),
      ]),
    ).toMatchObject({ status: "held", selectedOrder: null });
    const add = (tuple: typeof baseline, value: string) => ({
      pins: [
        ...tuple.pins,
        { projectId: "third", commitSha: value.repeat(40) },
      ],
    });
    expect(
      deriveReleaseQualification(
        planReleaseMatrix(add(baseline, "a"), add(candidate, "b")),
        [],
      ),
    ).toMatchObject({ status: "held", selectedOrder: null });
  });
});
