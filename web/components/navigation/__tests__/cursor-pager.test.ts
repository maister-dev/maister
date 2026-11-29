import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { CursorPager } from "@/components/navigation/cursor-pager";

const LABELS = {
  ariaLabel: "Pagination",
  first: "First page",
  next: "Next",
  pageExpired: "This page link is no longer valid.",
  previous: "Previous",
};

function render(props: Parameters<typeof CursorPager>[0]): string {
  return renderToStaticMarkup(createElement(CursorPager, props));
}

describe("UIA-10 web/components/navigation/cursor-pager.tsx", () => {
  it("stays RSC-safe without 'use client'", async () => {
    const src = await readFile(
      join(process.cwd(), "components/navigation/cursor-pager.tsx"),
      "utf8",
    );

    expect(src).not.toMatch(/^\s*["']use client["']/mu);
  });

  it("suppresses empty <nav> when no navigation controls or pageExpired banner apply", () => {
    expect(render({ labels: LABELS })).toBe("");
  });

  it("renders First, Previous, and Next links with icons and unified radius inside <nav>", () => {
    const html = render({
      firstHref: "/specialist-assignments",
      labels: LABELS,
      nextHref: "/specialist-assignments?cursor=c2",
      prevHref: "/specialist-assignments?cursor=c0",
    });

    expect(html).toContain("<nav");
    expect(html).toContain('aria-label="Pagination"');
    expect(html).toContain('href="/specialist-assignments"');
    expect(html).toContain('href="/specialist-assignments?cursor=c0"');
    expect(html).toContain('href="/specialist-assignments?cursor=c2"');
    expect(html).toContain("First page");
    expect(html).toContain("Previous");
    expect(html).toContain("Next");
    expect(html).toContain("rounded-lg");
    expect(html).not.toContain("rounded-3xl");
    expect(html).toContain("<svg");
  });

  it("renders role='status' pageExpired recovery banner with First page link", () => {
    const html = render({
      firstHref: "/specialist-assignments?project=demo",
      labels: LABELS,
      pageExpired: true,
    });

    expect(html).toContain('role="status"');
    expect(html).toContain(LABELS.pageExpired);
    expect(html).toContain('href="/specialist-assignments?project=demo"');
    expect(html).toContain("First page");
  });

  it("renders button controls in callback mode without requiring 'use client'", () => {
    const html = render({
      labels: LABELS,
      onFirst: () => {},
      onNext: () => {},
      onPrev: () => {},
    });

    expect(html.split("<button").length - 1).toBe(3);
    expect(html).toContain('type="button"');
    expect(html).not.toContain("<a ");
  });

  it("disabled link mode renders inert controls instead of navigable links", () => {
    const html = render({
      disabled: true,
      firstHref: "/runs",
      labels: LABELS,
      nextHref: "/runs?cursor=c2",
    });

    expect(html).not.toContain("<a ");
    expect(html.split('aria-disabled="true"').length - 1).toBe(2);
  });

  it("pageExpired without a banner label still offers the First page recovery link", () => {
    const html = render({
      firstHref: "/runs",
      labels: { ariaLabel: "Pagination", first: "First page" },
      pageExpired: true,
    });

    expect(html).not.toContain('role="status"');
    expect(html).toContain('href="/runs"');
  });

  it("panel surface matches NumberedPagination's footer chrome", () => {
    const html = render({
      labels: LABELS,
      nextHref: "/runs?cursor=c2",
      surface: "panel",
    });
    const navClasses = /<nav[^>]*class="([^"]+)"/.exec(html)![1]!.split(" ");

    expect(navClasses).toEqual(
      expect.arrayContaining(["border-t", "border-line", "px-5", "py-3"]),
    );
  });
});
