import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// renderToStaticMarkup drives the initial render only — the add/manage modal is
// behind state, so it is asserted as absent here; the open-modal + add round-trip
// are covered by the T26 e2e.
vi.mock("next-intl", () => ({
  useTranslations:
    (ns: string) =>
    (key: string, vals?: Record<string, unknown>): string =>
      vals ? `${ns}.${key}:${JSON.stringify(vals)}` : `${ns}.${key}`,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

import {
  ProjectGitSettingsControl,
  type ProjectGitSettingsControlProps,
} from "@/components/board/panels/project-git-settings-control";

function render(over: Partial<ProjectGitSettingsControlProps> = {}): string {
  const props: ProjectGitSettingsControlProps = {
    projectSlug: "demo",
    mainBranch: "main",
    remotes: [{ name: "origin", url: "https://github.com/o/r.git" }],
    exportRevision: "0",
    syncStrategyDefault: "rebase",
    syncRunnerId: null,
    syncRunnerOptions: [
      { id: "runner-1", label: "runner-1 · claude · sonnet" },
    ],
    ...over,
  };

  return renderToStaticMarkup(createElement(ProjectGitSettingsControl, props));
}

describe("ProjectGitSettingsControl", () => {
  it("renders a view-only remotes table with add + manage triggers", () => {
    const html = render();

    expect(html).toContain("projects.git.remotesTitle");
    expect(html).toContain("projects.git.addRemote");
    expect(html).toContain("origin");
    expect(html).toContain("https://github.com/o/r.git");
    expect(html).toContain("projects.git.manage");
    // The modal is state-gated — not present on first render.
    expect(html).not.toContain("projects.git.addTitle");
  });

  it("shows the empty state when there are no remotes", () => {
    const html = render({ remotes: [] });

    expect(html).toContain("projects.git.empty");
    expect(html).not.toContain("projects.git.manage");
  });

  it("always provides the reviewed save action for existing and new manifests", () => {
    expect(render()).toContain('data-testid="config-persist-open"');
    expect(render({ exportRevision: "3" })).toContain(
      'data-testid="config-persist-open"',
    );
  });

  it("renders the branch-sync defaults block with strategy + resolver-runner pickers", () => {
    const html = render({
      syncStrategyDefault: "merge",
      syncRunnerId: "runner-1",
    });

    expect(html).toContain('data-testid="branch-sync-settings"');
    expect(html).toContain('data-testid="branch-sync-strategy"');
    expect(html).toContain('data-testid="branch-sync-runner"');
    expect(html).toContain("projects.git.syncTitle");
    // The resolver-runner option label from the catalog is offered.
    expect(html).toContain("runner-1 · claude · sonnet");
    // The "project default" (null) option is always present.
    expect(html).toContain("projects.git.syncRunnerDefault");
  });

  it("renders abbreviated commit, Refresh button, and ManagedRemotesControl for a healthy remote project without a disabled local Add remote button", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const html = render({
      isRemoteProject: true,
      remotesUnavailable: false,
      remotes: [],
      remoteCommit: sha,
      savedOrigin: "git@example.test:team/repo.git",
    });

    expect(html).toContain('data-testid="remote-project-revision"');
    expect(html).toContain(`title="${sha}"`);
    expect(html).toContain(sha.slice(0, 12));
    expect(html).toContain("projects.git.refresh");
    expect(html).not.toContain("projects.git.retry");
    expect(html).toContain('data-testid="managed-remotes-control"');
  });

  it("renders Retry when a remote project is unavailable", () => {
    const html = render({
      isRemoteProject: true,
      remotesUnavailable: true,
      remotes: [],
      remoteCommit: null,
      savedOrigin: "git@example.test:team/repo.git",
    });

    expect(html).toContain("projects.git.unavailable");
    expect(html).toContain("projects.git.retry");
    expect(html).toContain('data-testid="managed-remotes-control"');
  });
});
