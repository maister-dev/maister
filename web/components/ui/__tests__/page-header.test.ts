import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PageHeader } from "@/components/ui/page-header";

describe("UIA-14 web/components/ui/page-header.tsx", () => {
  it("stays RSC-safe without a 'use client' directive", async () => {
    const source = await readFile(
      resolve(process.cwd(), "components/ui/page-header.tsx"),
      "utf8",
    );

    expect(source).not.toMatch(/["']use client["']/);
  });

  it("renders amber-dash eyebrow, single 30px md h1, subtitle, actions, below slot, and testId", () => {
    const html = renderToStaticMarkup(
      createElement(PageHeader, {
        actions: createElement("button", { type: "button" }, "New"),
        below: createElement("div", { "data-testid": "below-slot" }, "Meta"),
        eyebrow: "Operations",
        subtitle: "Live workload across projects.",
        testId: "work-page-header",
        title: "Work",
      }),
    );

    expect(html).toContain('data-testid="work-page-header"');
    expect(html).toContain("before:w-[18px]");
    expect(html).toContain("before:bg-amber");
    expect(html).toContain("Operations");
    expect(html.match(/<h1\b/g)?.length).toBe(1);
    expect(html).toContain("text-[30px]");
    expect(html).toContain("Work");
    expect(html).toContain("Live workload across projects.");
    expect(html).toContain('data-testid="below-slot"');
    expect(html).toContain(">New</button>");
  });

  it("renders compact 24px h1 and omits optional eyebrow/subtitle/actions/below markup when absent", () => {
    const html = renderToStaticMarkup(
      createElement(PageHeader, {
        size: "compact",
        testId: "project-board-header",
        title: "Alpha Service",
      }),
    );

    expect(html).toContain('data-testid="project-board-header"');
    expect(html.match(/<h1\b/g)?.length).toBe(1);
    expect(html).toContain("text-[24px]");
    expect(html).not.toContain("text-[30px]");
    expect(html).not.toContain("before:w-[18px]");
    expect(html).not.toContain("<p");
  });
});
