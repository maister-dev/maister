import { describe, expect, it } from "vitest";

import {
  buildFilterUrl,
  hasActiveFilters,
  mergeFilterPatch,
  parseUrlFilters,
} from "@/components/filters/url-filter-state";

const DEFAULTS: Record<"q" | "role" | "status", string> = {
  q: "",
  role: "all",
  status: "all",
};

describe("UIA-09 web/components/filters/url-filter-state.ts", () => {
  it("parses known filter keys and falls back to defaults for missing keys", () => {
    const params = new URLSearchParams("q=alice&role=admin&page=3&tab=users");

    expect(parseUrlFilters(params, DEFAULTS)).toEqual({
      q: "alice",
      role: "admin",
      status: "all",
    });
  });

  it("strips defaults and whitespace-only values, deletes page/cursor, preserves preserveParams, and avoids stray '?'", () => {
    const current = new URLSearchParams(
      "tab=settings&project=demo&page=4&cursor=abc&role=admin&q=old",
    );

    expect(
      buildFilterUrl(
        "/admin/users",
        { q: "   ", role: "all", status: "active" },
        {
          currentSearchParams: current,
          defaults: DEFAULTS,
          preserveParams: ["tab", "project"],
        },
      ),
    ).toBe("/admin/users?project=demo&status=active&tab=settings");

    // All filters back to defaults and no preserved params -> bare pathname, no stray '?'
    expect(
      buildFilterUrl(
        "/admin/users",
        { q: "", role: "all", status: "all" },
        {
          currentSearchParams: new URLSearchParams(
            "page=2&cursor=xyz&role=admin",
          ),
          defaults: DEFAULTS,
        },
      ),
    ).toBe("/admin/users");
  });

  it("detects active filters ignoring pure whitespace for empty-default fields", () => {
    expect(
      hasActiveFilters({ q: "", role: "all", status: "all" }, DEFAULTS),
    ).toBe(false);
    expect(
      hasActiveFilters({ q: "   ", role: "all", status: "all" }, DEFAULTS),
    ).toBe(false);
    expect(
      hasActiveFilters({ q: "foo", role: "all", status: "all" }, DEFAULTS),
    ).toBe(true);
    expect(
      hasActiveFilters({ q: "", role: "admin", status: "all" }, DEFAULTS),
    ).toBe(true);
  });

  it("composes patches without dropping earlier keys", () => {
    const p1 = mergeFilterPatch(DEFAULTS, { role: "admin" });
    const p2 = mergeFilterPatch(p1, { status: "active" });

    expect(p2).toEqual({
      q: "",
      role: "admin",
      status: "active",
    });
  });

  it("round-trips a non-empty default explicitly cleared to '' (URL, parse and active state agree)", () => {
    const cleared = { q: "", role: "", status: "all" };
    const url = buildFilterUrl("/admin/users", cleared, { defaults: DEFAULTS });

    // `role` defaults to "all", so an empty selection is a real filter value.
    expect(url).toBe("/admin/users?role=");
    const parsed = parseUrlFilters(
      new URLSearchParams(url.split("?")[1]),
      DEFAULTS,
    );

    expect(parsed).toEqual(cleared);
    expect(hasActiveFilters(parsed, DEFAULTS)).toBe(true);
  });

  it("never serializes a filter key listed in custom resetParams", () => {
    expect(
      buildFilterUrl(
        "/runs",
        { q: "x", role: "admin", status: "all" },
        { defaults: DEFAULTS, resetParams: ["role"] },
      ),
    ).toBe("/runs?q=x");
  });

  it("keeps a repeated sibling continuation when changing another stream", () => {
    const current = new URLSearchParams(
      "tagCursor=one&tagCursor=two&searchCursor=old&locationId=vault",
    );
    const url = buildFilterUrl(
      "/knowledge/memory",
      { q: "new" },
      {
        currentSearchParams: current,
        defaults: { q: "" },
        preserveParams: ["tagCursor", "locationId"],
        resetParams: ["searchCursor"],
      },
    );

    expect(
      new URL(url, "http://localhost").searchParams.getAll("tagCursor"),
    ).toEqual(["one", "two"]);
  });

  it("ignores preserveParams that collide with filter keys or reset params", () => {
    const current = new URLSearchParams("role=stale&offset=40&tab=users");

    expect(
      buildFilterUrl(
        "/admin/users",
        { q: "", role: "all", status: "all" },
        {
          currentSearchParams: current,
          defaults: DEFAULTS,
          preserveParams: ["role", "offset", "tab"],
          resetParams: ["offset"],
        },
      ),
    ).toBe("/admin/users?tab=users");
  });
});
