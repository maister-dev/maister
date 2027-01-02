// @vitest-environment jsdom

import type { AssignedQuestionContinuationView } from "@/lib/hitl-assigned-question-view";

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string) =>
    `${namespace}.${key}`,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

import {
  AssignedQuestionCheckpointPanel,
  AssignedQuestionDispositionPicker,
} from "@/components/board/hitl/assigned-question-controls";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const VIEW: AssignedQuestionContinuationView = {
  version: 1,
  requestedDisposition: "human_choice",
  feasibleDispositions: ["resume", "new_attempt", "record_only"],
  chosenDisposition: "record_only",
  continuationOutcome: "skipped",
  continuationReason: "record_only_parked",
  successorRunId: null,
  blockerReason: "record_only_parked",
  canResume: true,
  canStartNewAttempt: false,
  canEnd: true,
  recoverableCheckpoint: true,
};

describe("AssignedQuestionControls (S17)", () => {
  it("renders accessible HeroUI RadioGroup options with underlying radio inputs and notifies onChange", () => {
    const onChange = vi.fn();
    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);

    roots.push(root);
    act(() => {
      root.render(
        createElement(AssignedQuestionDispositionPicker, {
          view: VIEW,
          value: null,
          disabled: false,
          onChange,
        }),
      );
    });

    const recordOnlyInput = host.querySelector<HTMLInputElement>(
      'input[value="record_only"]',
    );

    expect(recordOnlyInput).not.toBeNull();
    expect(
      host.querySelector('[data-disposition="record_only"]'),
    ).not.toBeNull();

    act(() => {
      recordOnlyInput!.click();
    });
    expect(onChange).toHaveBeenCalledWith("record_only");
  });

  it("gates End attempt behind ConfirmDialog before sending POST /assigned-action", async () => {
    const pending = Promise.withResolvers<Response>();
    const fetcher = vi.fn<typeof fetch>(() => pending.promise);
    const refresh = vi.fn();

    vi.stubGlobal("fetch", fetcher);

    const host = document.createElement("div");

    document.body.append(host);
    const root = createRoot(host);

    roots.push(root);
    await act(async () => {
      root.render(
        createElement(AssignedQuestionCheckpointPanel, {
          runId: "run-42",
          hitlRequestId: "hitl-7",
          view: VIEW,
          storedResponse: null,
          onActionComplete: refresh,
          canAct: true,
        }),
      );
    });

    const endBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="assigned-question-end-btn"]',
    )!;

    await act(async () => {
      endBtn.click();
    });
    expect(fetcher).not.toHaveBeenCalled();

    const confirmDialog = document.querySelector<HTMLElement>(
      '[data-testid="assigned-question-end-confirm"]',
    );

    expect(confirmDialog).not.toBeNull();

    const confirmBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="assigned-question-end-confirm-btn"]',
    )!;

    await act(async () => {
      confirmBtn.click();
    });

    expect(confirmDialog?.isConnected).toBe(true);
    await act(async () => confirmBtn.click());
    expect(fetcher).toHaveBeenCalledOnce();
    await act(async () => {
      pending.resolve(
        Response.json(
          {
            code: "CONFLICT",
            details: { reason: "stale_checkpoint_question" },
          },
          { status: 409 },
        ),
      );
    });
    expect(confirmDialog?.isConnected).toBe(false);
    expect(refresh).toHaveBeenCalledOnce();
    expect(host.textContent).toContain(
      "run.errorReasons.stale_checkpoint_question",
    );
    expect(fetcher.mock.calls[0]?.[0]).toBe(
      "/api/runs/run-42/hitl/hitl-7/assigned-action",
    );
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
      action: "end",
    });
  });
});
