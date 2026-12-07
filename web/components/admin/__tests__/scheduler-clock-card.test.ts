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
  it("keeps both core jobs visible and marks an enabled overdue job", async () => {
    const markup = renderToStaticMarkup(
      await SchedulerClockCard({
        clock,
        coreJobIds: ["system_sweep.default", "domain_event_dispatch.default"],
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
        ],
      }),
    );

    expect(markup).toContain("system_sweep.default");
    expect(markup).toContain("domain_event_dispatch.default");
    expect(markup).toContain("60s");
    expect(markup).toContain("edit");
    expect(markup).toContain("outcomes.partial");
    expect(markup).toContain("missingJob");
    expect(markup).toContain("SYSTEM_SWEEP_FAILED");
    expect(markup).toContain("42");
    expect(markup).toContain("overdue");
    expect(markup).toContain("Sep 22, 2026");
  });
});
