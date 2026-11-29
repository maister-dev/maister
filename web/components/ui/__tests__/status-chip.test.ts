import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { StatusChip, statusChipClass } from "@/components/ui/status-chip";

describe("UIA-12 web/components/ui/status-chip.tsx", () => {
  it("stays RSC-safe and removes colliding export function Chip from hitl-panel.tsx", async () => {
    const webRoot = process.cwd();
    const [chipSrc, hitlSrc] = await Promise.all([
      readFile(join(webRoot, "components/ui/status-chip.tsx"), "utf8"),
      readFile(join(webRoot, "components/inbox/hitl-panel.tsx"), "utf8"),
    ]);

    expect(chipSrc).not.toMatch(/^\s*["']use client["']/mu);
    expect(hitlSrc).not.toContain("export function Chip");
  });

  it("forwards shape, size and casing to the recipe (tone tokens are covered by primitives.test)", () => {
    const html = renderToStaticMarkup(
      createElement(
        StatusChip,
        { casing: "normal", shape: "tag", size: "md", tone: "attention" },
        "Queued",
      ),
    );
    const classes = /class="([^"]+)"/.exec(html)![1]!.split(" ");

    expect(html).toMatch(/^<span\b/u);
    expect(classes).toEqual(
      expect.arrayContaining([
        "rounded-md",
        "text-[11px]",
        "normal-case",
        "text-attention",
      ]),
    );
    expect(classes).not.toContain("uppercase");
    expect(statusChipClass({ tone: "attention" })).toBe(
      /class="([^"]+)"/.exec(
        renderToStaticMarkup(
          createElement(StatusChip, { tone: "attention" }, "x"),
        ),
      )![1],
    );
  });

  it("renders Link when href is provided and forwards data-testid, title, and aria-*", () => {
    const html = renderToStaticMarkup(
      createElement(
        StatusChip,
        {
          "aria-label": "Task MAI-12",
          "data-testid": "run-header-keyref",
          href: "/projects/demo/tasks/12",
          shape: "tag",
          title: "Open task",
          tone: "muted",
        },
        "MAI-12",
      ),
    );

    expect(html).toContain("<a ");
    expect(html).toContain('href="/projects/demo/tasks/12"');
    expect(html).toContain('data-testid="run-header-keyref"');
    expect(html).toContain('title="Open task"');
    expect(html).toContain('aria-label="Task MAI-12"');
    expect(html).toContain("MAI-12");
  });
});
