// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
  useLocale: () => "en",
}));

import { CronScheduleBuilder } from "@/components/schedules/cron-schedule-builder";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;

afterEach(() => {
  if (root) act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function mount(element: React.ReactElement): HTMLElement {
  const host = document.createElement("div");

  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(element));

  return host;
}

describe("CronScheduleBuilder", () => {
  it("renders Variant A full tabs, updates cron via weekday pills, shows live next 3 fires and high-frequency warning", () => {
    const onCronChange = vi.fn();
    const host = mount(
      createElement(CronScheduleBuilder, {
        variant: "full",
        cronExpr: "0 9 * * 1-5",
        timezone: "Europe/Moscow",
        onCronChange,
        onTimezoneChange: vi.fn(),
        showTimezone: true,
      }),
    );

    expect(host.querySelector('[role="tablist"]')).not.toBeNull();
    const tabs = [...host.querySelectorAll('[role="tab"]')];

    expect(tabs.length).toBe(5);
    // Live next 3 fire times preview
    expect(
      host.querySelectorAll('[data-testid="cron-preview-run"]').length,
    ).toBe(3);

    // Toggle Saturday pill (day 6)
    const satButton = host.querySelector<HTMLButtonElement>(
      '[data-testid="cron-day-6"]',
    );

    expect(satButton).not.toBeNull();
    act(() => {
      satButton!.click();
    });
    expect(onCronChange).toHaveBeenCalledWith("0 9 * * 1-6");

    // Re-render with high-frequency cron -> warning displayed
    act(() => {
      root.render(
        createElement(CronScheduleBuilder, {
          variant: "full",
          cronExpr: "* * * * *",
          timezone: "UTC",
          onCronChange,
          onTimezoneChange: vi.fn(),
        }),
      );
    });
    expect(
      host.querySelector('[data-testid="cron-high-frequency-warning"]'),
    ).not.toBeNull();
  });

  it("opens exotic cron verbatim in Cron tab without silently overwriting it and reports field errors", () => {
    const onCronChange = vi.fn();
    const host = mount(
      createElement(CronScheduleBuilder, {
        variant: "full",
        cronExpr: "0 9,18 * 1-6 1-5",
        timezone: "UTC",
        onCronChange,
      }),
    );

    const cronTab = host.querySelector('[data-testid="cron-mode-cron"]');

    expect(cronTab?.getAttribute("aria-selected")).toBe("true");
    const rawInput = host.querySelector<HTMLInputElement>(
      '[data-testid="cron-raw-input"] input, input[data-testid="cron-raw-input"]',
    );

    expect(rawInput?.value).toBe("0 9,18 * 1-6 1-5");
    expect(onCronChange).not.toHaveBeenCalled();

    // Invalid cron surfaces field error
    act(() => {
      root.render(
        createElement(CronScheduleBuilder, {
          variant: "full",
          cronExpr: "0 25 * * *",
          timezone: "UTC",
          onCronChange,
        }),
      );
    });
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("supports compact variant with recommended badge/restore, allowClear, hidden input, and readOnly", () => {
    const onCronChange = vi.fn();
    const onClear = vi.fn();
    const host = mount(
      createElement(CronScheduleBuilder, {
        variant: "compact",
        cronExpr: "0 10 * * *",
        timezone: "UTC",
        recommendedCron: { expr: "0 9 * * 1-5", timezone: "UTC" },
        onCronChange,
        onTimezoneChange: vi.fn(),
        showTimezone: true,
        allowClear: true,
        onClear,
        cronInputName: "cronExpr",
      }),
    );

    const hidden = host.querySelector<HTMLInputElement>(
      'input[type="hidden"][name="cronExpr"]',
    );

    expect(hidden?.value).toBe("0 10 * * *");

    const restoreBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="cron-restore-recommended"]',
    );

    expect(restoreBtn).not.toBeNull();
    act(() => {
      restoreBtn!.click();
    });
    expect(onCronChange).toHaveBeenCalledWith("0 9 * * 1-5");

    const clearBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="cron-clear"]',
    );

    expect(clearBtn).not.toBeNull();
    act(() => {
      clearBtn!.click();
    });
    expect(onClear).toHaveBeenCalled();

    // readOnly=true hides clear/restore mutation controls and keeps presets inert
    act(() => {
      root.render(
        createElement(CronScheduleBuilder, {
          variant: "compact",
          cronExpr: "0 10 * * *",
          timezone: "UTC",
          recommendedCron: { expr: "0 9 * * 1-5", timezone: "UTC" },
          onCronChange,
          allowClear: true,
          onClear,
          readOnly: true,
        }),
      );
    });
    expect(host.querySelector('[data-testid="cron-clear"]')).toBeNull();
    expect(
      host.querySelector('[data-testid="cron-restore-recommended"]'),
    ).toBeNull();
    const presetButtons = [
      ...host.querySelectorAll<HTMLButtonElement>("button[aria-pressed]"),
    ];

    expect(presetButtons.length).toBeGreaterThan(0);
    for (const btn of presetButtons) {
      expect(btn.disabled).toBe(true);
    }

    // Compact mode still renders error alert when collapsed with an invalid cronExpr
    act(() => {
      root.render(
        createElement(CronScheduleBuilder, {
          variant: "compact",
          cronExpr: "not-a-cron",
          timezone: "UTC",
          onCronChange,
        }),
      );
    });
    const toggleRawBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="cron-compact-toggle-raw"]',
    );

    expect(toggleRawBtn).not.toBeNull();
    act(() => {
      toggleRawBtn!.click();
    });
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("allows clearing and retyping controlled numeric inputs, reports onDraftInvalidChange, and shows server-validated notice for croner L/#/? tokens", () => {
    const onCronChange = vi.fn();
    const onDraftInvalidChange = vi.fn();
    const host = mount(
      createElement(CronScheduleBuilder, {
        variant: "full",
        cronExpr: "*/5 * * * *",
        timezone: "UTC",
        onCronChange,
        onDraftInvalidChange,
      }),
    );

    const everyInput = host.querySelector<HTMLInputElement>(
      '[data-testid="cron-interval-every"] input',
    )!;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;

    // Backspace to empty string is allowed without trapping the user and reports invalid draft
    act(() => {
      setter.call(everyInput, "");
      everyInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(everyInput.value).toBe("");
    expect(onDraftInvalidChange).toHaveBeenLastCalledWith(true);

    // Retyping a valid value commits cleanly and clears invalid draft
    act(() => {
      setter.call(everyInput, "10");
      everyInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onCronChange).toHaveBeenCalledWith("*/10 * * * *");
    expect(onDraftInvalidChange).toHaveBeenLastCalledWith(false);

    // Server-validated L token renders notice instead of error alert
    act(() => {
      root.render(
        createElement(CronScheduleBuilder, {
          variant: "full",
          cronExpr: "0 9 L * *",
          timezone: "UTC",
          onCronChange,
        }),
      );
    });
    expect(
      host.querySelector('[data-testid="cron-server-validated-notice"]'),
    ).not.toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();

    // Invalid raw cron hides misleading "Custom cron" summary line
    act(() => {
      root.render(
        createElement(CronScheduleBuilder, {
          variant: "full",
          cronExpr: "not-a-cron",
          timezone: "UTC",
          onCronChange,
        }),
      );
    });
    expect(host.querySelector('[data-testid="cron-summary"]')).toBeNull();

    // Sole remaining weekday in Weekly mode exposes aria-disabled
    act(() => {
      root.render(
        createElement(CronScheduleBuilder, {
          variant: "full",
          cronExpr: "0 9 * * 1",
          timezone: "UTC",
          onCronChange,
        }),
      );
    });
    const lastDayBtn = host.querySelector('[data-testid="cron-day-1"]');

    expect(lastDayBtn?.getAttribute("aria-disabled")).toBe("true");
    const hintId = lastDayBtn?.getAttribute("aria-describedby");

    expect(hintId).toBeTruthy();
    expect(document.getElementById(hintId!)?.textContent).toContain(
      "cron.lastDayRequiredHint",
    );
  });
});
