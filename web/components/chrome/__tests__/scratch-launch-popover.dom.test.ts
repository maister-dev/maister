// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("@/components/scratch/scratch-launcher", () => ({
  ScratchLauncher: () =>
    createElement("div", { "data-testid": "stub-launcher" }, "Stub launcher"),
}));

import { ScratchLaunchPopover } from "@/components/chrome/scratch-launch-popover";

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

describe("UIA-13 web/components/chrome/scratch-launch-popover.tsx", () => {
  it("opens via Cmd/Ctrl+K with non-transform ModalSurface, replaces raw +/✕ glyphs with Heroicons, and restores focus on Escape", () => {
    const host = mount(
      createElement(ScratchLaunchPopover, {
        hint: "Quick start",
        label: "New scratch",
        title: "Launch scratch session",
        variant: "primary",
      }),
    );

    const trigger = host.querySelector<HTMLButtonElement>("button")!;

    expect(trigger.textContent).not.toContain("+");
    expect(trigger.querySelector('svg[aria-hidden="true"]')).not.toBeNull();

    act(() => {
      trigger.focus();
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          key: "k",
          metaKey: true,
        }),
      );
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');

    expect(dialog).not.toBeNull();
    expect(dialog!.getAttribute("aria-modal")).toBe("true");
    expect(dialog!.textContent).not.toContain("✕");

    const container = document.querySelector<HTMLElement>(
      '[data-slot="modal-container"]',
    );

    expect(container).not.toBeNull();
    expect(container!.className).toContain("animate-none");
    expect(container!.className).toContain("!will-change-auto");

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("suppresses Cmd/Ctrl+K when focused in an input or when another aria-modal dialog is already open", () => {
    const host = mount(
      createElement(
        "div",
        null,
        createElement("input", { "data-testid": "text-input", type: "text" }),
        createElement(ScratchLaunchPopover, {
          label: "New scratch",
          title: "Launch scratch session",
          variant: "primary",
        }),
      ),
    );

    const input = host.querySelector<HTMLInputElement>(
      '[data-testid="text-input"]',
    )!;

    act(() => {
      input.focus();
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          ctrlKey: true,
          key: "k",
        }),
      );
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    const otherModal = document.createElement("div");

    otherModal.setAttribute("aria-modal", "true");
    document.body.append(otherModal);

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          key: "k",
          metaKey: true,
        }),
      );
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
