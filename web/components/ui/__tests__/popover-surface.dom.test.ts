// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Button } from "@/components/ui/button";
import { PopoverSurface } from "@/components/ui/popover-surface";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("PopoverSurface", () => {
  it.each([
    ["top-nav", "z-[60]!"],
    ["rail", "z-[130]!"],
  ] as const)(
    "opens the %s dialog above its trigger and restores focus on Escape",
    async (layer, layerClass) => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const host = document.createElement("div");

      document.body.append(host);

      const root = createRoot(host);

      roots.push(root);
      act(() =>
        root.render(
          createElement(
            PopoverSurface,
            {
              ariaLabel: "Actions",
              layer,
              trigger: createElement(Button, null, "Open actions"),
            },
            createElement("a", { href: "/account" }, "Account"),
          ),
        ),
      );

      const trigger = host.querySelector("button")!;

      act(() => trigger.focus());
      await act(async () => trigger.click());

      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

      expect(dialog?.getAttribute("aria-label")).toBe("Actions");
      expect(dialog.closest(".popover")?.classList.contains(layerClass)).toBe(
        true,
      );
      expect(host.contains(dialog)).toBe(false);

      const inner = dialog.querySelector("a")!;

      act(() => inner.focus());
      expect(document.activeElement).toBe(inner);
      expect(document.activeElement).not.toBe(trigger);
      await act(async () =>
        inner.dispatchEvent(
          new KeyboardEvent("keydown", {
            bubbles: true,
            key: "Escape",
          }),
        ),
      );
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      await act(async () => {
        await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
      });
      expect(errorSpy).not.toHaveBeenCalled();
    },
  );
});
