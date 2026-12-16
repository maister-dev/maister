// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PlanReviewOverview } from "@/components/board/plan-review-panels";

let container: HTMLDivElement;
let root: Root;

const parent = {
  assumptions: [],
  decisions: [
    {
      id: "crate",
      question: "Where should the crate live?",
      carriedLabel: "Repository root",
    },
    { id: "ids", question: "Which ids?" },
  ],
  decisionCount: 2,
  documentArtifactId: null,
};

function render(pendingDecisionIds: string[]): HTMLElement {
  act(() => {
    root.render(
      createElement(PlanReviewOverview, {
        labels: {},
        parent,
        pendingDecisionIds,
      }),
    );
  });

  return container.querySelector<HTMLElement>(
    '[data-testid="plan-review-next-step"]',
  )!;
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("PlanReviewOverview", () => {
  it("asks for the open decision and shows the kept answer beside the other", () => {
    const overview = render(["ids"]);

    expect(overview.dataset.state).toBe("open");
    expect(overview.textContent).toContain("First answer the plan decisions");
    expect(overview.textContent).toContain("1 of 2 answered");
    expect(
      overview.querySelector('[data-testid="plan-review-carried-answer"]')
        ?.textContent,
    ).toBe("Kept from the previous round: Repository root");
    expect(
      overview.querySelector('a[href="#plan-decision-ids"]'),
    ).not.toBeNull();
  });

  it("turns to approval when every decision kept its answer", () => {
    const overview = render([]);

    expect(overview.dataset.state).toBe("resolved");
    expect(overview.textContent).toContain("All plan decisions are answered");
    expect(overview.querySelector("a")).toBeNull();
  });
});
