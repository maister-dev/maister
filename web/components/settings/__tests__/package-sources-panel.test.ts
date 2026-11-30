// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  usePathname: () => "/settings",
}));

import {
  PackageSourcesPanel,
  type PackageInstallRow,
  type PackageSourceRow,
} from "@/components/settings/package-sources-panel";

const source: PackageSourceRow = {
  id: "src-1",
  url: "github.com/org/maister-plugins",
  kind: "git" as const,
  baseBranch: null,
  enabled: true,
  note: "main plugins repo",
  discovered: [
    { name: "aif", dir: "aif", tags: ["aif/v2.0.0", "aif/v1.0.0"] },
    { name: "core", dir: "core", tags: [] },
  ],
  lastCheckedAt: "2026-06-12T10:00:00.000Z",
  builtIn: true,
};

const install: PackageInstallRow = {
  id: "inst-1",
  sourceUrl: "github.com/org/maister-plugins",
  name: "aif",
  versionLabel: "aif/v2.0.0",
  resolvedRevision: "a".repeat(40),
  packageStatus: "Installed",
  trustStatus: "trusted_by_policy",
  flows: ["aif-dev", "aif-bugfix"],
};

describe("PackageSourcesPanel", () => {
  it("renders sources, the discovered catalog, and installed revisions", () => {
    const markup = renderToStaticMarkup(
      createElement(PackageSourcesPanel, {
        sources: [source],
        installs: [install],
      }),
    );

    expect(markup).toContain("pkgSourcesTitle");
    expect(markup).toContain("github.com/org/maister-plugins");
    expect(markup).toContain("pkgSourceBuiltIn");
    expect(markup).toContain("pkgRefresh");
    expect(markup).toContain("pkgCatalogTitle");
    // Installed tag renders as installed (disabled), not an install action.
    expect(markup).toContain("aif/v2.0.0 · pkgInstalled");
    expect(markup).toContain("aif/v1.0.0 · pkgInstall");
    expect(markup).toContain("pkgNoTags");
    expect(markup).toContain("pkgInstallsTitle");
    // Revision shown as 12-char prefix; installed_path never reaches the DTO.
    expect(markup).toContain("a".repeat(12));
    expect(markup).not.toContain("installedPath");
    expect(markup).toContain("aif-dev, aif-bugfix");
  });

  it("renders empty states without tables", () => {
    const markup = renderToStaticMarkup(
      createElement(PackageSourcesPanel, { sources: [], installs: [] }),
    );

    expect(markup).toContain("pkgSourcesEmpty");
    expect(markup).toContain("pkgInstallsEmpty");
    expect(markup).not.toContain("pkgCatalogTitle");
  });

  it("shows the Built-in badge only for builtIn sources", () => {
    const external: PackageSourceRow = {
      ...source,
      id: "src-external",
      url: "github.com/acme/other-plugins",
      builtIn: false,
    };
    const markup = renderToStaticMarkup(
      createElement(PackageSourcesPanel, {
        sources: [source, external],
        installs: [],
      }),
    );

    // The hint token is unique (the label "pkgSourceBuiltIn" is also a prefix
    // of it), so count the hint to assert exactly one badge rendered.
    expect(markup.match(/pkgSourceBuiltInHint/g) ?? []).toHaveLength(1);
  });

  it("offers a Trust action only for untrusted installs", () => {
    const untrusted: PackageInstallRow = {
      ...install,
      id: "inst-untrusted",
      trustStatus: "untrusted",
    };

    const trustedMarkup = renderToStaticMarkup(
      createElement(PackageSourcesPanel, {
        sources: [source],
        installs: [install],
      }),
    );
    const untrustedMarkup = renderToStaticMarkup(
      createElement(PackageSourcesPanel, {
        sources: [source],
        installs: [untrusted],
      }),
    );

    // trusted_by_policy install → no Trust action button (column header
    // "pkgColTrust" is a distinct token and still renders).
    expect(trustedMarkup).not.toContain("pkgTrust");
    // untrusted install → the Trust action button renders.
    expect(untrustedMarkup).toContain("pkgTrust");
  });
});

it("UT-UIB-19 closes the source editor from an inner field and restores the add button", async () => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");

  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () =>
      root.render(
        createElement(PackageSourcesPanel, { sources: [], installs: [] }),
      ),
    );
    const opener = Array.from(
      host.querySelectorAll<HTMLButtonElement>("button"),
    ).find((button) => button.textContent?.trim() === "pkgSourceAdd")!;

    opener.focus();
    await act(async () => opener.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const url = dialog.querySelector<HTMLInputElement>(
      'input:not([type="checkbox"])',
    )!;

    expect(dialog.querySelector('[role="radiogroup"]')).not.toBeNull();
    expect(dialog.querySelector('input[type="checkbox"]')).not.toBeNull();
    act(() => url.focus());
    expect(document.activeElement).toBe(url);
    await act(async () =>
      url.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    await act(
      async () =>
        new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );

    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
