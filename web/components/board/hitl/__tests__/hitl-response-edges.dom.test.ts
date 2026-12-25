// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildHitlDecisionLabels } from "@/components/board/hitl/build-hitl-labels";
import {
  RunHitlResponse,
  type RunHitlResponseProps,
} from "@/components/board/run-hitl-response";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));

vi.mock("next-intl", () => ({
  useTranslations:
    (ns?: string) => (key: string, values?: Record<string, unknown>) =>
      values ? `${ns}.${key}:${JSON.stringify(values)}` : `${ns}.${key}`,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function mount(element: React.ReactElement): {
  host: HTMLElement;
  root: Root;
} {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  act(() => root.render(element));

  return { host, root };
}

describe("RunHitlResponse edge cases", () => {
  it("discards a stale respond error when hitlRequestId changes mid-flight", async () => {
    const firstResponse = Promise.withResolvers<Response>();
    const fetcher = vi.fn(async () => firstResponse.promise);

    vi.stubGlobal("fetch", fetcher);

    const baseProps: RunHitlResponseProps = {
      runId: "run-1",
      hitlRequestId: "req-1",
      kind: "permission",
      options: [{ optionId: "allow_once", label: "Allow once" }],
      answerState: "open",
      storedResponse: null,
      schema: null,
      canAct: true,
    };

    const { host, root } = mount(createElement(RunHitlResponse, baseProps));
    const btn = host.querySelector<HTMLButtonElement>("button")!;

    await act(async () => btn.click());

    // Switch to a newer request before req-1 resolves
    act(() =>
      root.render(
        createElement(RunHitlResponse, {
          ...baseProps,
          hitlRequestId: "req-2",
        }),
      ),
    );

    firstResponse.resolve(
      Response.json({ code: "CONFLICT", details: {} }, { status: 409 }),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("keeps budget_breach controls replaceable when claimStage is failed even with answer_stored", () => {
    const { host } = mount(
      createElement(RunHitlResponse, {
        runId: "run-b",
        hitlRequestId: "req-b",
        kind: "budget_breach",
        options: [],
        answerState: "answer_stored",
        storedResponse: { optionId: "raise", response: { newLimit: 200 } },
        claimStage: "failed",
        availableOptions: [
          {
            optionId: "raise",
            label: "Raise & Resume",
            helperText: "Raise ceiling and resume",
            destructive: false,
            dropAllowed: false,
            requiresBranchName: false,
            modes: [],
          },
        ],
        schema: {
          kind: "budget_breach",
          scope: "run",
          meter: "tokens",
          current: 100,
          limit: 100,
        },
        canAct: true,
      }),
    );

    expect(host.querySelector('[data-testid="hitl-answer-stored"]')).toBeNull();
    const raiseBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="budget-breach-raise"]',
    );

    expect(raiseBtn).not.toBeNull();
    expect(raiseBtn!.disabled).toBe(false);
  });

  it("hides Retry Delivery when refusal indicates session_ended and refreshes on stale view code", async () => {
    const fetcher = vi.fn(async () =>
      Response.json(
        {
          code: "CONFLICT",
          details: { reason: "session_ended" },
        },
        { status: 409 },
      ),
    );

    vi.stubGlobal("fetch", fetcher);

    const { host } = mount(
      createElement(RunHitlResponse, {
        runId: "run-s",
        hitlRequestId: "req-s",
        kind: "permission",
        options: [{ optionId: "allow_once", label: "Allow once" }],
        answerState: "answer_stored",
        storedResponse: { optionId: "allow_once" },
        schema: null,
        canAct: true,
      }),
    );

    const retryBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("retryDelivery"),
    )!;

    await act(async () => retryBtn.click());

    const retryBtnAfter = Array.from(host.querySelectorAll("button")).find(
      (b) => b.textContent?.includes("retryDelivery"),
    );

    expect(retryBtnAfter).toBeUndefined();
    expect(refresh).toHaveBeenCalled();
  });

  it("builds complete HITL decision labels including agent_question and busy submit states", () => {
    const labels = buildHitlDecisionLabels(
      (key, values) => (values ? `${key}:${JSON.stringify(values)}` : key),
      { kind: "agent_question", busy: true, nodeQuestionAgent: "planner" },
    );

    expect(labels.submit).toBe("answeringClarification");
    expect(labels.formInstructions).toBe(
      'flowNodeQuestionInstructions:{"agent":"planner"}',
    );
    expect(labels.planDecisionSubmit).toBe("submitting");
  });
});
