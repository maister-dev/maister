// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

import { TimezoneCombobox } from "@/components/schedules/timezone-combobox";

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

describe("TimezoneCombobox", () => {
  it("renders selected timezone, filters by search query, calls onChange, and syncs hidden input name", () => {
    const onChange = vi.fn();
    const host = mount(
      createElement(TimezoneCombobox, {
        value: "Europe/Moscow",
        onChange,
        name: "timezone",
        browserTimezone: "Europe/Berlin",
      }),
    );

    const hidden = host.querySelector<HTMLInputElement>(
      'input[type="hidden"][name="timezone"]',
    );

    expect(hidden?.value).toBe("Europe/Moscow");

    const input = host.querySelector<HTMLInputElement>(
      'input[role="combobox"]',
    );

    expect(input).not.toBeNull();
    expect(input?.value).toContain("Europe/Moscow");

    // Open dropdown & filter for New York
    const setValue = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!;

    act(() => {
      input!.focus();
      setValue.call(input!, "new york");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const options = [...document.querySelectorAll('[role="option"]')];
    const nyOption = options.find((el) =>
      el.textContent?.includes("America/New_York"),
    );

    expect(nyOption).toBeDefined();
    act(() => {
      (nyOption as HTMLElement).click();
    });
    expect(onChange).toHaveBeenCalledWith("America/New_York");
  });

  it("blocks keyboard popup and user edits under readOnly while keeping hidden input submittable", () => {
    const onChange = vi.fn();
    const host = mount(
      createElement(TimezoneCombobox, {
        value: "UTC",
        name: "timezone",
        onChange,
        readOnly: true,
      }),
    );

    const input = host.querySelector<HTMLInputElement>(
      'input[role="combobox"]',
    );
    const hidden = host.querySelector<HTMLInputElement>(
      'input[type="hidden"][name="timezone"]',
    );

    expect(input?.readOnly).toBe(true);
    expect(hidden?.disabled).toBe(false);
    expect(hidden?.value).toBe("UTC");

    act(() => {
      input?.focus();
      input?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
      input?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          altKey: true,
          bubbles: true,
        }),
      );
    });

    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });
});
