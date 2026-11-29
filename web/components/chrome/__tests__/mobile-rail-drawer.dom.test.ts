// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let mockPathname = "/";

vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}));

vi.mock("@/components/chrome/left-rail-nav", () => ({
  LeftRailNav: () =>
    createElement("nav", { "data-testid": "stub-rail-nav" }, "Stub rail"),
}));

import { MobileRailDrawer } from "@/components/chrome/mobile-rail-drawer";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

beforeEach(() => {
  mockPathname = "/";
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function renderDrawer(
  props?: Partial<Parameters<typeof MobileRailDrawer>[0]>,
): {
  host: HTMLElement;
  rerender: () => void;
} {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  const fullProps: Parameters<typeof MobileRailDrawer>[0] = {
    ariaLabel: "Navigation",
    closeLabel: "Close navigation",
    comingSoon: "Coming soon",
    openLabel: "Open navigation",
    sections: [],
    ...props,
  };

  act(() => root.render(createElement(MobileRailDrawer, fullProps)));

  return {
    host,
    rerender: () =>
      act(() => root.render(createElement(MobileRailDrawer, fullProps))),
  };
}

describe("UIA-13 web/components/chrome/mobile-rail-drawer.tsx", () => {
  it("stays unmounted when closed, opens via toggle with ModalSurface, restores focus on Escape, and closes on pathname change", () => {
    const { host, rerender } = renderDrawer();
    const toggle = host.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-rail-toggle"]',
    )!;

    expect(toggle).not.toBeNull();
    expect(
      document.querySelector('[data-testid="mobile-rail-drawer"]'),
    ).toBeNull();
    expect(document.querySelector('[data-testid="stub-rail-nav"]')).toBeNull();

    act(() => {
      toggle.focus();
      toggle.click();
    });

    const drawer = document.querySelector<HTMLElement>(
      '[data-testid="mobile-rail-drawer"]',
    );

    expect(drawer).not.toBeNull();
    expect(
      document.querySelector('[role="dialog"]')?.getAttribute("aria-modal"),
    ).toBe("true");
    expect(
      document.querySelector('[data-slot="modal-backdrop"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="stub-rail-nav"]'),
    ).not.toBeNull();

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });

    expect(
      document.querySelector('[data-testid="mobile-rail-drawer"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(toggle);

    // Re-open and navigate to another pathname -> auto-closes
    act(() => {
      toggle.click();
    });
    expect(
      document.querySelector('[data-testid="mobile-rail-drawer"]'),
    ).not.toBeNull();

    mockPathname = "/projects";
    rerender();
    expect(
      document.querySelector('[data-testid="mobile-rail-drawer"]'),
    ).toBeNull();
  });
});
