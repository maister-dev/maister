import { describe, expect, it } from "vitest";

import {
  filterTimezoneOptions,
  formatUtcOffset,
  listTimezoneOptions,
} from "@/lib/run-schedules/timezones";

describe("timezones helper", () => {
  it("pins browser timezone and UTC first without duplicates", () => {
    const list = listTimezoneOptions({
      browserTimezone: "Europe/Moscow",
      at: new Date("2026-06-10T12:00:00.000Z"),
    });

    expect(list[0]?.id).toBe("Europe/Moscow");
    expect(list[0]?.pinned).toBe(true);
    expect(list[1]?.id).toBe("UTC");
    expect(list[1]?.pinned).toBe(true);

    const ids = list.map((o) => o.id);

    expect(new Set(ids).size).toBe(ids.length);
  });

  it("deduplicates when browser timezone is already UTC", () => {
    const list = listTimezoneOptions({
      browserTimezone: "UTC",
      at: new Date("2026-06-10T12:00:00.000Z"),
    });

    expect(list[0]?.id).toBe("UTC");
    expect(list.filter((o) => o.id === "UTC")).toHaveLength(1);
  });

  it("formats UTC offsets cleanly including half-hour offsets", () => {
    const moscow = formatUtcOffset(
      "Europe/Moscow",
      new Date("2026-06-10T12:00:00.000Z"),
    );

    expect(moscow.offsetLabel).toBe("UTC+3");
    expect(moscow.offsetMinutes).toBe(180);

    const kolkata = formatUtcOffset(
      "Asia/Kolkata",
      new Date("2026-06-10T12:00:00.000Z"),
    );

    expect(kolkata.offsetLabel).toBe("UTC+5:30");
    expect(kolkata.offsetMinutes).toBe(330);

    const utc = formatUtcOffset("UTC", new Date("2026-06-10T12:00:00.000Z"));

    expect(utc.offsetLabel).toBe("UTC");
    expect(utc.offsetMinutes).toBe(0);

    const nySummer = formatUtcOffset(
      "America/New_York",
      new Date("2026-06-10T12:00:00.000Z"),
    );
    const nyWinter = formatUtcOffset(
      "America/New_York",
      new Date("2026-01-10T12:00:00.000Z"),
    );

    expect(nySummer.offsetLabel).toBe("UTC-4");
    expect(nySummer.offsetMinutes).toBe(-240);
    expect(nyWinter.offsetLabel).toBe("UTC-5");
    expect(nyWinter.offsetMinutes).toBe(-300);

    const stJohns = formatUtcOffset(
      "America/St_Johns",
      new Date("2026-01-10T12:00:00.000Z"),
    );

    expect(stJohns.offsetLabel).toBe("UTC-3:30");
    expect(stJohns.offsetMinutes).toBe(-210);

    const fallback = formatUtcOffset(
      "Mars/Olympus",
      new Date("2026-06-10T12:00:00.000Z"),
    );

    expect(fallback.offsetLabel).toBe("UTC");
    expect(fallback.offsetMinutes).toBe(0);
  });

  it("filters case-insensitively by IANA id, space-separated city, and offset", () => {
    const list = listTimezoneOptions({
      browserTimezone: "UTC",
      at: new Date("2026-06-10T12:00:00.000Z"),
    });

    expect(
      filterTimezoneOptions(list, "new york").some(
        (o) => o.id === "America/New_York",
      ),
    ).toBe(true);
    expect(
      filterTimezoneOptions(list, "utc+3").some(
        (o) => o.id === "Europe/Moscow",
      ),
    ).toBe(true);
    expect(filterTimezoneOptions(list, "")).toHaveLength(list.length);
  });
});
