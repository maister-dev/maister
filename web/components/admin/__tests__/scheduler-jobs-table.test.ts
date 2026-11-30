// @vitest-environment jsdom

import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useTranslations: () =>
    Object.assign((key: string) => key, { raw: () => "Page {page}" }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/admin/scheduler",
  useSearchParams: () => new URLSearchParams(),
}));

import {
  SchedulerJobsTable,
  type SchedulerJobRow,
} from "@/components/admin/scheduler-jobs-table";
import { ALL_SCHEDULER_JOB_KINDS } from "@/lib/scheduler/job-catalog";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;

afterEach(() => {
  if (root) act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function render(element: React.ReactElement): void {
  const host = document.createElement("div");

  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(element));
}

async function openOptions(label: string): Promise<void> {
  const trigger = [
    ...document.querySelectorAll<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    ),
  ].find(
    (node) =>
      node.getAttribute("aria-label") === label ||
      node
        .getAttribute("aria-labelledby")
        ?.split(" ")
        .some((id) => document.getElementById(id)?.textContent === label),
  );

  expect(trigger, `Expected "${label}" select trigger`).toBeDefined();
  await act(async () => trigger!.click());
}

function job(over: Partial<SchedulerJobRow> = {}): SchedulerJobRow {
  return {
    id: "system_sweep.default",
    projectId: null,
    jobKind: "system_sweep",
    target: {},
    cadenceIntervalSeconds: 60,
    nextRunAt: "2026-06-05T10:00:00.000Z",
    lastFiredAt: null,
    disabledAt: null,
    consecutiveFailures: 0,
    maxFailures: 3,
    lastStatus: null,
    lastFinishedAt: null,
    lastErrorCode: null,
    ...over,
  };
}

describe("SchedulerJobsTable", () => {
  it("renders a row per job with cadence and failure counts", () => {
    render(
      createElement(SchedulerJobsTable, {
        page: 1,
        pageCount: 1,
        filters: { jobKind: "all", state: "all" },
        jobs: [
          job(),
          job({
            id: "ping-1",
            jobKind: "command",
            maxFailures: 5,
            target: {
              commandKind: "http_ping",
              url: "https://example.com",
            },
          }),
        ],
      }),
    );

    const markup = document.body.innerHTML;

    expect(markup).toContain("system_sweep.default");
    expect(markup).toContain("ping-1");
    expect(markup).toContain("0/3");
    expect(markup).toContain("0/5");
  });

  it("renders the empty state when there are no jobs", () => {
    render(
      createElement(SchedulerJobsTable, {
        page: 1,
        pageCount: 1,
        filters: { jobKind: "all", state: "all" },
        jobs: [],
      }),
    );

    const markup = document.body.innerHTML;

    expect(markup).toContain("noResults");
  });

  it("offers every scheduler job kind in the kind filter", async () => {
    render(
      createElement(SchedulerJobsTable, {
        page: 1,
        pageCount: 1,
        filters: { jobKind: "all", state: "all" },
        jobs: [],
      }),
    );

    for (const kind of ALL_SCHEDULER_JOB_KINDS) {
      await openOptions("filterKindAll");
      const markup = document.body.innerHTML;

      expect(markup).toContain(`kind.${kind}`);
    }
  });

  it("renders typed target summaries and project links", () => {
    const projectJob = {
      ...job({
        id: "flow-run.project",
        jobKind: "flow_run",
        projectId: "project-1",
        target: {
          taskId: "task-1",
          runnerId: "codex-default",
        },
      }),
      projectName: "mAIster",
      projectSlug: "maister",
    } as SchedulerJobRow;

    render(
      createElement(SchedulerJobsTable, {
        page: 1,
        pageCount: 1,
        filters: { jobKind: "all", state: "all" },
        jobs: [
          job({
            id: "ping-1",
            jobKind: "command",
            target: {
              commandKind: "http_ping",
              timeoutMs: 5000,
              url: "https://example.com/healthz",
            },
          }),
          projectJob,
        ],
      }),
    );

    const markup = document.body.innerHTML;

    expect(markup).toContain("targetLabel");
    expect(markup).toContain("HTTP ping https://example.com/healthz · 5000ms");
    expect(markup).toContain("Flow run task task-1 · runner codex-default");
    expect(markup).toContain('href="/projects/maister"');
    expect(markup).toContain("mAIster");
  });

  it("renders a fallback instead of throwing for legacy invalid targets", () => {
    expect(() => {
      render(
        createElement(SchedulerJobsTable, {
          page: 1,
          pageCount: 1,
          filters: { jobKind: "all", state: "all" },
          jobs: [
            job({
              id: "legacy-ping",
              jobKind: "command",
              target: {
                commandKind: "http_ping",
                url: "example.com",
              },
            }),
          ],
        }),
      );
    }).not.toThrow();

    const markup = document.body.innerHTML;

    expect(markup).toContain("legacy-ping");
    expect(markup).toContain("invalidTarget");
  });
});
