import type { HitlItem } from "@/lib/queries/hitl";

import { describe, expect, it } from "vitest";

import { groupHitlInbox } from "@/lib/inbox/hitl-task-groups";

function item(overrides: Partial<HitlItem>): HitlItem {
  return {
    hitlRequestId: "h",
    runId: "run-a",
    runKind: "flow",
    kind: "human",
    answerState: "open",
    storedResponse: null,
    assignmentId: null,
    assignmentStatus: null,
    assignmentActionKind: null,
    assignmentRoleRefs: [],
    assignmentStaleEvidenceSummary: null,
    assigneeLabel: null,
    assigneeUserId: null,
    agent: "claude",
    branch: "maister/a",
    flowRef: "aif-dev-light",
    stage: { label: "plan_review", type: "human" },
    taskRef: "ROV-5",
    taskTitle: "Move the build graph",
    prompt: "Prompt",
    options: [],
    time: "1h",
    createdAt: "2026-12-12T16:59:03.000Z",
    schema: null,
    criticality: null,
    ...overrides,
  };
}

function decision(id: string, runId = "run-a"): HitlItem {
  return item({
    hitlRequestId: `d-${id}`,
    runId,
    kind: "decision_request",
    prompt: `Plan decision required: ${id}?`,
    schema: {
      version: 1,
      decisionId: id,
      question: `${id}?`,
      options: [
        { id: "a", label: "A", consequences: "Pros: a." },
        { id: "b", label: "B", consequences: "Pros: b." },
      ],
      recommendation: "a",
    },
  });
}

function parent(
  decisionIds: string[],
  { reworks = 0, runId = "run-a" }: { reworks?: number; runId?: string } = {},
): HitlItem {
  return item({
    hitlRequestId: `p-${runId}`,
    runId,
    prompt: 'Review "plan_review"',
    schema: {
      review: true,
      planReview: {
        assumptions: [],
        decisions: decisionIds.map((id) => ({ id, question: `${id}?` })),
        decisionReworkCount: reworks,
        documentArtifactId: "doc-1",
      },
    },
  });
}

describe("groupHitlInbox", () => {
  it("keeps a lone request as its own card", () => {
    const lone = item({ hitlRequestId: "q1", kind: "form" });

    expect(groupHitlInbox([lone])).toEqual([{ kind: "request", item: lone }]);
  });

  it("puts a Plan review's decisions first, in the parent's order, then the parent", () => {
    const [entry] = groupHitlInbox([
      decision("crate-location"),
      parent(["api-surface", "crate-location", "ids"]),
      decision("ids"),
      decision("api-surface"),
    ]);

    expect(entry.kind).toBe("task");
    if (entry.kind !== "task") return;
    expect(entry.items.map((row) => row.hitlRequestId)).toEqual([
      "d-api-surface",
      "d-crate-location",
      "d-ids",
      "p-run-a",
    ]);
    expect(entry.planReview).toMatchObject({
      step: "decisions",
      decisionCount: 3,
      answeredCount: 0,
      reworked: false,
    });
  });

  it("counts decisions that already left the inbox as answered", () => {
    const [entry] = groupHitlInbox([
      parent(["one", "two", "three"]),
      decision("three"),
    ]);

    expect(entry.kind === "task" && entry.planReview).toMatchObject({
      step: "decisions",
      decisionCount: 3,
      answeredCount: 2,
    });
  });

  it("asks for approval when the round has no decisions, even as a lone parent", () => {
    const [entry] = groupHitlInbox([parent([], { reworks: 1 })]);

    expect(entry.kind).toBe("task");
    expect(entry.kind === "task" && entry.planReview).toMatchObject({
      step: "approve",
      decisionCount: 0,
      reworked: true,
    });
  });

  it("opens at approval when the round kept every earlier answer", () => {
    const [entry] = groupHitlInbox([parent(["one", "two"], { reworks: 1 })]);

    expect(entry.kind === "task" && entry.planReview).toMatchObject({
      step: "approve",
      decisionCount: 2,
      answeredCount: 2,
      reworked: true,
    });
  });

  it("groups other requests of one run and keeps runs in first-seen order", () => {
    const entries = groupHitlInbox([
      item({ hitlRequestId: "b1", runId: "run-b", kind: "agent_question" }),
      item({ hitlRequestId: "c1", runId: "run-c", kind: "form" }),
      item({ hitlRequestId: "b2", runId: "run-b", kind: "permission" }),
    ]);

    expect(entries.map((entry) => entry.kind)).toEqual(["task", "request"]);
    expect(
      entries[0].kind === "task"
        ? entries[0].items.map((row) => row.hitlRequestId)
        : [],
    ).toEqual(["b1", "b2"]);
    expect(entries[0].kind === "task" && entries[0].planReview).toBeNull();
  });
});
