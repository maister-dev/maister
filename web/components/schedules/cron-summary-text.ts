// Shared localized human-readable cron summary formatter (DRY across
// CronScheduleBuilder, AutomationsPanel, AgentsAttachPanel, AgentView,
// and SchedulerRunSchedulesOverview).

import { parseCronToState } from "@/lib/run-schedules/cron-builder";

export type ScheduleSummaryTranslator = (
  key: string,
  values?: Record<string, string | number>,
) => string;

export function pad2(n: number): string {
  return String(Math.max(0, Math.trunc(n))).padStart(2, "0");
}

function sameDays(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * Formats a 5-field cron expression into a localized human-readable description
 * using keys under the `"scheduleBuilder"` translation namespace.
 */
export function formatCronSummary(
  cronExpr: string,
  t: ScheduleSummaryTranslator,
): string {
  const trimmed = cronExpr.trim();

  if (trimmed.length === 0) return t("cron.emptyHint");

  const state = parseCronToState(trimmed);

  switch (state.mode) {
    case "interval": {
      if (state.unit === "minutes") {
        return state.every === 1
          ? t("cron.summary.everyMinute")
          : t("cron.summary.everyMinutes", { n: state.every });
      }
      const minute = pad2(state.minuteOffset ?? 0);

      return state.every === 1
        ? t("cron.summary.everyHour", { minute })
        : t("cron.summary.everyHours", { n: state.every, minute });
    }
    case "daily": {
      const time = `${pad2(state.hour)}:${pad2(state.minute)}`;

      return t("cron.summary.dailyAt", { time });
    }
    case "weekly": {
      const time = `${pad2(state.hour)}:${pad2(state.minute)}`;
      const sorted = [...state.days].sort((a, b) => a - b);

      if (sameDays(sorted, [0, 1, 2, 3, 4, 5, 6])) {
        return t("cron.summary.dailyAt", { time });
      }
      if (sameDays(sorted, [1, 2, 3, 4, 5])) {
        return t("cron.summary.weekdaysAt", { time });
      }
      if (sameDays(sorted, [0, 6])) {
        return t("cron.summary.weekendAt", { time });
      }
      // Order Mon..Sat, Sun for human readability
      const displayOrder = [1, 2, 3, 4, 5, 6, 0].filter((d) =>
        sorted.includes(d),
      );
      const days = displayOrder.map((d) => t(`cron.daysShort.${d}`)).join(", ");

      return t("cron.summary.weeklyAt", { days, time });
    }
    case "monthly": {
      const time = `${pad2(state.hour)}:${pad2(state.minute)}`;

      return t("cron.summary.monthlyAt", { day: state.dayOfMonth, time });
    }
    case "cron":
      return t("cron.summary.customCron");
  }
}
