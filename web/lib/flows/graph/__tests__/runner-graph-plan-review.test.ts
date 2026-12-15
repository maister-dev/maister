import type { PlanReviewV1 } from "@/lib/flows/plan-review-contract";

import { describe, expect, it } from "vitest";

import {
  carryPlanReviewAnswers,
  countPlanReviewDecisionReworks,
} from "@/lib/flows/graph/runner-graph";

describe("countPlanReviewDecisionReworks", () => {
  it("counts only prior decision-driven reworks for the current review node", () => {
    const count = countPlanReviewDecisionReworks(
      [
        {
          stepId: "review_backend",
          schema: { planReview: { answersVar: "plan_answers" } },
          response: { plan_answers: { answers: [{ decisionId: "db" }] } },
        },
        {
          stepId: "review_frontend",
          schema: { planReview: { answersVar: "plan_answers" } },
          response: { plan_answers: { answers: [{ decisionId: "ui" }] } },
        },
        {
          stepId: "review_backend",
          schema: { planReview: { answersVar: "plan_answers" } },
          response: { plan_answers: { answers: [] } },
        },
      ],
      "review_backend",
    );

    expect(count).toBe(1);
  });
});

describe("countPlanReviewDecisionReworks with kept answers", () => {
  const planReview = { answersVar: "plan_answers" };

  it("does not count an approval or a round whose answers were all kept", () => {
    const count = countPlanReviewDecisionReworks(
      [
        {
          stepId: "plan_review",
          schema: { planReview },
          response: {
            decision: "rework",
            plan_answers: { answers: [{ decisionId: "db" }] },
          },
        },
        {
          stepId: "plan_review",
          schema: {
            planReview: {
              ...planReview,
              carriedAnswers: [{ decisionId: "db", optionId: "postgres" }],
            },
          },
          response: {
            decision: "rework",
            plan_answers: { answers: [{ decisionId: "db" }] },
          },
        },
        {
          stepId: "plan_review",
          schema: { planReview },
          response: {
            decision: "approve",
            plan_answers: { answers: [{ decisionId: "db" }] },
          },
        },
      ],
      "plan_review",
    );

    expect(count).toBe(1);
  });

  it("counts a round that answered a new decision next to kept ones", () => {
    const count = countPlanReviewDecisionReworks(
      [
        {
          stepId: "plan_review",
          schema: {
            planReview: {
              ...planReview,
              carriedAnswers: [{ decisionId: "db", optionId: "postgres" }],
            },
          },
          response: {
            decision: "rework",
            plan_answers: {
              answers: [{ decisionId: "db" }, { decisionId: "queue" }],
            },
          },
        },
      ],
      "plan_review",
    );

    expect(count).toBe(1);
  });
});

describe("carryPlanReviewAnswers", () => {
  const decision = (
    id: string,
    optionIds: string[],
  ): PlanReviewV1["decisions"][number] => ({
    id,
    question: `${id}?`,
    options: optionIds.map((optionId) => ({
      id: optionId,
      label: optionId,
      consequences: `Pros: ${optionId}.`,
    })),
    recommendation: optionIds[0],
    blocking: true,
  });
  const round = (
    id: string,
    createdAt: string,
    answers: Array<{ decisionId: string; optionId: string }>,
    stepId = "plan_review",
  ) => ({
    id,
    stepId,
    createdAt,
    schema: {
      planReview: { answersVar: "plan_answers", sourceArtifactId: `src-${id}` },
    },
    response: {
      decision: "rework",
      plan_answers: { schemaVersion: 1, answers },
    },
  });

  it("keeps the latest round's answer while the reworked plan still offers it", () => {
    const carried = carryPlanReviewAnswers(
      [
        round("first", "2026-12-13T16:03:00Z", [
          { decisionId: "crate", optionId: "workspace" },
        ]),
        round("second", "2026-12-13T16:17:00Z", [
          { decisionId: "crate", optionId: "root" },
          { decisionId: "ids", optionId: "string" },
          { decisionId: "api", optionId: "graph" },
        ]),
        round(
          "other-node",
          "2026-12-13T16:20:00Z",
          [{ decisionId: "crate", optionId: "nested" }],
          "design_review",
        ),
        {
          id: "open-round",
          stepId: "plan_review",
          createdAt: "2026-12-13T16:24:00Z",
          schema: { planReview: { answersVar: "plan_answers" } },
          response: null,
        },
      ],
      "plan_review",
      [
        decision("crate", ["root", "nested"]),
        decision("ids", ["newtype", "uuid"]),
        decision("cycle", ["path", "list"]),
      ],
    );

    expect(carried).toEqual([
      {
        decisionId: "crate",
        optionId: "root",
        fromHitlRequestId: "second",
        fromSourceArtifactId: "src-second",
      },
    ]);
  });

  it("keeps nothing before the first answered round", () => {
    expect(
      carryPlanReviewAnswers([], "plan_review", [
        decision("crate", ["root", "nested"]),
      ]),
    ).toEqual([]);
  });
});
