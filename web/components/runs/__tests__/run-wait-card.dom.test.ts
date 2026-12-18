// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { RunWaitCard } from "@/components/runs/run-wait-card";

const translate = vi.hoisted(() => (key: string) => key);

vi.mock("next-intl", () => ({ useTranslations: () => translate }));
vi.mock("@/components/feedback/feedback-provider", () => ({
  useFeedback: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/components/runs/run-workbench-stream-provider", () => ({
  useWorkbenchStream: () => null,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function choose(
  scope: HTMLElement,
  label: string,
  value: string,
): Promise<void> {
  const trigger = [
    ...scope.querySelectorAll<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    ),
  ].find((item) =>
    (item.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/u)
      .some((id) => document.getElementById(id)?.textContent === label),
  );

  if (!trigger) throw new Error(`Missing select labelled ${label}`);
  await act(async () => trigger.click());
  const option = document.querySelector<HTMLElement>(
    `[role="option"][data-key=${JSON.stringify(`v:${value}`)}]`,
  );

  if (!option) throw new Error(`Missing option ${value}`);
  await act(async () => option.click());
}

it.each(["resolve_now", "deliver_signal"] as const)(
  "requires an available outcome for %s, then preserves the non-default selection",
  async (action) => {
    const host = document.createElement("div");
    const root = createRoot(host);
    let available: string[] = [];
    const request = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? Response.json(
            { details: { reason: "wait_version_changed" } },
            { status: 409 },
          )
        : Response.json({
            id: "wait",
            status: "open",
            version: 3,
            deadline: null,
            condition: { kind: "signal", label: "release" },
            allowedActions: ["resolve_now", "deliver_signal"],
            allowedOutcomes: available,
            allowedSignalOutcomes: available,
            deliveries: [],
            nextCursor: null,
          }),
    );

    document.body.append(host);
    vi.stubGlobal("fetch", request);
    try {
      await act(async () =>
        root.render(
          createElement(RunWaitCard, { runId: "run", waitId: "wait" }),
        ),
      );
      await choose(host, "action", action);
      const submit = async (): Promise<void> => {
        await act(async () =>
          host
            .querySelector("form")!
            .dispatchEvent(
              new Event("submit", { bubbles: true, cancelable: true }),
            ),
        );
      };

      await submit();
      const posts = () =>
        request.mock.calls.filter(([, init]) => init?.method === "POST");

      expect(posts()).toHaveLength(0);
      expect(host.textContent).toContain("invalidOutcome");
      available = ["approve", "reject"];
      await act(async () =>
        root.render(
          createElement(RunWaitCard, { runId: "run", waitId: "next-wait" }),
        ),
      );
      expect(new FormData(host.querySelector("form")!).get("outcome")).toBe(
        "approve",
      );
      await choose(host, "chooseOutcome", "reject");
      await submit();
      expect(posts()).toHaveLength(1);
      expect(JSON.parse(String(posts()[0]?.[1]?.body))).toMatchObject(
        action === "resolve_now"
          ? { action, outcome: "reject" }
          : { action, signal: { name: "release", outcome: "reject" } },
      );
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);

it("keeps RunWaitCard mounted during Retry after initial failure and disables actions when a refresh fails", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const retryResponse = Promise.withResolvers<Response>();
  let call = 0;

  const fetchMock = vi.fn(async () => {
    call += 1;
    if (call === 1) return new Response(null, { status: 503 });
    if (call === 2) return retryResponse.promise;
    return Response.json({
      id: "wait",
      status: "open",
      version: 4,
      deadline: null,
      condition: { kind: "signal", label: "release" },
      allowedActions: ["cancel"],
      allowedOutcomes: [],
      allowedSignalOutcomes: [],
      deliveries: [],
      nextCursor: null,
    });
  });

  document.body.append(host);
  vi.stubGlobal("fetch", fetchMock);
  try {
    await act(async () => {
      root.render(createElement(RunWaitCard, { runId: "run", waitId: "wait" }));
    });
    expect(host.querySelector('[data-testid="run-wait-card"]')).not.toBeNull();
    const retryBtn = [...host.querySelectorAll("button")].find(
      (btn) => btn.textContent === "retry",
    )!;
    expect(retryBtn).toBeDefined();

    // Clicking Retry keeps the card mounted while the retry fetch is in flight.
    await act(async () => retryBtn.click());
    expect(host.querySelector('[data-testid="run-wait-card"]')).not.toBeNull();
    const pendingRetryBtn = [...host.querySelectorAll("button")].find(
      (btn) => btn.textContent === "retry",
    )!;
    expect(pendingRetryBtn.disabled).toBe(true);

    // Resolving Retry loads the snapshot cleanly.
    await act(async () => {
      retryResponse.resolve(
        Response.json({
          id: "wait",
          status: "open",
          version: 4,
          deadline: null,
          condition: { kind: "signal", label: "release" },
          allowedActions: ["cancel"],
          allowedOutcomes: [],
          allowedSignalOutcomes: [],
          deliveries: [],
          nextCursor: null,
        }),
      );
    });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector("form")).not.toBeNull();

    // A subsequent failed refresh (e.g. changing waitId -> 503) sets refreshFailed and disables the form select.
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await act(async () => {
      root.render(
        createElement(RunWaitCard, { runId: "run", waitId: "wait-2" }),
      );
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(
      "unavailable",
    );
    const selectTrigger = host.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    )!;
    expect(selectTrigger.disabled).toBe(true);
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
