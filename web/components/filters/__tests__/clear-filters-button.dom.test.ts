// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const translators = new Map<string, (key: string) => string>();

vi.mock("next-intl", () => ({
  useTranslations: (ns: string) => {
    let t = translators.get(ns);

    if (!t) {
      t = (key: string) => `${ns}.${key}`;
      translators.set(ns, t);
    }

    return t;
  },
}));

import { ClearFiltersButton } from "@/components/filters/clear-filters-button";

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

describe("UIA-08 web/components/filters/clear-filters-button.tsx", () => {
  it("renders null when active is false", () => {
    const host = mount(
      createElement(ClearFiltersButton, { active: false, onClear: vi.fn() }),
    );

    expect(host.innerHTML).toBe("");
  });

  it("renders a button with XMarkIcon and default common.clearFilters label when active and invokes onClear once", () => {
    const onClear = vi.fn();
    const host = mount(
      createElement(ClearFiltersButton, { active: true, onClear }),
    );

    const btn = host.querySelector<HTMLButtonElement>("button");

    expect(btn).not.toBeNull();
    expect(btn!.textContent).toContain("common.clearFilters");
    expect(btn!.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(btn!.className).toContain("rounded-md");
    expect(btn!.className).not.toContain("rounded-3xl");

    act(() => {
      btn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("renders an anchor with unified button radius when href is provided", () => {
    const host = mount(
      createElement(ClearFiltersButton, {
        active: true,
        href: "/inbox#knowledge-memory",
        label: "Reset all",
        size: "md",
      }),
    );

    const link = host.querySelector<HTMLAnchorElement>("a");

    expect(link).not.toBeNull();
    expect(link!.getAttribute("href")).toBe("/inbox#knowledge-memory");
    expect(link!.textContent).toContain("Reset all");
    expect(link!.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(link!.className).toContain("rounded-lg");
    expect(link!.className).not.toContain("rounded-3xl");
  });

  it("disabled button mode rejects clicks", () => {
    const onClear = vi.fn();
    const host = mount(
      createElement(ClearFiltersButton, {
        active: true,
        isDisabled: true,
        onClear,
      }),
    );
    const btn = host.querySelector<HTMLButtonElement>("button")!;

    expect(btn.disabled).toBe(true);
    act(() => {
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClear).not.toHaveBeenCalled();
  });

  it("disabled href mode renders no navigable link", () => {
    const host = mount(
      createElement(ClearFiltersButton, {
        active: true,
        disabled: true,
        href: "/runs",
      }),
    );
    const inert = host.querySelector<HTMLElement>('[aria-disabled="true"]');

    expect(host.querySelector("a")).toBeNull();
    expect(inert?.textContent).toContain("common.clearFilters");
    expect(inert?.className).toContain("pointer-events-none");
  });

  it("is adopted in web/components/board/evidence-graph.tsx", async () => {
    const src = await readFile(
      join(process.cwd(), "components/board/evidence-graph.tsx"),
      "utf8",
    );

    expect(src).toContain("ClearFiltersButton");
  });
});
