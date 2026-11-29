// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}));

import { FilterBar } from "@/components/filters/filter-bar";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function mount(element: React.ReactElement): {
  host: HTMLElement;
  rerender: (next: React.ReactElement) => void;
} {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  act(() => root.render(element));

  return {
    host,
    rerender: (next) => act(() => root.render(next)),
  };
}

describe("UIA-09 web/components/filters/filter-bar.tsx", () => {
  it("exposes aria-busy and polite status indicator when pending and hides ClearFiltersButton when inactive", () => {
    const onClear = vi.fn();
    const { host, rerender } = mount(
      createElement(
        FilterBar,
        {
          ariaLabel: "Filter users",
          hasActiveFilters: false,
          isPending: false,
          onClear,
        },
        createElement("span", null, "Controls"),
      ),
    );

    const region = host.querySelector<HTMLElement>(
      '[aria-label="Filter users"]',
    )!;
    const status = host.querySelector<HTMLElement>('[role="status"]')!;

    expect(region.getAttribute("aria-busy")).toBe("false");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.textContent).toBe("");
    expect(host.querySelector("button")).toBeNull();

    rerender(
      createElement(
        FilterBar,
        {
          ariaLabel: "Filter users",
          hasActiveFilters: true,
          isPending: true,
          onClear,
        },
        createElement("span", null, "Controls"),
      ),
    );

    expect(region.getAttribute("aria-busy")).toBe("true");
    expect(status.textContent).toContain("common.filtering");

    const clearBtn = host.querySelector<HTMLButtonElement>("button");

    expect(clearBtn).not.toBeNull();
    act(() => {
      clearBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});
