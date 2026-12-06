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

import { OneTimeScheduleFields } from "@/components/schedules/one-time-schedule-fields";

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

describe("OneTimeScheduleFields", () => {
  it("hides DST disambiguation for unambiguous times and shows UTC preview + 60s tick note", () => {
    const onLocalTimeChange = vi.fn();
    const host = mount(
      createElement(OneTimeScheduleFields, {
        scheduledLocalTime: "2026-06-15T09:30",
        timezone: "Europe/Moscow",
        disambiguation: "later",
        onLocalTimeChange,
        onTimezoneChange: vi.fn(),
        onDisambiguationChange: vi.fn(),
      }),
    );

    expect(
      host.querySelector('[data-testid="one-time-dst-selector"]'),
    ).toBeNull();
    expect(
      host.querySelector('[data-testid="one-time-utc-preview"]')?.textContent,
    ).toContain("2026-06-15T06:30:00.000Z");
    expect(
      host.querySelector('[data-testid="one-time-tick-note"]'),
    ).not.toBeNull();

    // Quick chip updates local time
    const chip = host.querySelector<HTMLButtonElement>(
      '[data-testid="one-time-chip-plus1h"]',
    );

    expect(chip).not.toBeNull();
    act(() => {
      chip!.click();
    });
    expect(onLocalTimeChange).toHaveBeenCalledWith(
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
    );
  });

  it("renders conditional DST disambiguation selector with both offsets ONLY when ambiguous", () => {
    const onDisambiguationChange = vi.fn();
    const host = mount(
      createElement(OneTimeScheduleFields, {
        scheduledLocalTime: "2026-10-25T02:30",
        timezone: "Europe/Berlin",
        disambiguation: "later",
        onLocalTimeChange: vi.fn(),
        onTimezoneChange: vi.fn(),
        onDisambiguationChange,
      }),
    );

    const dst = host.querySelector('[data-testid="one-time-dst-selector"]');

    expect(dst).not.toBeNull();
    expect(dst?.textContent).toContain("2026-10-25T00:30:00.000Z");
    expect(dst?.textContent).toContain("2026-10-25T01:30:00.000Z");

    const earlierRadio = host.querySelector<HTMLInputElement>(
      'input[type="radio"][value="earlier"]',
    );

    expect(earlierRadio).not.toBeNull();
    act(() => {
      earlierRadio!.click();
    });
    expect(onDisambiguationChange).toHaveBeenCalledWith("earlier");
  });

  it("shows nonexistent spring-forward alert for invalid local wall time", () => {
    const host = mount(
      createElement(OneTimeScheduleFields, {
        scheduledLocalTime: "2026-03-29T02:30",
        timezone: "Europe/Berlin",
        disambiguation: "later",
        onLocalTimeChange: vi.fn(),
        onTimezoneChange: vi.fn(),
        onDisambiguationChange: vi.fn(),
      }),
    );

    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(
      host.querySelector('[data-testid="one-time-dst-selector"]'),
    ).toBeNull();
  });
});
