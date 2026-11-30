// Unit contract for the shared Tabs segmented control (style A). Uses
// renderToStaticMarkup (no jsdom): next/link renders as <a>, buttons render with
// role/aria but no onClick — enough to pin the rendered contract for both the
// URL-driven (href) and state-driven (onSelect) modes.

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Tabs, type TabItem } from "@/components/navigation/tabs";

const LINK_ITEMS: TabItem[] = [
  { key: "a", label: "Alpha", href: "/x?tab=a" },
  { key: "b", label: "Beta", href: "/x?tab=b", count: 3 },
];

function render(props: Parameters<typeof Tabs>[0]): string {
  return renderToStaticMarkup(createElement(Tabs, props));
}

describe("Tabs", () => {
  it("UT-UIB-03 marks disabled navigation items and removes their destinations", () => {
    const html = render({
      activeKey: "a",
      disabled: true,
      items: LINK_ITEMS,
      mode: "nav",
    });

    expect(html.match(/aria-disabled="true"/g)).toHaveLength(2);
    expect(html).not.toContain("href=");
    expect(html).toContain('aria-current="page"');
  });

  it("renders a tablist with one role='tab' per item", () => {
    const html = render({ items: LINK_ITEMS, activeKey: "a" });

    expect(html.split('role="tab"').length - 1).toBe(2);
    expect(html).toContain('role="tablist"');
  });

  it("renders href tabs as links", () => {
    const html = render({ items: LINK_ITEMS, activeKey: "a" });

    expect(html).toContain('href="/x?tab=a"');
    expect(html).toContain('href="/x?tab=b"');
  });

  it("marks exactly the active tab aria-selected", () => {
    const html = render({ items: LINK_ITEMS, activeKey: "b" });

    expect(html.split('aria-selected="true"').length - 1).toBe(1);
    expect(html).toMatch(
      /href="\/x\?tab=b"[^>]*aria-selected="true"|aria-selected="true"[^>]*href="\/x\?tab=b"/,
    );
  });

  it("renders the count badge inside its own tab", () => {
    const html = render({ items: LINK_ITEMS, activeKey: "a" });

    expect(html).toMatch(
      /href="\/x\?tab=b"[^>]*>Beta<span[^>]*>3<\/span><\/a>/,
    );
  });

  it("a consumer `hidden md:inline-flex` really hides the track below md (EDGE-NAV-02)", () => {
    const html = render({
      items: LINK_ITEMS,
      activeKey: "a",
      className: "hidden md:inline-flex",
    });
    const trackClasses =
      /role="tablist"[^>]*class="([^"]+)"|class="([^"]+)"[^>]*role="tablist"/
        .exec(html)!
        .slice(1)
        .find(Boolean)!
        .split(" ");

    // A bare `inline-flex` from the recipe would override `hidden` (same
    // specificity, later in the stylesheet) and overflow the 390px header.
    expect(trackClasses).toContain("hidden");
    expect(trackClasses).toContain("md:inline-flex");
    expect(trackClasses).not.toContain("inline-flex");
  });

  it("tone='sans' sets one font size, not two competing ones", () => {
    const html = render({
      items: [{ key: "a", label: "Alpha", href: "/a" }],
      activeKey: "a",
      tone: "sans",
    });
    const tabClasses = /<a[^>]*class="([^"]+)"/.exec(html)![1]!.split(" ");

    expect(tabClasses).toContain("text-[12px]");
    expect(tabClasses).not.toContain("text-[11px]");
  });

  it("renders button tabs when no href is provided", () => {
    const html = render({
      items: [
        { key: "a", label: "Alpha" },
        { key: "b", label: "Beta" },
      ],
      activeKey: "a",
      onSelect: () => {},
    });

    expect(html.split("<button").length - 1).toBe(2);
    expect(html).not.toContain("<a ");
  });

  it("passes through a per-item testId", () => {
    const html = render({
      items: [{ key: "a", label: "Alpha", href: "/x", testId: "my-tab-a" }],
      activeKey: "a",
    });

    expect(html).toContain('data-testid="my-tab-a"');
  });

  it("applies the aria-label to the tablist", () => {
    const html = render({
      items: LINK_ITEMS,
      activeKey: "a",
      ariaLabel: "Sections",
    });

    expect(html).toContain('aria-label="Sections"');
  });

  it("renders a leading icon when provided", () => {
    const html = render({
      items: [
        {
          key: "a",
          label: "Alpha",
          icon: createElement("svg", { "data-testid": "tab-icon" }),
        },
      ],
      activeKey: "a",
      onSelect: () => {},
    });

    expect(html).toContain('data-testid="tab-icon"');
  });

  it("stays RSC-safe without 'use client'", async () => {
    const src = await readFile(
      join(process.cwd(), "components/navigation/tabs.tsx"),
      "utf8",
    );

    expect(src).not.toMatch(/^\s*["']use client["']/mu);
  });

  it("supports mode='nav' with <nav>, aria-current='page', container testId, size='sm', and tone='sans'", () => {
    const html = render({
      activeKey: "projects",
      ariaLabel: "Workspace",
      items: [
        {
          href: "/",
          key: "desk",
          label: "Desk",
          prefetch: false,
          testId: "home-switch-desk",
        },
        {
          href: "/projects",
          key: "projects",
          label: "Projects",
          prefetch: false,
          testId: "home-switch-projects",
        },
      ],
      mode: "nav",
      size: "sm",
      testId: "home-switch",
      tone: "sans",
    });

    expect(html).toContain("<nav");
    expect(html).toContain('data-testid="home-switch"');
    expect(html).not.toContain('role="tablist"');
    expect(html).not.toContain('role="tab"');
    expect(html.split('aria-current="page"').length - 1).toBe(1);
    expect(html).toContain("font-sans");
  });

  it("supports mode='radio' with role='radiogroup', role='radio', and aria-checked", () => {
    const html = render({
      activeKey: "clone",
      ariaLabel: "Project source",
      items: [
        { key: "clone", label: "Clone" },
        { key: "existing", label: "Existing" },
      ],
      layout: "fill",
      mode: "radio",
      onSelect: () => {},
      tone: "sans",
    });

    expect(html).toContain('role="radiogroup"');
    expect(html.split('role="radio"').length - 1).toBe(2);
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain('aria-checked="false"');
    expect(html).not.toContain('role="tab"');
  });

  it("supports mode='group' with role='group' and aria-pressed", () => {
    const html = render({
      activeKey: "all",
      ariaLabel: "Filter kind",
      items: [
        { key: "all", label: "All" },
        { key: "agent", label: "Agent" },
      ],
      mode: "group",
      onSelect: () => {},
      size: "sm",
    });

    expect(html).toContain('role="group"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).not.toContain('role="tab"');
  });
});
