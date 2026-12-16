// @vitest-environment jsdom

import type { HitlInboxEntry } from "@/lib/inbox/hitl-task-groups";
import type { HitlItem } from "@/lib/queries/hitl";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { translators } = vi.hoisted(() => ({
  translators: new Map<
    string,
    (key: string, values?: Record<string, unknown>) => string
  >(),
}));

// Echoes the key and its values, so assertions can see what was asked for.
vi.mock("next-intl", () => ({
  useTranslations: (namespace: string) => {
    const cached = translators.get(namespace);

    if (cached) return cached;

    const translate = (
      key: string,
      values?: Record<string, unknown>,
    ): string =>
      values
        ? `${namespace}.${key}(${Object.entries(values)
            .map(([name, value]) => `${name}=${String(value)}`)
            .join(",")})`
        : `${namespace}.${key}`;

    translators.set(namespace, translate);

    return translate;
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import { HitlTaskCard } from "@/components/inbox/hitl-task-card";
import { groupHitlInbox } from "@/lib/inbox/hitl-task-groups";

const BASE: HitlItem = {
  hitlRequestId: "h",
  runId: "run-7",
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
  branch: "maister/rov-5",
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
};

function decision(id: string): HitlItem {
  return {
    ...BASE,
    hitlRequestId: `d-${id}`,
    kind: "decision_request",
    prompt: `Plan decision required: ${id}?`,
    options: [
      { optionId: "a", label: "A" },
      { optionId: "b", label: "B" },
    ],
    schema: {
      version: 1,
      decisionId: id,
      question: `Where should ${id} go?`,
      options: [
        { id: "a", label: "A", consequences: "Pros: a." },
        { id: "b", label: "B", consequences: "Pros: b." },
      ],
      recommendation: "b",
    },
  };
}

function parent(decisionIds: string[], decisionReworkCount = 0): HitlItem {
  return {
    ...BASE,
    hitlRequestId: "p",
    prompt: 'Review "plan_review"',
    schema: {
      review: true,
      planReview: {
        assumptions: [],
        decisions: decisionIds.map((id) => ({ id, question: `${id}?` })),
        decisionReworkCount,
        documentArtifactId: "doc-1",
      },
    },
  };
}

function taskEntry(
  items: HitlItem[],
): Extract<HitlInboxEntry, { kind: "task" }> {
  const [entry] = groupHitlInbox(items);

  if (entry.kind !== "task") throw new Error("expected a task entry");

  return entry;
}

let container: HTMLDivElement;
let root: Root;

function render(entry: Extract<HitlInboxEntry, { kind: "task" }>): void {
  act(() => {
    root.render(
      createElement(HitlTaskCard, {
        canAct: true,
        currentUserId: "u1",
        entry,
      }),
    );
  });
}

function stepState(step: string): string | null {
  return (
    container
      .querySelector(`[data-testid="plan-review-step-${step}"]`)
      ?.getAttribute("data-state") ?? null
  );
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({
        gates: [],
        diff: null,
        budgetProgress: null,
        claimStage: null,
        availableOptions: null,
      }),
    })),
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("HitlTaskCard for a Plan review", () => {
  it("is one card that shows the sequence and the first open decision", async () => {
    render(
      taskEntry([parent(["one", "two"]), decision("two"), decision("one")]),
    );

    expect(
      container.querySelectorAll('[data-testid="hitl-task-card"]'),
    ).toHaveLength(1);
    expect(stepState("decisions")).toBe("current");
    expect(stepState("rework")).toBe("upcoming");
    expect(stepState("approve")).toBe("upcoming");
    expect(
      container.querySelector('[data-testid="plan-review-decision-position"]')
        ?.textContent,
    ).toBe("inbox.taskCard.decisionPosition(n=1,m=2)");

    const respond = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "inbox.respond",
    );

    await act(async () => respond?.click());

    // The parent's order puts "one" first, whatever order the inbox used.
    expect(
      container.querySelector('[data-testid="plan-decision-card"] h3')
        ?.textContent,
    ).toBe("Where should one go?");
    expect(document.activeElement).toBe(
      container.querySelector(
        '[data-testid="plan-decision-card"] input[type="radio"]:checked',
      ),
    );
  });

  it("moves on to the next decision once the answered one leaves the inbox", async () => {
    render(
      taskEntry([parent(["one", "two"]), decision("one"), decision("two")]),
    );
    const respond = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "inbox.respond",
    );

    await act(async () => respond?.click());
    render(taskEntry([parent(["one", "two"]), decision("two")]));
    await act(async () => {});

    expect(
      container.querySelector('[data-testid="plan-review-decision-position"]')
        ?.textContent,
    ).toBe("inbox.taskCard.decisionPosition(n=2,m=2)");
    expect(
      container.querySelector('[data-testid="plan-decision-card"] h3')
        ?.textContent,
    ).toBe("Where should two go?");
    expect(document.activeElement).toBe(
      container.querySelector(
        '[data-testid="plan-decision-card"] input[type="radio"]:checked',
      ),
    );
  });

  it("sends the reviewer to the run page to approve when no decision is left", () => {
    render(taskEntry([parent([])]));

    expect(stepState("decisions")).toBe("done");
    expect(stepState("approve")).toBe("current");
    expect(
      container
        .querySelector('[data-testid="plan-review-open-plan"]')
        ?.getAttribute("href"),
    ).toBe("/runs/run-7#pending-input");
    // The parent is approved on the run page, next to the plan document.
    expect(
      container.querySelector('[data-testid="plan-decision-card"]'),
    ).toBeNull();
  });
});

describe("HitlTaskCard after a rework that kept every answer", () => {
  it("shows the answers and the rework as done and asks for approval", () => {
    render(taskEntry([parent(["one", "two"], 1)]));

    expect(stepState("decisions")).toBe("done");
    expect(stepState("rework")).toBe("done");
    expect(stepState("approve")).toBe("current");
    expect(
      container.querySelector('[data-testid="plan-review-step-rework"]')
        ?.textContent,
    ).toContain("inbox.taskCard.steps.rework.done");
    expect(
      container.querySelector('[data-testid="plan-review-open-plan"]'),
    ).not.toBeNull();
  });
});

describe("HitlTaskCard for other requests of one run", () => {
  it("lists every request, each answerable in place", async () => {
    render(
      taskEntry([
        { ...BASE, hitlRequestId: "q1", kind: "form", prompt: "First?" },
        { ...BASE, hitlRequestId: "q2", kind: "form", prompt: "Second?" },
      ]),
    );

    const rows = container.querySelectorAll(
      '[data-testid="hitl-task-requests"] > li',
    );

    expect(rows).toHaveLength(2);
    expect(rows[1].textContent).toContain("Second?");
    expect(
      container.querySelector('[data-testid="plan-review-steps"]'),
    ).toBeNull();
  });
});
