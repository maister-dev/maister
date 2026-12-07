// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
  useLocale: () => "en",
}));

import {
  isOneTimeScheduleInPast,
  isToday18PastInTimezone,
  OneTimeScheduleFields,
} from "@/components/schedules/one-time-schedule-fields";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-06-10T12:00:00.000Z"));
});

afterEach(() => {
  if (root) act(() => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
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
        scheduledLocalTime: "2027-06-15T09:30",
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
      host.querySelector('[data-testid="one-time-past-error"]'),
    ).toBeNull();
    expect(
      host.querySelector('[data-testid="one-time-utc-preview"]')?.textContent,
    ).toContain("2027-06-15T06:30:00.000Z");
    expect(
      host.querySelector('[data-testid="one-time-tick-note"]'),
    ).not.toBeNull();

    // Quick chip updates local time deterministically in Europe/Moscow (+3h from 12:00Z = 15:00 -> +1h = 16:00)
    const chip = host.querySelector<HTMLButtonElement>(
      '[data-testid="one-time-chip-plus1h"]',
    );

    expect(chip).not.toBeNull();
    act(() => {
      chip!.click();
    });
    expect(onLocalTimeChange).toHaveBeenCalledWith("2026-06-10T16:00");
  });

  it("renders conditional DST disambiguation selector with both offsets ONLY when ambiguous", () => {
    const onDisambiguationChange = vi.fn();
    const host = mount(
      createElement(OneTimeScheduleFields, {
        scheduledLocalTime: "2027-10-31T02:30",
        timezone: "Europe/Berlin",
        disambiguation: "later",
        onLocalTimeChange: vi.fn(),
        onTimezoneChange: vi.fn(),
        onDisambiguationChange,
      }),
    );

    const dst = host.querySelector('[data-testid="one-time-dst-selector"]');

    expect(dst).not.toBeNull();
    expect(dst?.textContent).toContain("2027-10-31T00:30:00.000Z");
    expect(dst?.textContent).toContain("2027-10-31T01:30:00.000Z");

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
        scheduledLocalTime: "2027-03-28T02:30",
        timezone: "Europe/Berlin",
        disambiguation: "later",
        onLocalTimeChange: vi.fn(),
        onTimezoneChange: vi.fn(),
        onDisambiguationChange: vi.fn(),
      }),
    );

    const alert = host.querySelector('[role="alert"]');

    expect(alert?.textContent).toContain("oneTime.nonexistentError");
    expect(
      host.querySelector('[data-testid="one-time-dst-selector"]'),
    ).toBeNull();
  });

  it("flips to past-time alert when wall clock crosses the selected minute without prop change", () => {
    const onAmbiguityChange = vi.fn();
    const host = mount(
      createElement(OneTimeScheduleFields, {
        scheduledLocalTime: "2026-06-10T12:01",
        timezone: "UTC",
        disambiguation: "earlier",
        onLocalTimeChange: vi.fn(),
        onTimezoneChange: vi.fn(),
        onDisambiguationChange: vi.fn(),
        onAmbiguityChange,
      }),
    );

    expect(onAmbiguityChange).toHaveBeenCalledWith(false);
    expect(host.querySelector('[data-testid="one-time-past-error"]')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(65_000);
    });
    expect(
      host.querySelector('[data-testid="one-time-past-error"]')?.textContent,
    ).toContain("oneTime.pastError");
  });

  it("shows past-time alert for historical instants and detects passed Today 18:00 chip accurately", () => {
    const host = mount(
      createElement(OneTimeScheduleFields, {
        scheduledLocalTime: "2020-01-01T10:00",
        timezone: "UTC",
        disambiguation: "earlier",
        onLocalTimeChange: vi.fn(),
        onTimezoneChange: vi.fn(),
        onDisambiguationChange: vi.fn(),
      }),
    );

    expect(
      host.querySelector('[data-testid="one-time-past-error"]')?.textContent,
    ).toContain("oneTime.pastError");
    expect(
      isOneTimeScheduleInPast(
        {
          resolvedAt: "2020-01-01T10:00:00.000Z",
          earlierAt: "2020-01-01T10:00:00.000Z",
          laterAt: "2020-01-01T10:00:00.000Z",
          isAmbiguous: false,
        },
        Date.parse("2026-12-07T00:00:00.000Z"),
      ),
    ).toBe(true);
    expect(
      isToday18PastInTimezone("UTC", new Date("2026-12-07T19:00:00.000Z")),
    ).toBe(true);
    expect(
      isToday18PastInTimezone("UTC", new Date("2026-12-07T12:00:00.000Z")),
    ).toBe(false);
  });
});
