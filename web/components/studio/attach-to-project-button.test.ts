// @vitest-environment jsdom

import type { ComponentProps } from "react";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

import { AttachToProjectButton } from "@/components/studio/attach-to-project-button";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

async function render(
  props: ComponentProps<typeof AttachToProjectButton>,
): Promise<string> {
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () =>
      root.render(createElement(AttachToProjectButton, props)),
    );

    return document.body.innerHTML;
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

describe("AttachToProjectButton", () => {
  it("links already-attached projects and offers a one-click attach for the rest", async () => {
    const html = await render({
      defaultOpen: true,
      installId: "inst-1",

      targets: [
        { slug: "alpha", name: "Alpha", attached: true },
        { slug: "beta", name: "Beta", attached: false },
      ],
    });

    // Attached → a link to that project's packages tab; not the attach action.
    expect(html).toContain('href="/projects/alpha?tab=packages"');
    expect(html).toContain("attachAttached");
    expect(html).not.toContain('data-testid="attach-do-alpha"');
    // Not attached → a one-click attach button, no project link.
    expect(html).toContain('data-testid="attach-do-beta"');
    expect(html).not.toContain('href="/projects/beta?tab=packages"');
  });

  it("shows an empty state when the viewer manages no projects", async () => {
    const html = await render({
      defaultOpen: true,
      installId: "inst-1",

      targets: [],
    });

    expect(html).toContain('data-testid="attach-empty"');
  });

  it("explains and disables attach when the newest package version is incompatible", async () => {
    const html = await render({
      compatibility: {
        compatible: false,
        incompatibilityReason: "Package flow manifest is invalid.",
      },
      defaultOpen: true,
      installId: "inst-1",

      targets: [{ slug: "beta", name: "Beta", attached: false }],
    });

    expect(html).toContain('data-testid="attach-incompatible"');
    expect(html).toContain("Package flow manifest is invalid.");
    expect(html).toMatch(/data-testid="attach-to-project"[^>]*disabled=""/);
    expect(html).toMatch(/data-testid="attach-do-beta"[^>]*disabled=""/);
  });
});
