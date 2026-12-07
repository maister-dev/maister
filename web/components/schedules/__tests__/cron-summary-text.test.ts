import { describe, expect, it } from "vitest";

import {
  formatCronSummary,
  pad2,
} from "@/components/schedules/cron-summary-text";

const t = (key: string, values?: Record<string, string | number>): string => {
  if (!values) return key;
  const serialized = Object.entries(values)
    .map(([k, v]) => `${k}=${v}`)
    .join(",");

  return `${key}(${serialized})`;
};

describe("cron-summary-text", () => {
  it("pads single-digit numbers to two characters", () => {
    expect(pad2(0)).toBe("00");
    expect(pad2(7)).toBe("07");
    expect(pad2(12)).toBe("12");
  });

  it("covers all cron summary branches including empty, interval, daily, weekly, monthly, and custom", () => {
    expect(formatCronSummary("   ", t)).toBe("cron.emptyHint");
    expect(formatCronSummary("* * * * *", t)).toBe("cron.summary.everyMinute");
    expect(formatCronSummary("*/15 * * * *", t)).toBe(
      "cron.summary.everyMinutes(n=15)",
    );
    expect(formatCronSummary("5 * * * *", t)).toBe(
      "cron.summary.everyHour(minute=05)",
    );
    expect(formatCronSummary("30 */4 * * *", t)).toBe(
      "cron.summary.everyHours(n=4,minute=30)",
    );
    expect(formatCronSummary("0 9 * * *", t)).toBe(
      "cron.summary.dailyAt(time=09:00)",
    );
    expect(formatCronSummary("15 8 * * 1-5", t)).toBe(
      "cron.summary.weekdaysAt(time=08:15)",
    );
    expect(formatCronSummary("0 10 * * 0,6", t)).toBe(
      "cron.summary.weekendAt(time=10:00)",
    );
    expect(formatCronSummary("45 7 * * 0,1,3", t)).toBe(
      "cron.summary.weeklyAt(days=cron.daysShort.1, cron.daysShort.3, cron.daysShort.0,time=07:45)",
    );
    expect(formatCronSummary("0 6 15 * *", t)).toBe(
      "cron.summary.monthlyAt(day=15,time=06:00)",
    );
    expect(formatCronSummary("0 9,18 * * 1-5", t)).toBe(
      "cron.summary.customCron",
    );
  });
});
