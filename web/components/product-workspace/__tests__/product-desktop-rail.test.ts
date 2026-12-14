import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { buildLeftRailSections } from "@/components/chrome/left-rail-sections";
import { ProductDesktopRail } from "@/components/product-workspace/product-desktop-rail";

vi.mock("next/navigation", () => ({
  usePathname: () => "/product",
}));

vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));

vi.mock("@/components/product-workspace/project-rail", () => ({
  ProjectRail: () => null,
}));

describe("ProductDesktopRail", () => {
  it("renders Inbox, Memory & Knowledge, and Activity and hides every engineering and admin section", async () => {
    const sections = buildLeftRailSections((key) => key, "admin");
    const element = await ProductDesktopRail({
      badges: {},
      projects: [],
      sections,
    });
    const html = renderToStaticMarkup(element);

    const inboxIndex = html.indexOf('data-testid="rail-nav-inbox"');
    const knowledgeIndex = html.indexOf('data-testid="rail-nav-knowledge"');
    const activityIndex = html.indexOf('data-testid="rail-nav-activity"');

    expect(inboxIndex).toBeGreaterThan(-1);
    expect(knowledgeIndex).toBeGreaterThan(inboxIndex);
    expect(activityIndex).toBeGreaterThan(knowledgeIndex);

    for (const hidden of sections.filter(
      ({ id }) => id !== "inbox" && id !== "knowledge" && id !== "activity",
    )) {
      expect(html).not.toContain(`data-testid="rail-nav-${hidden.id}"`);
    }
  });

  it("mounts the section nav directly inside the full-height rail so max-h-[45%] resolves against the rail rather than its own height", async () => {
    const sections = buildLeftRailSections((key) => key, "member");
    const element = await ProductDesktopRail({
      badges: {},
      projects: [],
      sections,
    });
    const html = renderToStaticMarkup(element);

    expect(html).toMatch(/^<aside[^>]*><nav\b/);
    const navClassAttr =
      html.match(/<nav\b[^>]*class="([^"]*)"/)?.[1]?.split(/\s+/) ?? [];

    expect(navClassAttr).toContain("max-h-[45%]");
    expect(navClassAttr).toContain("min-h-0");
    expect(navClassAttr.some((token) => /^h-(?:\d+|\[)/.test(token))).toBe(
      false,
    );
  });
});
