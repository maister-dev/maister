// @vitest-environment jsdom

import type { ActivityFeedLabels } from "@/components/activity/activity-feed";

import { NextIntlClientProvider } from "next-intl";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { ActivityFeed } from "@/components/activity/activity-feed";
import messages from "@/messages/en.json";

const { refresh, replace } = vi.hoisted(() => ({
  refresh: vi.fn(),
  replace: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/activity",
  useSearchParams: () => new URLSearchParams("cursor=older"),
  useRouter: () => ({ refresh, replace }),
}));

const labels: ActivityFeedLabels = {
  kinds: {},
  divider: "Already seen",
  openTask: "Task",
  openRun: "Run",
  openProject: "Project",
  webhookAttempts: "Attempts",
  rowCount: "$count rows",
  filters: {
    project: "Project",
    allProjects: "All projects",
    actor: "Actor",
    allActors: "All actors",
    kind: "Kind",
    allKinds: "All kinds",
    mine: "Mine",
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

it("applies Mine immediately, drops the continuation, and alerts on a failed watermark update", async () => {
  const host = document.createElement("div");
  const newestAt = "2026-01-01T00:00:00.000Z";
  const fetcher = vi
    .fn<(url: string, request: RequestInit) => Promise<Response>>()
    .mockResolvedValue(new Response(null, { status: 409 }));

  document.body.append(host);
  vi.stubGlobal("fetch", fetcher);
  const root = createRoot(host);

  try {
    const providerProps = {
      children: createElement(ActivityFeed, {
        unread: [],
        seen: [],
        divider: false,
        totalRows: 0,
        filters: {
          projectSlug: null,
          actorType: null,
          kind: null,
          mine: false,
        },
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
      locale: "en",
      messages,
      timeZone: "UTC",
    };

    await act(async () =>
      root.render(createElement(NextIntlClientProvider, providerProps)),
    );
    const mine = host.querySelector<HTMLInputElement>('input[name="mine"]')!;

    act(() => mine.click());
    expect(replace).toHaveBeenCalledExactlyOnceWith("/activity?mine=1", {
      scroll: false,
    });
    expect(mine.checked).toBe(true);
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
