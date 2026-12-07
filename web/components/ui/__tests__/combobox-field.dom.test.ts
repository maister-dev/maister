// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ComboBoxField,
  type ComboBoxFieldItem,
} from "@/components/ui/combobox-field";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ITEMS: readonly ComboBoxFieldItem[] = [
  { id: "UTC", textValue: "UTC (UTC+0)" },
  { id: "Europe/Berlin", textValue: "Europe/Berlin (UTC+1)" },
];

describe("ComboBoxField", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("associates <Label> with <Input> even when a custom id prop is supplied", () => {
    act(() => {
      root.render(
        createElement(ComboBoxField, {
          id: "tz-custom-id",
          label: "Timezone",
          emptyLabel: "No matches",
          items: ITEMS,
          selectedKey: "UTC",
          inputValue: "UTC",
          onInputChange: vi.fn(),
          onSelectionChange: vi.fn(),
          renderItem: (item) => item.textValue,
        }),
      );
    });

    const label = container.querySelector("label");
    const input = container.querySelector<HTMLInputElement>("input[type='text'], input:not([type='hidden'])");

    expect(label).not.toBeNull();
    expect(input).not.toBeNull();
    expect(label?.getAttribute("for")).toBe(input?.id);
  });

  it("renders errorMessage with role=alert and wires aria-describedby", () => {
    act(() => {
      root.render(
        createElement(ComboBoxField, {
          label: "Timezone",
          emptyLabel: "No matches",
          errorMessage: "Select a valid timezone",
          items: ITEMS,
          selectedKey: null,
          inputValue: "Mars/Olympus",
          onInputChange: vi.fn(),
          onSelectionChange: vi.fn(),
          renderItem: (item) => item.textValue,
        }),
      );
    });

    const alert = container.querySelector('[role="alert"]');
    const input = container.querySelector<HTMLInputElement>("input:not([type='hidden'])");

    expect(alert?.textContent).toBe("Select a valid timezone");
    expect(alert?.id).toBeTruthy();
    expect(input?.getAttribute("aria-describedby")).toBe(alert?.id);
  });

  it("distinguishes readOnly (hidden input stays submittable, keyboard popup blocked) from disabled", () => {
    const onInputChange = vi.fn();
    const onSelectionChange = vi.fn();
    const onOpenChange = vi.fn();

    act(() => {
      root.render(
        createElement(ComboBoxField, {
          label: "Timezone",
          emptyLabel: "No matches",
          items: ITEMS,
          selectedKey: "UTC",
          inputValue: "UTC",
          readOnly: true,
          hiddenInputName: "timezone",
          hiddenInputValue: "UTC",
          onInputChange,
          onSelectionChange,
          onOpenChange,
          renderItem: (item) => item.textValue,
        }),
      );
    });

    const hidden = container.querySelector<HTMLInputElement>(
      'input[type="hidden"][name="timezone"]',
    );
    const input = container.querySelector<HTMLInputElement>("input:not([type='hidden'])");

    expect(hidden?.disabled).toBe(false);
    expect(hidden?.value).toBe("UTC");
    expect(input?.readOnly).toBe(true);

    act(() => {
      input?.focus();
      input?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
    });

    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(onInputChange).not.toHaveBeenCalled();
    expect(onSelectionChange).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(true);

    act(() => {
      root.render(
        createElement(ComboBoxField, {
          label: "Timezone",
          emptyLabel: "No matches",
          items: ITEMS,
          selectedKey: "UTC",
          inputValue: "UTC",
          disabled: true,
          hiddenInputName: "timezone",
          hiddenInputValue: "UTC",
          onInputChange,
          onSelectionChange,
          renderItem: (item) => item.textValue,
        }),
      );
    });

    expect(
      container.querySelector<HTMLInputElement>('input[type="hidden"][name="timezone"]')
        ?.disabled,
    ).toBe(true);
  });

  it("renders emptyLabel when opened with no matching items", () => {
    act(() => {
      root.render(
        createElement(ComboBoxField, {
          label: "Timezone",
          emptyLabel: "No matching timezones",
          items: [],
          selectedKey: null,
          inputValue: "zzzz",
          onInputChange: vi.fn(),
          onSelectionChange: vi.fn(),
          renderItem: (item) => item.textValue,
        }),
      );
    });

    const input = container.querySelector<HTMLInputElement>(
      "input:not([type='hidden'])",
    );

    act(() => {
      input?.focus();
    });

    expect(document.body.textContent).toContain("No matching timezones");
  });
});
