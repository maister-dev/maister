import { describe, expect, it } from "vitest";

import {
  nextFireAt,
  validateCronExpression,
} from "@/lib/run-schedules/cron";
import {
  CRON_POWER_TEMPLATES,
  buildCronFromState,
  deriveDefaultScheduleName,
  parseCronToState,
  previewCronSchedule,
  type CronBuilderState,
} from "@/lib/run-schedules/cron-builder";

describe("parseCronToState & buildCronFromState", () => {
  it("round-trips interval minutes and hours states", () => {
    const cases: Array<{ cron: string; state: CronBuilderState }> = [
      {
        cron: "* * * * *",
        state: { mode: "interval", unit: "minutes", every: 1 },
      },
      {
        cron: "*/15 * * * *",
        state: { mode: "interval", unit: "minutes", every: 15 },
      },
      {
        cron: "0 * * * *",
        state: { mode: "interval", unit: "hours", every: 1, minuteOffset: 0 },
      },
      {
        cron: "30 */4 * * *",
        state: { mode: "interval", unit: "hours", every: 4, minuteOffset: 30 },
      },
    ];

    for (const c of cases) {
      expect(parseCronToState(c.cron)).toEqual(c.state);
      expect(buildCronFromState(c.state)).toBe(c.cron);
    }
  });

  it("round-trips daily, weekly (including ranges & names), and monthly states", () => {
    expect(parseCronToState("0 9 * * *")).toEqual({
      mode: "daily",
      hour: 9,
      minute: 0,
    });
    expect(buildCronFromState({ mode: "daily", hour: 9, minute: 0 })).toBe(
      "0 9 * * *",
    );

    expect(parseCronToState("15 8 * * 1-5")).toEqual({
      mode: "weekly",
      days: [1, 2, 3, 4, 5],
      hour: 8,
      minute: 15,
    });
    expect(
      buildCronFromState({
        mode: "weekly",
        days: [1, 2, 3, 4, 5],
        hour: 8,
        minute: 15,
      }),
    ).toBe("15 8 * * 1-5");

    expect(parseCronToState("0 10 * * MON,WED,FRI")).toEqual({
      mode: "weekly",
      days: [1, 3, 5],
      hour: 10,
      minute: 0,
    });
    expect(
      buildCronFromState({
        mode: "weekly",
        days: [1, 3, 5],
        hour: 10,
        minute: 0,
      }),
    ).toBe("0 10 * * 1,3,5");

    // Sunday 7 normalizes to 0
    expect(parseCronToState("0 18 * * 7")).toEqual({
      mode: "weekly",
      days: [0],
      hour: 18,
      minute: 0,
    });

    expect(parseCronToState("45 6 15 * *")).toEqual({
      mode: "monthly",
      dayOfMonth: 15,
      hour: 6,
      minute: 45,
    });
    expect(
      buildCronFromState({
        mode: "monthly",
        dayOfMonth: 15,
        hour: 6,
        minute: 45,
      }),
    ).toBe("45 6 15 * *");
  });

  it("preserves exotic or complex cron expressions verbatim in cron mode", () => {
    const exotic = [
      "*/15 9-18 * * 1-5",
      "0 9,18 * * *",
      "0 9 1 1,4,7,10 *",
      "0 9 15 * 1",
      "0 2,14 * 1-6 1-5",
    ];

    for (const expr of exotic) {
      const parsed = parseCronToState(expr);

      expect(parsed).toEqual({ mode: "cron", raw: expr });
      expect(buildCronFromState(parsed)).toBe(expr);
    }
  });

  it("ships valid power-user templates", () => {
    expect(CRON_POWER_TEMPLATES.length).toBeGreaterThanOrEqual(4);
    for (const tpl of CRON_POWER_TEMPLATES) {
      const preview = previewCronSchedule(tpl.cronExpr, "UTC", {
        count: 3,
        from: new Date("2026-06-10T08:00:00.000Z"),
      });

      expect(preview.ok).toBe(true);
    }
  });
});

