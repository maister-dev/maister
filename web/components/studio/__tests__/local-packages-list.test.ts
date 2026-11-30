import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(":")}` : key,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {}, replace: () => {} }),
  usePathname: () => "/studio/local",
  useSearchParams: () => new URLSearchParams(),
}));

import {
  LocalPackagesList,
  type LocalPackageListItem,
} from "@/components/studio/local-packages-list";

const ACTIVE: LocalPackageListItem = {
  id: "p1",
  name: "My Pack",
  slug: "my-pack",
  isDefault: false,
  status: "active",
  cutCompatibility: {
    compatible: true,
    incompatibilityReason: null,
  },
  origin: {
    kind: "forked",
    packageName: "openspec",
    versionLabel: "v1.2.3",
  },
  adoptTargets: [],
};
const ARCHIVED: LocalPackageListItem = {
  id: "p2",
  name: "Old Pack",
  slug: "old-pack",
  isDefault: false,
  status: "archived",
  cutCompatibility: {
    compatible: true,
    incompatibilityReason: null,
  },
  origin: { kind: "local" },
  adoptTargets: [],
};

function render(packages: LocalPackageListItem[]): string {
  return renderToStaticMarkup(createElement(LocalPackagesList, { packages }));
}

describe("LocalPackagesList", () => {
  it("renders the per-row management action cluster for an active package", () => {
    const html = render([ACTIVE]);

    expect(html).toContain('data-testid="local-new"');
    expect(html).toContain('data-testid="local-rename"');
    expect(html).toContain('data-testid="local-cut"');
    expect(html).toContain('data-testid="local-archive"');
    expect(html).toContain('data-testid="local-delete"');
    expect(html).toContain('data-testid="local-import"');
    expect(html).toContain("My Pack");
  });

  it("hides archived rows by default but offers a show-archived toggle", () => {
    const html = render([ACTIVE, ARCHIVED]);

    // Archived rows are hidden until the toggle is enabled (a client action).
    expect(html).not.toContain("Old Pack");
    expect(html).toContain('data-testid="local-show-archived"');
  });

  it("shows whether a local package was forked or created from scratch", () => {
    const html = render([
      ACTIVE,
      {
        id: "p3",
        name: "Scratch Pack",
        slug: "scratch-pack",
        isDefault: false,
        status: "active",
        cutCompatibility: {
          compatible: true,
          incompatibilityReason: null,
        },
        origin: { kind: "local" },
        adoptTargets: [],
      },
    ]);

    expect(html).toContain("local.originForked:openspec:v1.2.3");
    expect(html).toContain("local.originLocal");
  });

  it("explains and disables Cut for an incompatible local package", () => {
    const html = render([
      {
        ...ACTIVE,
        cutCompatibility: {
          compatible: false,
          incompatibilityReason:
            "A flow manifest is invalid. Fix it before cutting a version.",
        },
      } as unknown as LocalPackageListItem,
    ]);

    expect(html).toContain('data-testid="local-cut-incompatible"');
    expect(html).toContain(
      "A flow manifest is invalid. Fix it before cutting a version.",
    );
    expect(html).toMatch(/data-testid="local-cut"[^>]*disabled=""/);
  });

  it("shows the empty state when there are no packages", () => {
    const html = render([]);

    expect(html).toContain("local.empty");
    expect(html).not.toContain('data-testid="local-list"');
  });

  it("removes authoring and destructive controls for a global viewer", () => {
    const html = renderToStaticMarkup(
      createElement(LocalPackagesList, {
        packages: [ACTIVE],
        canManage: false,
      }),
    );

    expect(html).not.toContain('data-testid="local-new"');
    expect(html).not.toContain('data-testid="local-rename"');
    expect(html).not.toContain('data-testid="local-cut"');
    expect(html).not.toContain('data-testid="local-delete"');
    expect(html).toContain("My Pack");
  });

  it("makes an interrupted initial creation recoverable without enabling normal mutations", () => {
    const html = render([
      {
        ...ACTIVE,
        recoveryStatus: "recovery_required",
        recoveryKind: "create_package_with_flow",
      },
    ]);

    expect(html).toContain("local.createFlow.recoveryRequired");
    expect(html).toContain('data-testid="local-recover-creation"');
    expect(html).toMatch(/data-testid="local-import"[^>]*disabled=""/);
    expect(html).toMatch(/data-testid="local-cut"[^>]*disabled=""/);
  });
});
