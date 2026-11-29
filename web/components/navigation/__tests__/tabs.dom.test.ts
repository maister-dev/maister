// @vitest-environment jsdom

// Interactive contract for state-driven Tabs (onSelect): click selection and
// WAI-ARIA roving focus for `tabs` / `radio` modes.

import type { TabsMode } from "@/components/navigation/tabs";
import type { Root } from "react-dom/client";

import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Tabs } from "@/components/navigation/tabs";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ITEMS = [
  { key: "a", label: "Alpha" },
  { key: "b", label: "Beta" },
  { key: "c", label: "Gamma" },
];

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

function mount(mode: TabsMode, onSelect = vi.fn()): HTMLButtonElement[] {
  function Harness() {
    const [active, setActive] = useState("a");

    return createElement(Tabs, {
      activeKey: active,
      items: ITEMS,
      mode,
      onSelect: (key: string) => {
        onSelect(key);
        setActive(key);
      },
    });
  }

  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  act(() => root.render(createElement(Harness)));

  return [...host.querySelectorAll<HTMLButtonElement>("button")];
}

function press(target: HTMLElement, key: string): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key }));
  });
}

describe("Tabs (interactive)", () => {
  it("disables native buttons and suppresses selection by click and arrow key", () => {
    const onSelect = vi.fn();
    const host = document.createElement("div");

    document.body.append(host);

    const root = createRoot(host);

    roots.push(root);
    act(() =>
      root.render(
        createElement(Tabs, {
          activeKey: "a",
          disabled: true,
          items: ITEMS,
          onSelect,
        }),
      ),
    );

    const buttons = [...host.querySelectorAll("button")];

    expect(buttons.every((button) => button.disabled)).toBe(true);
    act(() => buttons[1]!.click());
    press(buttons[0]!, "ArrowRight");
    expect(onSelect).not.toHaveBeenCalled();
    expect(buttons[0]!.getAttribute("aria-selected")).toBe("true");
  });

  it("click selects the item", () => {
    const onSelect = vi.fn();
    const [, beta] = mount("tabs", onSelect);

    act(() => beta!.click());

    expect(onSelect).toHaveBeenCalledWith("b");
    expect(beta!.getAttribute("aria-selected")).toBe("true");
  });

  it.each<TabsMode>(["tabs", "radio"])(
    "%s mode: only the active item is in the tab order",
    (mode) => {
      const buttons = mount(mode);

      expect(buttons.map((button) => button.tabIndex)).toEqual([0, -1, -1]);
    },
  );

  it.each<TabsMode>(["tabs", "radio"])(
    "%s mode: arrows wrap, Home/End jump, and focus follows selection",
    (mode) => {
      const onSelect = vi.fn();
      const [alpha, beta, gamma] = mount(mode, onSelect);

      act(() => alpha!.focus());
      press(alpha!, "ArrowRight");
      expect(document.activeElement).toBe(beta);
      expect(beta!.tabIndex).toBe(0);
      expect(alpha!.tabIndex).toBe(-1);

      press(beta!, "End");
      expect(document.activeElement).toBe(gamma);

      press(gamma!, "ArrowRight");
      expect(document.activeElement).toBe(alpha);

      press(alpha!, "ArrowLeft");
      expect(document.activeElement).toBe(gamma);

      press(gamma!, "Home");
      expect(document.activeElement).toBe(alpha);

      expect(onSelect.mock.calls.map(([key]) => key)).toEqual([
        "b",
        "c",
        "a",
        "c",
        "a",
      ]);
    },
  );

  it("group mode keeps every button tabbable and ignores arrows", () => {
    const onSelect = vi.fn();
    const [alpha] = mount("group", onSelect);

    expect(alpha!.hasAttribute("tabindex")).toBe(false);
    press(alpha!, "ArrowRight");
    expect(onSelect).not.toHaveBeenCalled();
  });
});
