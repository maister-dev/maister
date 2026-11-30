// @vitest-environment jsdom

import type { ActivityFeedLabels } from "@/components/activity/activity-feed";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { ActivityFeed } from "@/components/activity/activity-feed";

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

const labels: ActivityFeedLabels = {
  kinds: {},
  divider: "Already seen",
  openTask: "Task",
  openRun: "Run",
  openProject: "Project",
  webhookAttempts: "Attempts",
  rowCount: "$count rows",
  latestOnly: "Latest $count",
  filters: {
    project: "Project",
    allProjects: "All projects",
    actor: "Actor",
    allActors: "All actors",
    kind: "Kind",
    allKinds: "All kinds",
    mine: "Mine",
    apply: "Apply",
  },
  caughtUp: "Caught up",
  neverLooked: "Never looked",
  markRead: "Mark read",
  markReadFailed: "Could not mark read",
  empty: { noProjects: "No projects", noRows: "No rows" },
};

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("reconciles the Mine default as a native GET form value and alerts on a failed cursor update", async () => {
  const host = document.createElement("div");
  const newestAt = "2026-01-01T00:00:00.000Z";
  const fetcher = vi
    .fn<(url: string, request: RequestInit) => Promise<Response>>()
    .mockResolvedValue(new Response(null, { status: 409 }));

  document.body.append(host);
  vi.stubGlobal("fetch", fetcher);
  const root = createRoot(host);

  async function render(mine: boolean): Promise<void> {
    await act(async () =>
      root.render(
        createElement(ActivityFeed, {
          unread: [],
          seen: [],
          divider: false,
          hasMore: false,
          limit: 10,
          totalRows: 0,
          filters: { projectSlug: null, actorType: null, kind: null, mine },
          projectOptions: [],
          actorOptions: [],
          kindOptions: [],
          hasProjects: true,
          hasCursor: false,
          newestAt,
          labels,
          locale: "en",
          now: new Date(newestAt),
        }),
      ),
    );
  }

  try {
    await render(false);
    const form = host.querySelector<HTMLFormElement>(
      'form[action="/activity"]',
    )!;
    const mine = host.querySelector<HTMLInputElement>('input[name="mine"]')!;

    act(() => mine.click());
    expect(new FormData(form).get("mine")).toBe("1");
    await render(true);
    await render(false);
    expect(new FormData(form).has("mine")).toBe(false);
    const mark = host.querySelector<HTMLButtonElement>(
      '[data-testid="activity-mark-read"]',
    )!;

    await act(async () => mark.click());
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(
      "/api/activity/cursor",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ seenThrough: newestAt }),
      }),
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      labels.markReadFailed,
    );
    expect(refresh).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
