// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const replaceMock = vi.fn();
let currentPathname = "/admin/users";
let currentQuery = "";
// Next returns a stable router and a stable params object per URL; fresh
// objects every render would mask (or fake) dependency-identity bugs.
const routerMock = { replace: replaceMock };
const paramsCache = new Map<string, URLSearchParams>();

vi.mock("next/navigation", () => ({
  usePathname: () => currentPathname,
  useRouter: () => routerMock,
  useSearchParams: () => {
    let params = paramsCache.get(currentQuery);

    if (!params) {
      params = new URLSearchParams(currentQuery);
      paramsCache.set(currentQuery, params);
    }

    return params;
  },
}));

import { useUrlFilters } from "@/components/filters/use-url-filters";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const DEFAULTS = {
  q: "",
  role: "all",
  status: "all",
};

type Handle = ReturnType<typeof useUrlFilters<typeof DEFAULTS>>;

const roots: Root[] = [];
const captured: { current: Handle | null } = { current: null };

function Harness({ preserveParams }: { preserveParams?: readonly string[] }) {
  const handle = useUrlFilters({
    defaults: DEFAULTS,
    preserveParams,
  });

  useLayoutEffect(() => {
    captured.current = handle;
  }, [handle]);

  return null;
}

function mount(preserveParams?: readonly string[]): {
  rerender: () => void;
  unmount: () => void;
} {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  roots.push(root);
  act(() => root.render(createElement(Harness, { preserveParams })));

  return {
    rerender: () =>
      act(() => root.render(createElement(Harness, { preserveParams }))),
    unmount: () => {
      roots.splice(roots.indexOf(root), 1);
      act(() => root.unmount());
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  replaceMock.mockReset();
  currentPathname = "/admin/users";
  currentQuery = "";
  captured.current = null;
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("UIA-09 web/components/filters/use-url-filters.ts", () => {
  it("commits discrete filter immediately with scroll:false, strips page/cursor, and preserves preserveParams", () => {
    currentQuery = "tab=users&page=3&cursor=c1";
    mount(["tab"]);

    act(() => {
      captured.current!.setFilter("role", "admin");
    });

    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(replaceMock).toHaveBeenLastCalledWith(
      "/admin/users?role=admin&tab=users",
      { scroll: false },
    );
  });

  it("composes same-tick two-commit edits atomically via pendingRef", () => {
    mount();

    act(() => {
      captured.current!.setFilter("role", "admin");
      captured.current!.setFilter("status", "active");
    });

    expect(replaceMock).toHaveBeenCalledTimes(2);
    expect(replaceMock).toHaveBeenLastCalledWith(
      "/admin/users?role=admin&status=active",
      { scroll: false },
    );
  });

  it("folds pending debounced text atomically into a mid-debounce discrete change and cancels the stale timer", () => {
    mount();

    act(() => {
      captured.current!.setTextFilter("q", "alice");
    });
    expect(replaceMock).not.toHaveBeenCalled();
    expect(captured.current!.values.q).toBe("alice");

    act(() => {
      vi.advanceTimersByTime(100);
      captured.current!.setFilter("role", "admin");
    });

    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(replaceMock).toHaveBeenLastCalledWith(
      "/admin/users?q=alice&role=admin",
      { scroll: false },
    );

    // Advancing past original 300ms debounce must NOT trigger a second stale navigation
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(replaceMock).toHaveBeenCalledTimes(1);
  });

  it("clearFilters cancels armed debounce timer, clears draft synchronously, and keeps preserveParams", () => {
    currentQuery = "tab=users&role=admin&page=2";
    mount(["tab"]);

    act(() => {
      captured.current!.setTextFilter("q", "draft");
    });
    expect(captured.current!.values.q).toBe("draft");

    act(() => {
      captured.current!.clearFilters();
    });

    expect(captured.current!.values).toEqual({
      q: "",
      role: "all",
      status: "all",
    });
    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(replaceMock).toHaveBeenLastCalledWith("/admin/users?tab=users", {
      scroll: false,
    });

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(replaceMock).toHaveBeenCalledTimes(1);
  });

  it("cancels pending debounce timer on unmount", () => {
    const { unmount } = mount();

    act(() => {
      captured.current!.setTextFilter("q", "unmounted");
    });
    unmount();

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it("reconciles back/forward URL round-trips (foo -> '' -> foo) cleanly", () => {
    currentQuery = "q=foo";
    const { rerender } = mount();

    expect(captured.current!.values.q).toBe("foo");

    currentQuery = "";
    rerender();
    expect(captured.current!.values.q).toBe("");
    expect(captured.current!.hasActiveFilters).toBe(false);

    currentQuery = "q=foo";
    rerender();
    expect(captured.current!.values.q).toBe("foo");
    expect(captured.current!.hasActiveFilters).toBe(true);
  });

  it("debounces text: nothing at 299ms, exactly one navigation at 300ms", () => {
    mount();

    act(() => {
      captured.current!.setTextFilter("q", "bob");
    });
    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(replaceMock).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(replaceMock).toHaveBeenLastCalledWith("/admin/users?q=bob", {
      scroll: false,
    });
  });

  it("restarts the debounce window on every keystroke and commits only the final text", () => {
    mount();

    for (const text of ["b", "bo", "bob"]) {
      act(() => {
        captured.current!.setTextFilter("q", text);
        vi.advanceTimersByTime(200);
      });
    }
    expect(replaceMock).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(replaceMock).toHaveBeenLastCalledWith("/admin/users?q=bob", {
      scroll: false,
    });
  });

  it("an external link landing while a debounce is armed drops the draft", () => {
    const { rerender } = mount();

    act(() => {
      captured.current!.setTextFilter("q", "typed");
    });
    currentQuery = "role=admin";
    rerender();

    expect(captured.current!.values).toEqual({
      q: "",
      role: "admin",
      status: "all",
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it("own navigation landing mid-typing keeps the draft and the timer commits both", () => {
    const { rerender } = mount();

    act(() => {
      captured.current!.setFilter("role", "admin");
    });
    expect(replaceMock).toHaveBeenLastCalledWith("/admin/users?role=admin", {
      scroll: false,
    });
    act(() => {
      captured.current!.setTextFilter("q", "bo");
    });

    currentQuery = "role=admin";
    rerender();
    expect(captured.current!.values.q).toBe("bo");
    expect(captured.current!.values.role).toBe("admin");

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(replaceMock).toHaveBeenCalledTimes(2);
    expect(replaceMock).toHaveBeenLastCalledWith(
      "/admin/users?q=bo&role=admin",
      { scroll: false },
    );
  });

  it.each(["role=viewer", "status=active"])(
    "history to %s supersedes an outstanding replacement and a newer draft",
    (query) => {
      const { rerender } = mount();

      act(() => captured.current!.setFilter("status", "active"));
      act(() => captured.current!.setTextFilter("q", "late draft"));
      currentQuery = query;
      act(() => window.dispatchEvent(new PopStateEvent("popstate")));
      rerender();
      act(() => vi.advanceTimersByTime(300));

      expect(replaceMock.mock.calls).toEqual([
        ["/admin/users?status=active", { scroll: false }],
      ]);
      expect(captured.current!.values).toEqual(
        query === "role=viewer"
          ? { q: "", role: "viewer", status: "all" }
          : { q: "", role: "all", status: "active" },
      );
    },
  );

  it("keeps the newer edit across a known intermediate replacement only", () => {
    const { rerender } = mount();

    act(() => captured.current!.setFilter("role", "admin"));
    act(() => captured.current!.setFilter("status", "active"));
    act(() => captured.current!.setTextFilter("q", "draft"));

    currentQuery = "role=admin";
    rerender();
    expect(captured.current!.values).toEqual({
      q: "draft",
      role: "admin",
      status: "active",
    });

    currentQuery = "role=viewer";
    rerender();
    act(() => vi.advanceTimersByTime(300));
    expect(replaceMock).toHaveBeenCalledTimes(2);
    expect(captured.current!.values).toEqual({
      q: "",
      role: "viewer",
      status: "all",
    });
  });

  it("a commit that resolves to the current URL clears the draft without navigating", () => {
    mount();

    act(() => {
      captured.current!.setTextFilter("q", "   ");
    });
    expect(captured.current!.values.q).toBe("   ");

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(replaceMock).not.toHaveBeenCalled();
    expect(captured.current!.values.q).toBe("");
  });

  it("C16 supersedes a still-pending navigation when Clear returns to the current URL", () => {
    mount();

    act(() => {
      captured.current!.setFilter("role", "admin");
      captured.current!.clearFilters();
    });

    expect(replaceMock.mock.calls).toEqual([
      ["/admin/users?role=admin", { scroll: false }],
      ["/admin/users", { scroll: false }],
    ]);
    expect(captured.current!.values.role).toBe("all");
  });

  it("setFilters commits a multi-key patch as one navigation", () => {
    currentQuery = "page=5";
    mount();

    act(() => {
      captured.current!.setFilters({ role: "admin", status: "active" });
    });

    expect(replaceMock).toHaveBeenCalledTimes(1);
    expect(replaceMock).toHaveBeenLastCalledWith(
      "/admin/users?role=admin&status=active",
      { scroll: false },
    );
  });
});