describe("deriveDefaultScheduleName", () => {
  it("derives deterministically from task title without embedding cronExpr", () => {
    expect(deriveDefaultScheduleName("  Nightly dependency audit  ")).toBe(
      "Nightly dependency audit",
    );
    expect(deriveDefaultScheduleName("")).toBe("Scheduled run");
    expect(deriveDefaultScheduleName("   ")).toBe("Scheduled run");
    expect(deriveDefaultScheduleName(null)).toBe("Scheduled run");
    expect(deriveDefaultScheduleName(undefined)).toBe("Scheduled run");

    const longTitle = "A".repeat(150);

    expect(deriveDefaultScheduleName(longTitle)).toHaveLength(120);
  });
});

describe("previewCronSchedule parity against croner nextFireAt", () => {
  const parityMatrix: Array<{
    label: string;
    expr: string;
    timezone: string;
    from: string;
  }> = [
    {
      label: "hourly preset",
      expr: "0 * * * *",
      timezone: "UTC",
      from: "2026-06-10T08:15:30.000Z",
    },
    {
      label: "daily Moscow",
      expr: "0 9 * * *",
      timezone: "Europe/Moscow",
      from: "2026-06-10T08:00:00.000Z",
    },
    {
      label: "work hours step-range",
      expr: "*/15 9-18 * * 1-5",
      timezone: "Europe/Berlin",
      from: "2026-06-12T17:50:00.000Z",
    },
    {
      label: "twice daily list",
      expr: "0 9,18 * * *",
      timezone: "America/New_York",
      from: "2026-06-10T14:00:00.000Z",
    },
    {
      label: "quarterly month list",
      expr: "0 9 1 1,4,7,10 *",
      timezone: "UTC",
      from: "2026-05-01T00:00:00.000Z",
    },
    {
      label: "Sunday as 7",
      expr: "0 9 * * 7",
      timezone: "UTC",
      from: "2026-06-10T08:00:00.000Z",
    },
    {
      label: "3-letter weekday and month names",
      expr: "30 14 * JAN,JUN MON-FRI",
      timezone: "UTC",
      from: "2026-06-12T15:00:00.000Z",
    },
    {
      label: "DOM + DOW OR-semantics",
      expr: "0 9 15 * 1",
      timezone: "UTC",
      from: "2026-06-10T00:00:00.000Z",
    },
    {
      label: "leap day Feb 29",
      expr: "0 0 29 2 *",
      timezone: "UTC",
      from: "2026-03-01T00:00:00.000Z",
    },
    {
      label: "DST spring-forward Europe/Berlin",
      expr: "30 2 * * *",
      timezone: "Europe/Berlin",
      from: "2026-03-29T00:30:00.000Z",
    },
    {
      label: "DST fall-back Europe/Berlin",
      expr: "30 2 * * *",
      timezone: "Europe/Berlin",
      from: "2026-10-25T00:00:00.000Z",
    },
    {
      label: "DST spring-forward America/New_York",
      expr: "30 2 * * *",
      timezone: "America/New_York",
      from: "2026-03-08T05:00:00.000Z",
    },
    {
      label: "DST fall-back America/New_York",
      expr: "30 1 * * *",
      timezone: "America/New_York",
      from: "2026-11-01T04:00:00.000Z",
    },
  ];

  for (const row of parityMatrix) {
    it(`matches croner nextFireAt for ${row.label} (${row.expr} @ ${row.timezone})`, () => {
      const from = new Date(row.from);
      const expectedFirst = nextFireAt(row.expr, row.timezone, from);
      const expectedSecond = nextFireAt(row.expr, row.timezone, expectedFirst);
      const expectedThird = nextFireAt(row.expr, row.timezone, expectedSecond);
      const preview = previewCronSchedule(row.expr, row.timezone, {
        count: 3,
        from,
      });

      expect(preview.ok).toBe(true);
      if (!preview.ok) return;
      expect(preview.runs).toHaveLength(3);
      expect(preview.runs[0]).toBe(expectedFirst.toISOString());
      expect(preview.runs[1]).toBe(expectedSecond.toISOString());
      expect(preview.runs[2]).toBe(expectedThird.toISOString());
    });
  }

  it("flags high-frequency schedules (< 5 min interval) even when count=1", () => {
    const from = new Date("2026-06-10T08:00:00.000Z");
    const fast = previewCronSchedule("*/4 * * * *", "UTC", { count: 1, from });
    const boundary = previewCronSchedule("*/5 * * * *", "UTC", { count: 1, from });
    const slow = previewCronSchedule("*/15 * * * *", "UTC", { count: 3, from });

    expect(fast.ok && fast.isHighFrequency).toBe(true);
    expect(fast.ok && fast.runs).toHaveLength(1);
    expect(boundary.ok && boundary.isHighFrequency).toBe(false);
    expect(slow.ok && slow.isHighFrequency).toBe(false);
  });

  it("rejects syntax that croner@10 refuses (numeric-prefix step, numeric 5-0 DOW, step > max)", () => {
    const invalidForCroner = [
      "5/10 * * * *",
      "0/15 * * * *",
      "0 9 * * 5-0",
      "*/100 * * * *",
      "0 0 1-31/40 * *",
      "0 0 * * 0-6/10",
    ];

    const from = new Date("2026-06-10T00:00:00.000Z");

    for (const expr of invalidForCroner) {
      expect(() => nextFireAt(expr, "UTC", from)).toThrow();
      const preview = previewCronSchedule(expr, "UTC", { from });

      expect(preview.ok, `expected previewCronSchedule to reject ${expr}`).toBe(
        false,
      );
    }
  });

  it("matches croner@10 on extended tokens (L, LW, 1..31W, #, ?), step upper bounds, and SUN-SUN while rejecting L-N/0W/32W", () => {
    const from = new Date("2026-06-10T00:00:00.000Z");

    // Server-validated passthrough expressions accepted by croner@10
    for (const expr of [
      "0 9 L * *",
      "0 9 LW * *",
      "0 9 15W * *",
      "0 9 * * 1#1",
      "0 9 * * 5L",
      "0 9 ? * 1",
    ]) {
      expect(nextFireAt(expr, "UTC", from)).toBeInstanceOf(Date);
      const preview = previewCronSchedule(expr, "UTC", { from });

      expect(preview.ok, `expected previewCronSchedule to accept ${expr}`).toBe(
        true,
      );
      if (preview.ok) {
        expect(preview.serverValidatedOnly).toBe(true);
        expect(preview.runs).toEqual([]);
      }
    }

    // Invalid extended DOM expressions rejected by BOTH croner@10 and cron-builder
    for (const expr of [
      "0 9 L-3 * *",
      "0 9 0W * *",
      "0 9 32W * *",
      "0 9 99W * *",
    ]) {
      expect(() => nextFireAt(expr, "UTC", from)).toThrow();
      const preview = previewCronSchedule(expr, "UTC", { from });

      expect(preview.ok, `expected previewCronSchedule to reject ${expr}`).toBe(
        false,
      );
    }

    // Valid croner@10 step upper bounds (60, 24, 7) and SUN-SUN
    for (const expr of [
      "*/60 * * * *",
      "0 */24 * * *",
      "0 0 * * */7",
      "0 9 * * SUN-SUN",
    ]) {
      const serverNext = nextFireAt(expr, "UTC", from);
      const preview = previewCronSchedule(expr, "UTC", { from, count: 1 });

      expect(preview.ok, `expected previewCronSchedule to accept ${expr}`).toBe(
        true,
      );
      if (preview.ok) {
        expect(preview.runs[0]).toBe(serverNext.toISOString());
      }
    }

    // Impossible calendar date returns MaisterError("CONFIG") instead of RangeError stack overflow
    expect(() => validateCronExpression("0 9 31 4,6,9,11 *", "UTC")).toThrow(
      /invalid cron|never matches/i,
    );

    // deriveDefaultScheduleName never bisects a UTF-16 surrogate pair at char 120
    const emojiTitle = `${"a".repeat(119)}🚀tail`;
    const derived = deriveDefaultScheduleName(emojiTitle);

    expect(Array.from(derived).length).toBeLessThanOrEqual(120);
    expect(derived).toBe(`${"a".repeat(119)}🚀`);
  });

  it("reports field-level errors, invalid timezone, invalid reference Date, and impossible-date refusal", () => {
    const badCount = previewCronSchedule("0 0 3 * * *", "UTC");

    expect(badCount.ok).toBe(false);
    if (!badCount.ok) expect(badCount.errorCode).toBe("field_count");

    const badHour = previewCronSchedule("0 25 * * *", "UTC");

    expect(badHour.ok).toBe(false);
    if (!badHour.ok) {
      expect(badHour.errorCode).toBe("invalid_field");
      expect(badHour.fieldIndex).toBe(1);
    }

    const badTz = previewCronSchedule("0 9 * * *", "Mars/Olympus");

    expect(badTz.ok).toBe(false);
    if (!badTz.ok) expect(badTz.errorCode).toBe("invalid_timezone");

    const badFrom = previewCronSchedule("0 9 * * *", "UTC", {
      from: new Date(Number.NaN),
    });

    expect(badFrom.ok).toBe(false);

    const impossible = previewCronSchedule("0 0 31 2 *", "UTC", {
      from: new Date("2026-06-10T00:00:00.000Z"),
    });

    expect(impossible.ok).toBe(false);
    if (!impossible.ok) expect(impossible.errorCode).toBe("never_matches");
  });

  it("keeps runs chronological without false high-frequency flag on sub-hour DST spring-forward and matches croner@10 extended DOW L rules", () => {
    const lordHowe = previewCronSchedule("25,35 2 * * *", "Australia/Lord_Howe", {
      count: 3,
      from: new Date("2026-10-03T15:00:00.000Z"),
    });

    expect(lordHowe.ok).toBe(true);
    if (lordHowe.ok) {
      expect(lordHowe.runs).toEqual([
        "2026-10-03T15:35:00.000Z",
        "2026-10-03T15:55:00.000Z",
        "2026-10-04T15:25:00.000Z",
      ]);
      expect(lordHowe.isHighFrequency).toBe(false);
    }

    // Inverted L / # ranges and invalid DOM L bounds must be rejected (matching croner@10)
    const refFrom = new Date("2026-06-10T00:00:00.000Z");

    for (const invalidExpr of [
      "0 9 * * 5-1L",
      "0 9 * * FRI-MONL",
      "0 9 * * 7-0L",
      "0 9 * * 5-1#2",
      "0 9 32L * *",
      "0 9 0L * *",
    ]) {
      expect(() => nextFireAt(invalidExpr, "UTC", refFrom), invalidExpr).toThrow();
      expect(previewCronSchedule(invalidExpr, "UTC", { from: refFrom }).ok, invalidExpr).toBe(false);
    }

    // Valid croner@10 extended L / W / # forms pass through as serverValidatedOnly
    for (const validExtended of [
      "0 9 * * 1-5/2L",
      "0 9 * * 1-5#2",
      "0 9 * * MON-FRI#2",
      "0 9 01W * *",
      "0 9 5L * *",
      "0 9 1-5L * *",
    ]) {
      expect(nextFireAt(validExtended, "UTC", refFrom), validExtended).toBeInstanceOf(Date);
      const preview = previewCronSchedule(validExtended, "UTC", { from: refFrom });

      expect(preview.ok, validExtended).toBe(true);
      if (preview.ok) {
        expect(preview.serverValidatedOnly).toBe(true);
      }
      expect(() => validateCronExpression(validExtended, "UTC")).not.toThrow();
    }

    // Non-finite count falls back cleanly without scanning 16 years
    const nanCount = previewCronSchedule("0 9 * * *", "UTC", {
      count: Number.NaN,
      from: refFrom,
    });

    expect(nanCount.ok).toBe(true);
    if (nanCount.ok) {
      expect(nanCount.runs).toHaveLength(1);
    }
  });
});
