// @vitest-environment jsdom

import type { SchedulerCoreJobClockRow } from "@/types/scheduler";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const refreshMock = vi.fn();

vi.mock("next-intl", () => ({
  useLocale: () => "en-US",
  useTranslations: () => (key: string) => key,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: refreshMock }),
}));

import { SchedulerSingletonEditButton } from "@/components/admin/scheduler-singleton-edit-button";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;

afterEach(() => {
  if (root) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  refreshMock.mockReset();
});

function render(element: React.ReactElement): void {
  const host = document.createElement("div");

  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(element));
}

const sampleSingleton: SchedulerCoreJobClockRow = {
  id: "system_sweep.default",
  jobKind: "system_sweep",
  cadenceIntervalSeconds: 60,
  maxFailures: 3,
  consecutiveFailures: 0,
  nextRunAt: "2026-12-08T10:00:00.000Z",
  disabledAt: null,
  lastStartedAt: "2026-12-08T09:59:00.000Z",
  lastFinishedAt: "2026-12-08T09:59:02.000Z",
  lastStatus: "Succeeded",
  lastErrorCode: null,
};

describe("SchedulerSingletonEditButton (ADR-241)", () => {
  it("opens interval-only modal without Cron builder or Delete and saves cadence via PATCH", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({ ok: true }),
    );

    vi.stubGlobal("fetch", fetchMock);

    render(
      createElement(SchedulerSingletonEditButton, { job: sampleSingleton }),
    );

    const openBtn = document.querySelector<HTMLButtonElement>("button")!;

    expect(openBtn.getAttribute("aria-label")).toBe(
      "edit · system_sweep.default",
    );

    act(() => openBtn.focus());
    await act(async () => openBtn.click());

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

    expect(dialog).not.toBeNull();
    expect(
      dialog.querySelector('[data-testid="cron-builder-full"]'),
    ).toBeNull();
    expect(
      dialog.querySelector('[data-testid="scheduler-job-mode-cron"]'),
    ).toBeNull();
    expect(
      [...dialog.querySelectorAll("button")].map((b) => b.textContent),
    ).not.toContain("delete");

    const cadenceInput = dialog.querySelector<HTMLInputElement>(
      'input[type="number"]',
    )!;
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;

    act(() => {
      setValue.call(cadenceInput, "90");
      cadenceInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const saveBtn = [...dialog.querySelectorAll("button")].find(
      (b) => b.textContent === "save",
    )!;

    await act(async () => saveBtn.click());

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/scheduler-jobs/system_sweep.default",
      {
        body: JSON.stringify({
          cadenceIntervalSeconds: 90,
          enabled: true,
          maxFailures: 3,
        }),
        headers: { "content-type": "application/json" },
        method: "PATCH",
      },
    );
    expect(refreshMock).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // Opener stays enabled during refresh so ModalSurface restores keyboard focus to it
    expect(openBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(openBtn);
  });

  it("keeps the dialog open and skips router.refresh when PATCH fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () =>
        Response.json(
          {
            code: "CONFIG",
            message: "invalid cadence",
            details: { reason: "scheduler_job_cadence_invalid" },
          },
          { status: 422 },
        ),
      ),
    );

    render(
      createElement(SchedulerSingletonEditButton, { job: sampleSingleton }),
    );

    await act(async () =>
      document.querySelector<HTMLButtonElement>("button")!.click(),
    );

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const saveBtn = [...dialog.querySelectorAll("button")].find(
      (b) => b.textContent === "save",
    )!;

    await act(async () => saveBtn.click());

    expect(refreshMock).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(
      "schedulerJobCadenceInvalid",
    );
  });
});
