import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
}));

import {
  SchedulerRunSchedulesOverview,
  type SchedulerRunScheduleOverviewRow,
} from "@/components/admin/scheduler-run-schedules-overview";

function schedule(
  over: Partial<SchedulerRunScheduleOverviewRow> = {},
): SchedulerRunScheduleOverviewRow {
  return {
    scheduleId: "sched-1",
    scheduleName: "Nightly bugfix sweep",
    projectId: "project-1",
    projectSlug: "maister",
    projectName: "mAIster",
    taskId: "task-1",
    taskNumber: 42,
    taskTitle: "Fix flaky tests",
    taskStatus: "InFlight",
    cronExpr: "0 3 * * *",
    timezone: "Europe/Berlin",
    overlapPolicy: "skip",
    runnerId: null,
    enabled: true,
    nextFireAt: "2026-06-11T01:00:00.000Z",
    queueOnePending: false,
    queuedFireAt: null,
    lastFiredAt: "2026-06-10T01:00:00.000Z",
    lastFireOutcome: "launched",
    lastFireError: null,
    lastRunId: "run-9",
    lastRunStatus: "Running",
    ...over,
  };
}

describe("SchedulerRunSchedulesOverview", () => {
  it("links the last run when a schedule has one", () => {
    const markup = renderToStaticMarkup(
      createElement(SchedulerRunSchedulesOverview, {
        schedules: [schedule()],
      }),
    );

    expect(markup).toContain("Nightly bugfix sweep");
    expect(markup).toContain("cron.summary.dailyAt");
    expect(markup).toContain("0 3 * * *");
    expect(markup).toContain("panel.runStatuses.Running");
    expect(markup).toContain('href="/runs/run-9"');
    expect(markup).toContain('href="/projects/maister?tab=automations"');
  });

  it("keeps last-run status as plain text when the run id is absent", () => {
    const markup = renderToStaticMarkup(
      createElement(SchedulerRunSchedulesOverview, {
        schedules: [schedule({ lastRunId: null })],
      }),
    );

    expect(markup).toContain("panel.runStatuses.Running");
    expect(markup).not.toContain('href="/runs/run-9"');
  });

  it("renders the terminal incompatible-disabled outcome with its bounded reason", () => {
    const markup = renderToStaticMarkup(
      createElement(SchedulerRunSchedulesOverview, {
        schedules: [
          schedule({
            enabled: false,
            lastFireOutcome: "incompatible_disabled",
            lastFireError: "CONFIG: flow manifest is incompatible",
            lastRunId: null,
            lastRunStatus: null,
          }),
        ],
      }),
    );

    expect(markup).toContain("schedules.outcome.incompatible_disabled");
    expect(markup).toContain("CONFIG: flow manifest is incompatible");
    expect(markup).toContain("state.disabled");
  });

  it("survives an invalid timezone string without throwing", () => {
    const markup = renderToStaticMarkup(
      createElement(SchedulerRunSchedulesOverview, {
        schedules: [schedule({ timezone: "Not/A_Zone" })],
      }),
    );

    expect(markup).toContain("Nightly bugfix sweep");
    expect(markup).toContain("2026-06-11T01:00:00.000Z");
  });
});
