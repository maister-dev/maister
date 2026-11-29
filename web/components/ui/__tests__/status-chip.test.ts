import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { StatusChip, statusChipClass } from "@/components/ui/status-chip";

const LIGHT_ONLY_RE =
  /\b(?:bg|border|text)-(?:emerald|red|amber|blue|green)-[12]00\b/u;
const HEX_RE = /#[0-9a-fA-F]{3,8}\b/u;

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

  it("renders all 6 tones using dark-mode-safe forest tokens and pill/tag shapes", () => {
    const tones = [
      "neutral",
      "muted",
      "good",
      "attention",
      "danger",
      "info",
    ] as const;

    for (const tone of tones) {
      const pill = renderToStaticMarkup(
        createElement(StatusChip, { shape: "pill", tone }, tone),
      );
      const tag = renderToStaticMarkup(
        createElement(StatusChip, { shape: "tag", tone }, tone),
      );

      expect(pill).toContain("<span");
      expect(pill).toContain("rounded-full");
      expect(pill).not.toMatch(LIGHT_ONLY_RE);
      expect(pill).not.toMatch(HEX_RE);

      expect(tag).toContain("rounded-md");
      expect(tag).not.toMatch(LIGHT_ONLY_RE);

      expect(statusChipClass({ tone })).not.toMatch(LIGHT_ONLY_RE);
    }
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
