// @vitest-environment jsdom

import type { AdminActiveSlot } from "@/lib/execution-host/admin-status";

import { NextIntlClientProvider } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ExecutionHostActiveSlots } from "@/components/admin/execution-host-active-slots";
import { FeedbackProvider } from "@/components/feedback/feedback-provider";
import en from "@/messages/en.json";

const refresh = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const slot: AdminActiveSlot = {
  runId: "private-slot",
  type: "private_scratch",
  status: "NeedsInput",
  author: { id: "user-id", name: "Ada Lovelace", email: "ada@example.test" },
  project: { id: "project-id", slug: "project", name: "Fixture project" },
  startedAt: "2026-12-02T10:00:00Z",
  elapsedMs: 90_000,
  executionMs: 5_000,
  usage: {
    inputTokens: 1000,
    outputTokens: 150,
    cacheReadTokens: 50,
    cacheCreationTokens: 34,
    totalTokens: 1234,
  },
  title: null,
  href: null,
  canOpen: false,
  canOperationalStop: true,
};

const host = document.createElement("div");
let root: ReturnType<typeof createRoot> | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  refresh.mockReset();
  vi.unstubAllGlobals();
});

async function mount(
  slots: readonly AdminActiveSlot[] = [slot],
): Promise<void> {
  vi.stubGlobal("matchMedia", (media: string) => ({
    media,
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  document.body.append(host);
  root = createRoot(host);
  const providerProps = {
    locale: "en",
    messages: en,
    children: createElement(
      FeedbackProvider,
      null,
      createElement(ExecutionHostActiveSlots, { slots }),
    ),
  };

  await act(async () =>
    root?.render(createElement(NextIntlClientProvider, providerProps)),
  );
}

describe("ExecutionHostActiveSlots", () => {
  it("renders operational metadata for a private scratch with no content link", async () => {
    await mount();

    for (const text of [
      "Private scratch",
      "Ada Lovelace",
      "Fixture project",
      "Needs input",
      "1m 30s",
      "5s",
      "1,234",
    ]) {
      expect(host.textContent).toContain(text);
    }
    expect(host.querySelector("a")).toBeNull();
    expect(host.textContent).toContain(slot.runId);
  });

  it("stops a slot only after confirmation, then refreshes the view", async () => {
    const fetcher = vi.fn(async () =>
      Response.json({
        ok: true,
        runId: slot.runId,
        runStatus: "Abandoned",
        supervisorStopped: true,
      }),
    );

    vi.stubGlobal("fetch", fetcher);
    await mount([slot, { ...slot, runId: "second-private-slot" }]);
    const stop = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop run second-private-slot"]',
    )!;

    await act(async () => stop.click());
    const dialog = document.querySelector('[role="dialog"]')!;

    expect(dialog.textContent).toContain("Stop this run?");
    expect(dialog.textContent).toContain("second-private-slot");
    expect(fetcher).not.toHaveBeenCalled();
    const confirm = Array.from(dialog.querySelectorAll("button")).find(
      (button) => button.textContent === "Stop run",
    )!;

    await act(async () => confirm.click());
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      "/api/admin/execution-host/slots/second-private-slot/stop",
      { method: "POST" },
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("refreshes and reports the settled status when a stop did not win", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          {
            code: "CONFLICT",
            details: { reason: "slot_already_settled", runStatus: "Done" },
          },
          { status: 409 },
        ),
      ),
    );
    await mount();
    const stop = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop run private-slot"]',
    )!;

    await act(async () => stop.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    const confirm = Array.from(dialog.querySelectorAll("button")).find(
      (button) => button.textContent === "Stop run",
    )!;

    await act(async () => confirm.click());
    expect(refresh).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.textContent).toContain(
      "Run reached Done before Stop could apply.",
    );
  });
});
