// @vitest-environment jsdom

// `T-D16` (`AC-D16`) — the panel fetches `inbox-context` on FIRST EXPAND only.
//
// This is the guard against the Desk firing one request per `WaitingOnHuman` row
// on page load. The Desk may hold many such rows, and a mount-time fetch would
// be invisible in review and obvious in production.
//
// It lives in jsdom rather than Playwright on purpose: this is the lane CI runs.
// The plan originally routed it to e2e on the belief that vitest has no DOM —
// it does, per-file, and 28 other suites in this repo already use it.

import type { HitlItem } from "@/lib/queries/hitl";
import type { Root } from "react-dom/client";

import { act, createElement, StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// One translator per namespace — a fresh function per render is a changing
// `useCallback`/`useEffect` dep, and this component's effects depend on one.
const { translators } = vi.hoisted(() => ({
  translators: new Map<string, (key: string) => string>(),
}));

vi.mock("next-intl", () => ({
  useTranslations: (namespace: string) => {
    const cached = translators.get(namespace);

    if (cached) return cached;

    const translate = (key: string): string => `${namespace}.${key}`;

    translators.set(namespace, translate);

    return translate;
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

import { HitlPanel } from "@/components/inbox/hitl-panel";

const ITEM: HitlItem = {
  hitlRequestId: "h1",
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
  branch: "maister/feature-x",
  flowRef: "bugfix",
  stage: { label: "review", type: "human" },
  taskRef: "ACME-12",
  taskTitle: "Refactor session store",
  prompt: "Ready for review?",
  options: [],
  time: "2h",
  createdAt: "2026-07-02T10:00:00.000Z",
  schema: null,
  criticality: "low",
};

const CONTEXT = {
  gates: [],
  diff: null,
  budgetProgress: null,
  claimStage: null,
  availableOptions: null,
};

let container: HTMLDivElement;
let root: Root;
let fetchMock: ReturnType<typeof vi.fn>;

function mount(expanded: boolean): void {
  act(() => {
    root.render(
      createElement(HitlPanel, {
        canAct: true,
        currentUserId: "u1",
        expanded,
        item: ITEM,
      }),
    );
  });
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  fetchMock = vi.fn(async () => ({
    ok: true,
    json: async () => CONTEXT,
  }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("T-D16 the panel fetches on first expand only", () => {
  it("restarts the initially expanded Desk read after Strict Mode cancels it", async () => {
    await act(async () => {
      root.render(createElement(StrictMode, null, createElement(HitlPanel, {
        canAct: true,
        currentUserId: "u1",
        expanded: true,
        item: ITEM,
      })));
    });
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].signal.aborted).toBe(false);
    expect(container.textContent).not.toContain("inbox.contextLoading");
    expect(container.textContent).not.toContain("inbox.contextError");
  });

  it("issues no request while collapsed", async () => {
    mount(false);
    await act(async () => {});

    // The failure this forbids: one request per WaitingOnHuman row on page load.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("issues exactly one request when the parent expands it", async () => {
    mount(false);
    await act(async () => {});
    mount(true);
    await act(async () => {});

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/runs/run-7/inbox-context", {
      signal: expect.any(AbortSignal),
    });
  });

  it("does not re-fetch when the parent re-renders it still expanded", async () => {
    mount(false);
    await act(async () => {});
    mount(true);
    await act(async () => {});
    mount(true);
    await act(async () => {});

    // A re-render is not a new question. Without the guard, every parent state
    // change on the Desk would re-request every open panel.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("renders the loading branch while the request is in flight", async () => {
    let settle: (value: unknown) => void = () => {};

    fetchMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );

    mount(false);
    await act(async () => {});
    mount(true);

    // Deliberately observed BEFORE the promise settles: a panel that showed
    // nothing here would look broken on a slow run.
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "inbox.contextLoading",
    );

    await act(async () => {
      settle({ ok: true, json: async () => CONTEXT });
    });

    expect(container.textContent).not.toContain("inbox.contextLoading");
  });

  it("renders the error branch when the request fails, and does not retry itself", async () => {
    fetchMock.mockImplementation(async () => ({
      ok: false,
      json: async () => ({}),
    }));

    mount(false);
    await act(async () => {});
    mount(true);
    await act(async () => {});

    const alert = container.querySelector('[role="alert"]');

    expect(alert?.textContent).toContain("inbox.contextError");
    expect(alert?.querySelector("button")?.getAttribute("data-slot")).toBe(
      "button",
    );
    // Retry is the reader's decision — an automatic one would hammer a failing
    // endpoint once per open panel.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts an in-flight inbox-context request on unmount", async () => {
    let capturedSignal: AbortSignal | undefined;

    fetchMock.mockImplementation(
      (_url: unknown, init?: { signal?: AbortSignal }) => {
        capturedSignal = init?.signal;

        return new Promise(() => {});
      },
    );

    mount(true);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    act(() => root.unmount());
    expect(capturedSignal?.aborted).toBe(true);
    root = createRoot(container);
  });
});

describe("Respond leads to the answer controls", () => {
  const DECISION_ITEM: HitlItem = {
    ...ITEM,
    hitlRequestId: "h2",
    kind: "decision_request",
    prompt: "Plan decision required: Where should the crate live?",
    options: [
      { optionId: "root", label: "Repository root" },
      { optionId: "crates", label: "crates/ workspace" },
    ],
    schema: {
      version: 1,
      decisionId: "crate-location",
      question: "Where should the crate live?",
      options: [
        { id: "root", label: "Repository root", consequences: "Flat layout." },
        {
          id: "crates",
          label: "crates/ workspace",
          consequences: "Workspace layout.",
        },
      ],
      // Not the first option: focus must land on the selected choice, the
      // radio group's keyboard entry point.
      recommendation: "crates",
    },
  };

  function respondButton(): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll("button")).find(
      (candidate) => candidate.textContent === "inbox.respond",
    );

    if (!button) throw new Error("Respond button not rendered");

    return button;
  }

  function selectedChoice(): HTMLInputElement | null {
    return container.querySelector<HTMLInputElement>(
      '[data-testid="plan-decision-card"] input[type="radio"]:checked',
    );
  }

  it("on an open panel (a Desk row), focuses the first answer control", async () => {
    act(() => {
      root.render(
        createElement(HitlPanel, {
          canAct: true,
          currentUserId: "u1",
          expanded: true,
          item: DECISION_ITEM,
        }),
      );
    });
    await act(async () => {});

    // The defect this forbids: a Desk row is always open and has no parent to
    // ask, so Respond used to do nothing at all.
    await act(async () => respondButton().click());

    expect(selectedChoice()?.value).toBe("crates");
    expect(document.activeElement).toBe(selectedChoice());
  });

  it("on a closed card, opens it and then focuses the first answer control", async () => {
    function Card(): ReturnType<typeof createElement> {
      const [expanded, setExpanded] = useState(false);

      return createElement(HitlPanel, {
        canAct: true,
        currentUserId: "u1",
        expanded,
        item: DECISION_ITEM,
        onRequestExpand: () => setExpanded(true),
      });
    }

    act(() => {
      root.render(createElement(Card));
    });
    expect(selectedChoice()).toBeNull();

    await act(async () => respondButton().click());

    expect(selectedChoice()?.value).toBe("crates");
    expect(document.activeElement).toBe(selectedChoice());
  });
});
