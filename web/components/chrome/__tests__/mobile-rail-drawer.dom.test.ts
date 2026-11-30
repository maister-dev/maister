// @vitest-environment jsdom

import type { LeftRailNavSection } from "@/components/chrome/left-rail-nav";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let mockPathname = "/";
const railCalls: Array<{ ariaLabel: string; sectionIds: string[] }> = [];

vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}));

vi.mock("@/components/chrome/left-rail-nav", () => ({
  LeftRailNav: (props: {
    ariaLabel: string;
    sections: readonly LeftRailNavSection[];
  }) => {
    railCalls.push({
      ariaLabel: props.ariaLabel,
      sectionIds: props.sections.map(({ id }) => id),
    });

    return createElement(
      "nav",
      { "aria-label": props.ariaLabel, "data-testid": "stub-rail-nav" },
      "Stub rail",
    );
  },
}));

import { MobileRailDrawer } from "@/components/chrome/mobile-rail-drawer";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const SECTIONS = ["inbox", "activity", "flows", "settings"].map(
  (id) => ({ id }) as unknown as LeftRailNavSection,
);

beforeEach(() => {
  mockPathname = "/";
  railCalls.length = 0;
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  document.body.style.overflow = "";
});

function renderDrawer(
  props?: Partial<Parameters<typeof MobileRailDrawer>[0]>,
): { host: HTMLElement; rerender: () => void } {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  const fullProps: Parameters<typeof MobileRailDrawer>[0] = {
    ariaLabel: "Navigation",
    closeLabel: "Close navigation",
    comingSoon: "Coming soon",
    openLabel: "Open navigation",
    sections: SECTIONS,
    ...props,
  };

  act(() => root.render(createElement(MobileRailDrawer, fullProps)));

  return {
    host,
    rerender: () =>
      act(() => root.render(createElement(MobileRailDrawer, fullProps))),
  };
}

function toggleOf(host: HTMLElement): HTMLButtonElement {
  return host.querySelector<HTMLButtonElement>(
    '[data-testid="mobile-rail-toggle"]',
  )!;
}

function drawer(): HTMLElement | null {
  return document.querySelector('[data-testid="mobile-rail-drawer"]');
}

describe("UIA-13 web/components/chrome/mobile-rail-drawer.tsx", () => {
  it("stays unmounted while closed and exposes the open state on the toggle", () => {
    const { host } = renderDrawer();
    const toggle = toggleOf(host);

    expect(drawer()).toBeNull();
    expect(railCalls).toHaveLength(0);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe("Open navigation");

    act(() => toggle.click());

    expect(drawer()?.getAttribute("aria-modal")).toBe("true");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("Close navigation");
  });

  it("closes on Escape, restores focus to the toggle and releases the scroll lock", () => {
    const { host } = renderDrawer();
    const toggle = toggleOf(host);

    act(() => {
      toggle.focus();
      toggle.click();
    });
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });

    expect(drawer()).toBeNull();
    expect(document.activeElement).toBe(toggle);
    expect(document.body.style.overflow).not.toBe("hidden");
  });

  it("closes itself when the pathname changes", () => {
    const { host, rerender } = renderDrawer();

    act(() => toggleOf(host).click());
    expect(drawer()).not.toBeNull();

    mockPathname = "/projects";
    rerender();
    expect(drawer()).toBeNull();
  });

  it("engineering mode forwards every section to one rail and renders activity", () => {
    const { host } = renderDrawer({
      activity: createElement("div", { "data-testid": "activity-block" }),
      workspacePreference: "engineering",
    });

    act(() => toggleOf(host).click());

    expect(railCalls.at(-1)).toEqual({
      ariaLabel: "Navigation",
      sectionIds: ["inbox", "activity", "flows", "settings"],
    });
    expect(
      document.querySelectorAll('[data-testid="stub-rail-nav"]'),
    ).toHaveLength(1);
    expect(
      document.querySelector('[data-testid="activity-block"]'),
    ).not.toBeNull();
  });

  it("product mode keeps only Inbox, Activity, and project navigation without engineering sections", () => {
    mockPathname = "/product";
    const { host } = renderDrawer({
      activity: createElement("div", { "data-testid": "activity-block" }),
      projectNavigation: createElement("div", { "data-testid": "projects" }),
      workspacePreference: "product",
    });

    act(() => toggleOf(host).click());

    expect(document.querySelector('[data-testid="projects"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="activity-block"]')).toBeNull();
    expect(
      document.querySelectorAll('[data-testid="stub-rail-nav"]'),
    ).toHaveLength(1);
    expect(railCalls).toEqual([
      { ariaLabel: "Navigation", sectionIds: ["inbox", "activity"] },
    ]);
  });
});
