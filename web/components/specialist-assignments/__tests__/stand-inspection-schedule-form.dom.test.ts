// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const { createActionMock, disableActionMock } = vi.hoisted(() => ({
  createActionMock: vi.fn(),
  disableActionMock: vi.fn(),
}));

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations:
    (ns?: string) => (key: string, values?: Record<string, unknown>) => {
      const prefix = ns ? `${ns}.` : "";

      if (!values) return `${prefix}${key}`;

      return `${prefix}${key}:${JSON.stringify(values)}`;
    },
}));

vi.mock("@/app/(app)/settings/specialists/actions", () => ({
  createStandInspectionSchedule: createActionMock,
  disableStandInspectionSchedule: disableActionMock,
}));

import {
  DisableStandInspection,
  StandInspectionScheduleForm,
} from "@/components/specialist-assignments/stand-inspection-schedule-form";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  document.body.replaceChildren();
  vi.clearAllMocks();
});

function render(element: React.ReactElement): void {
  const host = document.createElement("div");

  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(element));
}

function setControlValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;

  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("StandInspectionScheduleForm (RSF-12)", () => {
  it("renders compact CronScheduleBuilder, blocks invalid cron, and submits exact company-scoped payload with idempotencyKey", async () => {
    createActionMock.mockResolvedValue({ ok: true });

    render(
      createElement(StandInspectionScheduleForm, {
        companyId: "comp-1",
        inspectors: [{ id: "spec-1", name: "Ops Inspector" }],
        components: [
          {
            targetId: "stand-prod",
            componentId: "api-server",
          },
        ],
      }),
    );

    expect(
      document.querySelector('[data-testid="cron-builder-compact"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="timezone-combobox"]'),
    ).not.toBeNull();

    // Submit is disabled when request contains only whitespace
    const submitBtn = document.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    const textarea = document.querySelector<HTMLTextAreaElement>(
      'textarea[name="request"]',
    )!;

    setControlValue(textarea, "   ");
    expect(submitBtn.disabled).toBe(true);

    // Fill required request textarea with outer whitespace -> trimmed on submit
    setControlValue(textarea, "  Inspect API health  ");
    expect(submitBtn.disabled).toBe(false);

    // Open raw cron editor and type invalid cron -> submit must be blocked
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="cron-compact-toggle-raw"]',
        )!
        .click(),
    );
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>('[data-testid="cron-mode-cron"]')!
        .click(),
    );
    const rawCron = document.querySelector<HTMLInputElement>(
      '[data-testid="cron-raw-input"] input, input[data-testid="cron-raw-input"]',
    )!;

    setControlValue(rawCron, "invalid cron");

    const form = document.querySelector("form")!;

    await act(async () => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    expect(createActionMock).not.toHaveBeenCalled();

    // Set valid custom cron -> submits exact company-scoped payload
    setControlValue(rawCron, "15 4 * * 1-5");

    await act(async () => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });

    expect(createActionMock).toHaveBeenCalledOnce();
    expect(createActionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: { kind: "company", companyId: "comp-1" },
        specialistBindingId: "spec-1",
        cronExpr: "15 4 * * 1-5",
        timezone: "UTC",
        requestAtLaunch: "Inspect API health",
        standInspection: expect.objectContaining({
          targetId: "stand-prod",
          componentId: "api-server",
        }),
        enabled: true,
        idempotencyKey: expect.any(String),
      }),
    );
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "specialistAssignments.inspectionSaved",
    );

    // Editing request clears saved banner and refusal surfaces role="alert"
    setControlValue(textarea, "Second inspection");
    expect(document.querySelector('[role="status"]')).toBeNull();

    createActionMock.mockResolvedValueOnce({ ok: false, code: "CONFLICT" });
    await act(async () => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    expect(document.querySelector('[role="alert"]')).not.toBeNull();

    // Whitespace-only request surfaces inline errorMessage and disables Submit
    setControlValue(textarea, "   ");
    const submitButton = document.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;

    expect(submitButton.disabled).toBe(true);
    expect(document.body.textContent).toContain(
      "specialistAssignments.inspectionRequestBlank",
    );
  });

  it("preserves DisableStandInspection action behavior and surfaces refusal alert", async () => {
    disableActionMock.mockResolvedValueOnce({ ok: true });
    render(
      createElement(DisableStandInspection, {
        companyId: "comp-1",
        scheduleId: "sched-9",
        revision: 2,
      }),
    );

    const btn = document.querySelector<HTMLButtonElement>("button")!;

    await act(async () => btn.click());
    expect(disableActionMock).toHaveBeenCalledWith({
      companyId: "comp-1",
      scheduleId: "sched-9",
      revision: 2,
    });

    disableActionMock.mockResolvedValueOnce({ ok: false, code: "CONFLICT" });
    await act(async () => btn.click());
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
  });
});
