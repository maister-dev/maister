import { describe, expect, it } from "vitest";

import {
  inlineCodeSegments,
  markdownSectionTitles,
  parsePlanConsequences,
  planDecisionAnchorId,
  planReviewDecisionFromSchema,
  planReviewParentFromSchema,
  splitPlanDecisionQuestion,
} from "@/lib/flows/plan-review-view";

describe("plan-review views (ADR-137 presentation)", () => {
  it("decodes a decision request and drops a recommendation outside its options", () => {
    const options = [
      { id: "a", label: "A", consequences: "First." },
      { id: "b", label: "B", consequences: "Second." },
    ];

    expect(
      planReviewDecisionFromSchema({
        version: 1,
        decisionId: "store",
        question: "Which store?",
        options,
        recommendation: "b",
      }),
    ).toEqual({
      decisionId: "store",
      question: "Which store?",
      options,
      recommendation: "b",
    });
    expect(
      planReviewDecisionFromSchema({
        version: 1,
        question: "Which store?",
        options,
        recommendation: "c",
      }),
    ).toEqual({ question: "Which store?", options });
    expect(
      planReviewDecisionFromSchema({
        version: 2,
        question: "Which store?",
        options,
      }),
    ).toBeNull();
    expect(
      planReviewDecisionFromSchema({
        version: 1,
        question: "Which store?",
        options: [options[0]],
      }),
    ).toBeNull();
  });

  it("refuses a parent whose assumptions do not all decode", () => {
    const assumption = {
      id: "scope",
      statement: "Keep scope.",
      impact: "Less work.",
      defaultDecision: { id: "keep", label: "Keep" },
    };

    expect(
      planReviewParentFromSchema({
        planReview: {
          assumptions: [assumption],
          decisions: [{ id: "db", question: "Which DB?" }, { id: "legacy" }],
          documentArtifactId: "run:a:plan-document",
        },
      }),
    ).toEqual({
      assumptions: [
        {
          id: "scope",
          statement: "Keep scope.",
          defaultLabel: "Keep",
          impact: "Less work.",
        },
      ],
      decisions: [{ id: "db", question: "Which DB?" }],
      decisionCount: 2,
      documentArtifactId: "run:a:plan-document",
    });
    expect(
      planReviewParentFromSchema({
        planReview: {
          assumptions: [assumption, { id: "broken" }],
          decisions: [],
        },
      }),
    ).toBeNull();
    expect(planReviewParentFromSchema({ review: true })).toBeNull();
  });

  it("labels a decision that kept its answer from the previous round", () => {
    const options = [
      { id: "root", label: "Repository root", consequences: "Pros: flat." },
      { id: "nested", label: "Nested crate", consequences: "Pros: grouped." },
    ];

    expect(
      planReviewParentFromSchema({
        planReview: {
          assumptions: [],
          decisions: [
            { id: "crate", question: "Where?", options },
            { id: "ids", question: "Which ids?", options },
          ],
          carriedAnswers: [
            { decisionId: "crate", optionId: "root" },
            { decisionId: "ids", optionId: "gone" },
          ],
        },
      })?.decisions,
    ).toEqual([
      { id: "crate", question: "Where?", carriedLabel: "Repository root" },
      { id: "ids", question: "Which ids?" },
    ]);
  });

  it("anchors a decision by its id", () => {
    expect(planDecisionAnchorId("crate-location")).toBe(
      "plan-decision-crate-location",
    );
  });

  it("leads with the question and keeps code spans whole", () => {
    expect(
      splitPlanDecisionQuestion(
        "Where should the crate live? The repo has `crates/a?b` today.",
      ),
    ).toEqual({
      headline: "Where should the crate live?",
      details: "The repo has `crates/a?b` today.",
    });
    expect(splitPlanDecisionQuestion("Is `Option<T>?` enough?")).toEqual({
      headline: "Is `Option<T>?` enough?",
      details: null,
    });
    expect(splitPlanDecisionQuestion("Pick the API surface")).toEqual({
      headline: "Pick the API surface",
      details: null,
    });
  });

  it("styles only closed inline code spans", () => {
    expect(inlineCodeSegments("Use `plan()` then `run")).toEqual([
      { code: false, text: "Use " },
      { code: true, text: "plan()" },
      { code: false, text: " then `run" },
    ]);
  });

  it("lists second-level headings outside fenced code", () => {
    expect(
      markdownSectionTitles(
        [
          "# Plan",
          "## Settings",
          "```rust",
          "## not a heading",
          "```",
          "## **Tasks** with `code` ##",
          "### Detail",
        ].join("\n"),
      ),
    ).toEqual(["Settings", "Tasks with code"]);
  });

  it("splits pros and cons into lists and keeps unmarked text as prose", () => {
    expect(
      parsePlanConsequences(
        "Matches the roadmap. Pros: one crate; no `cfg(feature)` gates (yet). Cons: slower builds.",
      ),
    ).toEqual({
      summary: "Matches the roadmap.",
      pros: ["one crate", "no `cfg(feature)` gates (yet)"],
      cons: ["slower builds"],
    });
    expect(
      parsePlanConsequences("Минусы: дольше сборка; Плюсы: проще API."),
    ).toEqual({
      summary: null,
      pros: ["проще API"],
      cons: ["дольше сборка"],
    });
    expect(parsePlanConsequences("Adds a runtime dependency.")).toBeNull();
  });
});
