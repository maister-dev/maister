import type { SchedulerClockStatus } from "@/types/scheduler";

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-intl/server", () => ({
  getLocale: async () => "en-US",
  getTranslations: async () => (key: string) => key,
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en-US",
  useTranslations: () => (key: string) => key,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

import { SchedulerClockCard } from "@/components/admin/scheduler-clock-card";
import { SEEDED_SINGLETON_JOB_IDS } from "@/lib/scheduler/job-catalog";

const clock: SchedulerClockStatus = {
  cronTokenConfigured: false,
  driver: "fallback_timer",
  fallbackTimerEnabled: true,
  tickIntervalSeconds: 60,
  tickPath: "/api/cron/tick",
  health: {
    processId: 42,
    observedAt: "2026-09-22T10:00:00.000Z",
    activeCount: 0,
    lastStartedAt: "2026-09-22T09:59:00.000Z",
    lastFinishedAt: "2026-09-22T09:59:01.000Z",
    lastDurationMs: 1000,
    lastOutcome: "partial",
    skippedOverlapTotal: 2,
    skippedOverlapCurrentStreak: 0,
    skippedOverlapLastStreak: 2,
  },
};

describe("SchedulerClockCard", () => {
  it("renders all 9 singletons and distinguishes missing, never-run, disabled, and overdue states", async () => {
    const markup = renderToStaticMarkup(
      await SchedulerClockCard({
        clock,
        coreJobIds: SEEDED_SINGLETON_JOB_IDS,
        coreJobs: [
          {
            id: "system_sweep.default",
            jobKind: "system_sweep",
            cadenceIntervalSeconds: 60,
            nextRunAt: "2026-09-22T09:59:30.000Z",
            disabledAt: null,
            lastStartedAt: "2026-09-22T09:59:00.000Z",
            lastFinishedAt: "2026-09-22T09:59:01.000Z",
            lastStatus: "Failed",
            lastErrorCode: "SYSTEM_SWEEP_FAILED",
          },
          {
            id: "run_schedule.dispatcher",
            jobKind: "run_schedule",
            cadenceIntervalSeconds: 60,
            nextRunAt: "2026-09-22T10:01:00.000Z",
            disabledAt: null,
            lastStartedAt: null,
            lastFinishedAt: null,
            lastStatus: null,
            lastErrorCode: null,
          },
          {
            id: "agent_tick.dispatcher",
            jobKind: "agent_tick",
            cadenceIntervalSeconds: 60,
            nextRunAt: "2026-09-22T09:50:00.000Z",
            disabledAt: "2026-09-22T09:55:00.000Z",
            lastStartedAt: null,
            lastFinishedAt: null,
            lastStatus: null,
            lastErrorCode: null,
          },
        ],
      }),
    );

    for (const id of SEEDED_SINGLETON_JOB_IDS) {
      expect(markup).toContain(id);
    }
    expect(markup).toContain("60secondsSuffix");
    expect(markup).toContain("jobStatus.Failed");
    expect(markup).toContain("outcomes.partial");
    expect(markup).toContain("missingJob");
    expect(markup).toContain("disabled");
    expect(markup).toContain("never");
    expect(markup).toContain("SYSTEM_SWEEP_FAILED");
    expect(markup).toContain("overdue");
    expect(markup).toContain("Sep 22, 2026");
    expect(markup).toContain("UTC");

    // Verify a freshly seeded never-run singleton does NOT render "missingJob"
    const runScheduleRow = markup
      .split("<tr")
      .find((segment) => segment.includes("run_schedule.dispatcher"))!;

    expect(runScheduleRow).not.toContain("missingJob");
    expect(runScheduleRow).toContain("never");

    // Disabled singleton must not render overdue badge
    const agentTickRow = markup
      .split("<tr")
      .find((segment) => segment.includes("agent_tick.dispatcher"))!;

    expect(agentTickRow).toContain("disabled");
    expect(agentTickRow).not.toContain("overdue");
  });

  it("renders distinct warning and error glyphs for external_tick and missing_tick drivers", async () => {
    const externalMarkup = renderToStaticMarkup(
      await SchedulerClockCard({
        clock: {
          ...clock,
          cronTokenConfigured: true,
          driver: "external_tick",
        },
        coreJobIds: SEEDED_SINGLETON_JOB_IDS,
        coreJobs: [],
      }),
    );

    expect(externalMarkup).toContain("⚠ ");
    expect(externalMarkup).toContain("configured");

    const missingMarkup = renderToStaticMarkup(
      await SchedulerClockCard({
        clock: {
          ...clock,
          driver: "missing_tick",
        },
        coreJobIds: SEEDED_SINGLETON_JOB_IDS,
        coreJobs: [],
      }),
    );

    expect(missingMarkup).toContain("✗ ");
  });
});
