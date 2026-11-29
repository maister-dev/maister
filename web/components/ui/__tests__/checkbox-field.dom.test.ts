// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CheckboxField, SwitchField } from "@/components/ui/checkbox-field";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function mount(element: React.ReactElement): HTMLElement {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  act(() => root.render(element));

  return host;
}

describe("UIA-07 web/components/ui/checkbox-field.tsx", () => {
  it("renders CheckboxField with an accessible input (display !== none), toggles on click, and honors name/value/indeterminate/disabled", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const onChange = vi.fn();

    function Harness() {
      const [selected, setSelected] = useState(false);

      return createElement(
        "div",
        null,
        createElement(
          CheckboxField,
          {
            isSelected: selected,
            name: "remember",
            value: "1",
            onChange: (next) => {
              onChange(next);
              setSelected(next);
            },
          },
          "Keep me signed in",
        ),
        createElement(
          CheckboxField,
          {
            isDisabled: true,
            isIndeterminate: true,
          },
          "Partial selection",
        ),
      );
    }

    const host = mount(createElement(Harness));
    const checkboxes = [
      ...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ];

    expect(checkboxes).toHaveLength(2);

    const primary = checkboxes[0]!;
    const partial = checkboxes[1]!;

    expect(getComputedStyle(primary).display).not.toBe("none");
    expect(primary.className).not.toContain("hidden");
    expect(primary.name).toBe("remember");
    expect(primary.value).toBe("1");
    expect(primary.checked).toBe(false);

    act(() => {
      primary.click();
    });
    expect(primary.checked).toBe(true);
    expect(onChange).toHaveBeenCalledWith(true);

    expect(partial.disabled).toBe(true);
    expect(partial.indeterminate).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("renders SwitchField with role='switch' via Switch.Content and updates data-selected on toggle", () => {
    const onChange = vi.fn();

    function Harness() {
      const [enabled, setEnabled] = useState(false);

      return createElement(
        SwitchField,
        {
          isSelected: enabled,
          testId: "auto-promotion-master",
          onChange: (next) => {
            onChange(next);
            setEnabled(next);
          },
        },
        "Master switch",
      );
    }

    const host = mount(createElement(Harness));
    const switchInput = host.querySelector<HTMLInputElement>(
      'input[role="switch"]',
    );

    expect(switchInput).not.toBeNull();
    expect(getComputedStyle(switchInput!).display).not.toBe("none");
    expect(switchInput!.checked).toBe(false);

    act(() => {
      switchInput!.click();
    });

    expect(switchInput!.checked).toBe(true);
    expect(onChange).toHaveBeenCalledWith(true);
    const rootEl = host.querySelector('[data-testid="auto-promotion-master"]');

    expect(rootEl).not.toBeNull();
    expect(
      rootEl!.getAttribute("data-selected") === "true" ||
        rootEl!.querySelector('[data-selected="true"]') !== null,
    ).toBe(true);
  });

  it("eliminates peer hidden checkboxes in auth-card.tsx and fixes Switch in auto-promotion-settings-control.tsx", async () => {
    const webRoot = process.cwd();
    const [authSrc, autoPromoSrc] = await Promise.all([
      readFile(join(webRoot, "components/auth/auth-card.tsx"), "utf8"),
      readFile(
        join(
          webRoot,
          "components/board/panels/auto-promotion-settings-control.tsx",
        ),
        "utf8",
      ),
    ]);

    expect(authSrc).not.toContain("peer hidden");
    expect(autoPromoSrc).toContain("SwitchField");
  });
});
