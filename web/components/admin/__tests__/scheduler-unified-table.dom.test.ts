// @vitest-environment jsdom

import type { SchedulerJobRow } from "@/types/scheduler";
import type { SchedulerRunScheduleOverviewViewRow } from "@/types/scheduler";
import type { Root } from "react-dom/client";

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useLocale: () => "en-US",
  useTranslations: () => {
    const fn = (key: string): string => key;

    (fn as { raw?: (key: string) => string }).raw = (key: string) => key;

    return fn;
  },
}));

const routerReplaceMock = vi.hoisted(() => vi.fn());
const routerRefreshMock = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: routerReplaceMock,
    refresh: routerRefreshMock,
  }),
  usePathname: () => "/admin/scheduler",
  useSearchParams: () => new URLSearchParams(),
}));

import { SchedulerUnifiedTable } from "@/components/admin/scheduler-unified-table";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;

afterEach(() => {
  if (root) act(() => root.unmount());
  document.body.replaceChildren();
  routerReplaceMock.mockReset();
  routerRefreshMock.mockReset();
  vi.unstubAllGlobals();
});

function render(element: React.ReactElement): void {
  const host = document.createElement("div");

  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(element));
}

const sampleSchedule: SchedulerRunScheduleOverviewViewRow = {
  scheduleId: "sched-1",
  scheduleName: "Nightly QA",
  projectId: "proj-1",
  projectSlug: "alpha",
  projectName: "Alpha",
  taskId: "task-1",
  taskNumber: 12,
  taskTitle: "Run smoke suite",
  taskStatus: "Backlog",
  cronExpr: "0 3 * * *",
  timezone: "UTC",
  overlapPolicy: "skip",
  runnerId: null,
  enabled: true,
  nextFireAt: "2026-12-08T03:00:00.000Z",
  queueOnePending: false,
  queuedFireAt: null,
  lastFiredAt: null,
  lastFireOutcome: "launched",
  lastFireError: null,
  lastRunId: "run-1",
  lastRunStatus: "Done",
};

const sampleJob: SchedulerJobRow = {
  id: "healthcheck-cron",
  projectId: "proj-1",
  projectSlug: "alpha",
  projectName: "Alpha",
  jobKind: "command",
  target: { commandKind: "http_ping", url: "https://example.com/healthz" },
  cadenceIntervalSeconds: null,
  cronExpr: "*/15 * * * *",
  timezone: "Europe/Berlin",
  nextRunAt: "2026-12-08T03:15:00.000Z",
  lastFiredAt: null,
  disabledAt: null,
  consecutiveFailures: 0,
  maxFailures: 3,
  lastStatus: "Succeeded",
  lastFinishedAt: "2026-12-08T03:00:00.000Z",
  lastErrorCode: null,
};

const sampleLaunch = {
  scheduledLaunchId: "launch-1",
  projectSlug: "alpha",
  projectName: "Alpha",
  taskKey: "ALP",
  taskNumber: 12,
  taskTitle: "Run smoke suite",
  state: "Scheduled",
  nextAttemptAt: "2026-12-08T04:00:00.000Z",
  attemptCount: 0,
  latestOutcome: "failed",
  errorCode: null,
};

