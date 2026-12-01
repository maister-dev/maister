// @vitest-environment jsdom

import type { ReactElement } from "react";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

// next-intl returns a stable translator per namespace; a fresh function every
// render would hide identity-dependent bugs.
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

import { FilterBar } from "@/components/filters/filter-bar";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

type BarProps = Parameters<typeof FilterBar>[0];

function bar(props: BarProps): ReactElement {
  return createElement(
    FilterBar,
    { ariaLabel: "Filter users", ...props },
    createElement("span", null, "Controls"),
  );
}

function mount(element: ReactElement): {
  host: HTMLElement;
  rerender: (next: ReactElement) => void;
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

function region(host: HTMLElement): HTMLElement {
  return host.querySelector<HTMLElement>('[aria-label="Filter users"]')!;
}

function status(host: HTMLElement): HTMLElement {
  return host.querySelector<HTMLElement>('[role="status"]')!;
}

describe("UIA-09 web/components/filters/filter-bar.tsx", () => {
  it("pending state is announced independently of the active state", () => {
    const { host, rerender } = mount(bar({ isPending: false }));

    expect(region(host).getAttribute("aria-busy")).toBe("false");
    expect(status(host).getAttribute("aria-live")).toBe("polite");
    expect(status(host).textContent).toBe("");

    // Pending with no active filters (e.g. the user just cleared them).
    rerender(bar({ hasActiveFilters: false, isPending: true }));
    expect(region(host).getAttribute("aria-busy")).toBe("true");
    expect(status(host).textContent).toBe("common.filtering");
    expect(status(host).classList.contains("sr-only")).toBe(false);
    expect(host.querySelector("button")).toBeNull();
  });

  it("a custom pendingLabel replaces the default announcement", () => {
    const { host } = mount(
      bar({ isPending: true, pendingLabel: "Updating runs…" }),
    );

    expect(status(host).textContent).toBe("Updating runs…");
  });

  it("active filters render a clear button wired to onClear, without pending", () => {
    const onClear = vi.fn();
    const { host } = mount(
      bar({ hasActiveFilters: true, isPending: false, onClear }),
    );
    const clear = host.querySelector<HTMLButtonElement>("button")!;

    expect(region(host).getAttribute("aria-busy")).toBe("false");
    expect(clear.textContent).toContain("common.clearFilters");
    act(() => {
      clear.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("clearHref renders the clear affordance as a link", () => {
    const { host } = mount(
      bar({ clearHref: "/admin/users", hasActiveFilters: true }),
    );

    expect(host.querySelector("button")).toBeNull();
    expect(host.querySelector("a")?.getAttribute("href")).toBe("/admin/users");
  });

  it("omits the trailing slot entirely when inactive and no trailing content exists", () => {
    const { host } = mount(bar({ hasActiveFilters: false }));

    // Only the controls wrapper and the sr-only status remain.
    expect(region(host).children).toHaveLength(2);
  });

  it("keeps trailing content visible while inactive, without a clear button", () => {
    const { host } = mount(
      bar({
        hasActiveFilters: false,
        trailing: createElement("span", { "data-testid": "count" }, "12"),
      }),
    );

    expect(host.querySelector('[data-testid="count"]')?.textContent).toBe("12");
    expect(host.querySelector("button")).toBeNull();
  });
});