describe("SchedulerUnifiedTable (ADR-241)", () => {
  it("renders schedules, cron engine jobs, and one-time launches in one unified table", () => {
    render(
      createElement(SchedulerUnifiedTable, {
        filters: { type: "all", projectId: "", jobKind: "all", state: "all" },
        projects: [{ id: "proj-1", slug: "alpha", name: "Alpha" }],
        schedules: [sampleSchedule],
        jobs: [sampleJob],
        launches: [sampleLaunch],
        page: 1,
        pageCount: 1,
      }),
    );

    // WCAG 2.5.3: Schedule last-run link accessible name includes visible run status
    const runLink = document.querySelector<HTMLAnchorElement>(
      'a[href="/runs/run-1"]',
    );

    expect(runLink?.getAttribute("aria-label")).toContain(
      "panel.runStatuses.Done",
    );
    expect(runLink?.getAttribute("aria-label")).toContain(
      "schedules.openLastRun",
    );

    // One-time launch renders localized outcome (not raw identifier)
    const launchRow = document.querySelector(
      '[data-testid="unified-launch-row-launch-1"]',
    )!;

    expect(launchRow.textContent).toContain(
      "scheduledLaunches.outcomes.failed",
    );

    expect(
      document.querySelector('[data-testid="unified-schedule-row-sched-1"]'),
    ).not.toBeNull();
    expect(
      document.querySelector(
        '[data-testid="unified-job-row-healthcheck-cron"]',
      ),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-testid="unified-launch-row-launch-1"]'),
    ).not.toBeNull();
    expect(document.body.textContent).toContain("Nightly QA");
    expect(document.body.textContent).toContain("*/15 * * * *");
    expect(document.body.textContent).toContain("Europe/Berlin");
    expect(document.body.textContent).toContain("ALP-12 Run smoke suite");
    expect(document.body.textContent).toContain(
      "clockCard.jobStatus.Succeeded",
    );
    expect(document.body.textContent).toContain(
      "modal.oneTimeStates.Scheduled",
    );
  });

  it("hides schedules and one-time launches on engine-job pages > 1 and renders project scanner badges", () => {
    const scannerJob: SchedulerJobRow = {
      ...sampleJob,
      id: "repo_delivery_scan.proj-1",
      jobKind: "repo_delivery_scan",
      cronExpr: null,
      timezone: null,
      cadenceIntervalSeconds: 3600,
      lastStatus: "Failed",
      consecutiveFailures: 2,
      lastErrorCode: "GIT_FETCH_FAILED",
    };

    render(
      createElement(SchedulerUnifiedTable, {
        filters: { type: "all", projectId: "", jobKind: "all", state: "all" },
        projects: [{ id: "proj-1", slug: "alpha", name: "Alpha" }],
        schedules: [sampleSchedule],
        jobs: [scannerJob],
        launches: [
          {
            scheduledLaunchId: "launch-1",
            projectSlug: "alpha",
            projectName: "Alpha",
            taskKey: "ALP",
            taskNumber: 12,
            taskTitle: "Run smoke suite",
            state: "Failed",
            nextAttemptAt: null,
            attemptCount: 3,
            latestOutcome: "failed",
            errorCode: "PRECONDITION",
          },
        ],
        page: 2,
        pageCount: 3,
      }),
    );

    expect(
      document.querySelector('[data-testid="unified-schedule-row-sched-1"]'),
    ).toBeNull();
    expect(
      document.querySelector('[data-testid="unified-launch-row-launch-1"]'),
    ).toBeNull();
    const scannerRow = document.querySelector(
      '[data-testid="unified-job-row-repo_delivery_scan.proj-1"]',
    )!;

    expect(scannerRow).not.toBeNull();
    expect(scannerRow.textContent).toContain("rowType.project_scanner");
    expect(scannerRow.textContent).toContain("clockCard.jobStatus.Failed");
    expect(scannerRow.textContent).toContain("GIT_FETCH_FAILED");
  });

  it("omits the Kind filter and __global__ option for run_schedule and one_time, filters one-time state, and renders null cadence as em-dash", async () => {
    for (const type of ["run_schedule", "one_time"] as const) {
      render(
        createElement(SchedulerUnifiedTable, {
          filters: {
            type,
            projectId: "",
            jobKind: "all",
            state: "all",
          },
          projects: [{ id: "proj-1", slug: "alpha", name: "Alpha" }],
          schedules: [sampleSchedule],
          jobs: [sampleJob],
          launches: [sampleLaunch],
          page: 1,
          pageCount: 1,
        }),
      );

      expect(
        document.querySelector('[data-testid="scheduler-filter-kind"]'),
      ).toBeNull();
      expect(
        document.querySelector(
          '[data-testid="unified-job-row-healthcheck-cron"]',
        ),
      ).toBeNull();

      act(() => root.unmount());
      document.body.replaceChildren();
    }

    // Null cadence engine job renders "—" rather than "—secondsSuffix", and disabled state filter filters one-time launches
    render(
      createElement(SchedulerUnifiedTable, {
        filters: {
          type: "all",
          projectId: "",
          jobKind: "all",
          state: "disabled",
        },
        projects: [{ id: "proj-1", slug: "alpha", name: "Alpha" }],
        schedules: [],
        jobs: [
          {
            ...sampleJob,
            id: "null-cadence-job",
            cronExpr: null,
            timezone: null,
            cadenceIntervalSeconds: null,
            disabledAt: "2026-12-08T00:00:00.000Z",
          },
        ],
        launches: [
          {
            ...sampleLaunch,
            scheduledLaunchId: "launch-active",
            state: "Scheduled",
            latestOutcome: "created",
          },
          {
            ...sampleLaunch,
            scheduledLaunchId: "launch-done",
            state: "Launched",
            latestOutcome: "launched",
          },
        ],
        page: 1,
        pageCount: 1,
      }),
    );

    const nullCadenceRow = document.querySelector(
      '[data-testid="unified-job-row-null-cadence-job"]',
    )!;

    expect(nullCadenceRow.textContent).not.toContain("—secondsSuffix");
    expect(
      document.querySelector(
        '[data-testid="unified-launch-row-launch-active"]',
      ),
    ).toBeNull();
    expect(
      document.querySelector('[data-testid="unified-launch-row-launch-done"]'),
    ).not.toBeNull();
  });

  it("opens AdminRunScheduleModal when clicking Edit on a project task schedule row", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({
        project: { id: "proj-1", slug: "alpha", name: "Alpha" },
        tasks: [],
        runners: [
          { id: "codex-default", label: "codex-default (codex · gpt-5)" },
        ],
      }),
    );

    vi.stubGlobal("fetch", fetchMock);

    render(
      createElement(SchedulerUnifiedTable, {
        filters: { type: "all", projectId: "", jobKind: "all", state: "all" },
        projects: [{ id: "proj-1", slug: "alpha", name: "Alpha" }],
        schedules: [sampleSchedule],
        jobs: [],
        launches: [],
        page: 1,
        pageCount: 1,
      }),
    );

    const row = document.querySelector(
      '[data-testid="unified-schedule-row-sched-1"]',
    )!;
    const editBtn = row.querySelector<HTMLButtonElement>("button")!;

    await act(async () => editBtn.click());

    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/run-schedules/options?projectId=proj-1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("keeps schedules visible when type=run_schedule even with page > 1, distinguishes empty vs filtered-empty, and disables New schedule when projects=[]", () => {
    render(
      createElement(SchedulerUnifiedTable, {
        filters: {
          type: "run_schedule",
          projectId: "",
          jobKind: "all",
          state: "all",
        },
        projects: [{ id: "proj-1", slug: "alpha", name: "Alpha" }],
        schedules: [sampleSchedule],
        jobs: [],
        launches: [],
        page: 2,
        pageCount: 3,
      }),
    );

    expect(
      document.querySelector('[data-testid="unified-schedule-row-sched-1"]'),
    ).not.toBeNull();
    // Filter selects use noun aria-labels (not "All types"/"All projects"/"All states" visible <label> text)
    const labelTexts = Array.from(document.querySelectorAll("label")).map(
      (label) => label.textContent?.trim() ?? "",
    );

    expect(labelTexts).not.toContain("filterTypeAll");
    expect(labelTexts).not.toContain("filterProjectAll");
    expect(labelTexts).not.toContain("filterStateAll");

    // Unfiltered empty state uses unifiedEmpty and disables New schedule when projects=[]
    act(() => root.unmount());
    document.body.replaceChildren();
    render(
      createElement(SchedulerUnifiedTable, {
        filters: { type: "all", projectId: "", jobKind: "all", state: "all" },
        projects: [],
        schedules: [],
        jobs: [],
        launches: [],
        page: 1,
        pageCount: 1,
      }),
    );

    expect(document.body.textContent).toContain("unifiedEmpty");
    expect(
      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="admin-new-schedule-button"]',
        )
        ?.hasAttribute("disabled"),
    ).toBe(true);

    // Filtered empty state uses unifiedNoResults
    act(() => root.unmount());
    document.body.replaceChildren();
    render(
      createElement(SchedulerUnifiedTable, {
        filters: {
          type: "all",
          projectId: "proj-1",
          jobKind: "all",
          state: "all",
        },
        projects: [{ id: "proj-1", slug: "alpha", name: "Alpha" }],
        schedules: [],
        jobs: [],
        launches: [],
        page: 1,
        pageCount: 1,
      }),
    );

    expect(document.body.textContent).toContain("unifiedNoResults");
  });

  it("opens Cron + Timezone SchedulerJobEditModal when clicking New engine job", async () => {
    render(
      createElement(SchedulerUnifiedTable, {
        filters: { type: "all", projectId: "", jobKind: "all", state: "all" },
        projects: [{ id: "proj-1", slug: "alpha", name: "Alpha" }],
        schedules: [],
        jobs: [],
        launches: [],
        page: 1,
        pageCount: 1,
      }),
    );

    const btn = document.querySelector<HTMLButtonElement>(
      '[data-testid="admin-new-job-button"]',
    )!;

    await act(async () => btn.click());

    const dialog = document.querySelector('[role="dialog"]')!;

    expect(dialog).not.toBeNull();
    expect(
      dialog.querySelector('[data-testid="cron-builder-full"]'),
    ).not.toBeNull();
  });
});
