// Pure client-safe 5-field cron builder & Temporal preview engine (ADR-240).
// Deliberately has ZERO `server-only` and ZERO `croner` imports so it runs in
// both Server and Client Components while maintaining parity with `cron.ts`.

import { Temporal } from "@js-temporal/polyfill";

export type CronRhythmMode =
  | "interval"
  | "daily"
  | "weekly"
  | "monthly"
  | "cron";

export type CronIntervalUnit = "minutes" | "hours";

export type CronBuilderState =
  | {
      mode: "interval";
      unit: CronIntervalUnit;
      every: number;
      minuteOffset?: number;
    }
  | {
      mode: "daily";
      hour: number;
      minute: number;
    }
  | {
      mode: "weekly";
      days: number[];
      hour: number;
      minute: number;
    }
  | {
      mode: "monthly";
      dayOfMonth: number;
      hour: number;
      minute: number;
    }
  | {
      mode: "cron";
      raw: string;
    };

export type CronPowerTemplate = Readonly<{
  id:
    | "workHoursEvery15m"
    | "twiceDaily"
    | "every30m"
    | "quarterly"
    | "midnightDaily";
  cronExpr: string;
}>;

export const CRON_POWER_TEMPLATES: readonly CronPowerTemplate[] = [
  { id: "workHoursEvery15m", cronExpr: "*/15 9-18 * * 1-5" },
  { id: "twiceDaily", cronExpr: "0 9,18 * * *" },
  { id: "every30m", cronExpr: "*/30 * * * *" },
  { id: "quarterly", cronExpr: "0 9 1 1,4,7,10 *" },
  { id: "midnightDaily", cronExpr: "0 0 * * *" },
] as const;

export type CronPreviewErrorCode =
  | "empty"
  | "field_count"
  | "invalid_field"
  | "invalid_timezone"
  | "never_matches";

export type CronPreviewResult =
  | {
      ok: true;
      runs: string[];
      isHighFrequency: boolean;
      normalizedExpr: string;
      /**
       * True when the 5-field expression uses croner extended tokens (`L`, `#`,
       * `?`, `W`) that are accepted server-side by `croner` but are not expanded
       * in the lightweight client preview. UI shows a notice without blocking Save.
       */
      serverValidatedOnly?: boolean;
    }
  | {
      ok: false;
      errorCode: CronPreviewErrorCode;
      fieldIndex?: 0 | 1 | 2 | 3 | 4;
      message: string;
    };

const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_NAMES: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const DEFAULT_SCHEDULE_NAME = "Scheduled run";
const MAX_SCHEDULE_NAME_LENGTH = 120;
const HIGH_FREQUENCY_THRESHOLD_MS = 5 * 60 * 1000;
const MAX_SEARCH_YEARS = 16;

function debugLog(
  level: "debug" | "warn",
  scope: string,
  meta: Record<string, unknown>,
): void {
  if (typeof process === "undefined" || !process.env.DEBUG) return;
  // eslint-disable-next-line no-console -- DEBUG-gated pure client helper
  const writer = level === "warn" ? console.warn : console.debug;

  if (typeof writer === "function") {
    writer(`[${scope}]`, meta);
  }
}

export function deriveDefaultScheduleName(
  taskTitle: string | null | undefined,
): string {
  const trimmed = (taskTitle ?? "").trim();

  if (trimmed.length === 0) return DEFAULT_SCHEDULE_NAME;

  return (
    Array.from(trimmed).slice(0, MAX_SCHEDULE_NAME_LENGTH).join("").trim() ||
    DEFAULT_SCHEDULE_NAME
  );
}

function clampInt(value: number, min: number, max: number): number {
  const n = Math.trunc(Number.isFinite(value) ? value : min);

  return Math.min(max, Math.max(min, n));
}

function formatDayList(days: readonly number[]): string {
  const unique = [...new Set(days.map((d) => clampInt(d === 7 ? 0 : d, 0, 6)))].sort(
    (a, b) => a - b,
  );

  if (unique.length === 0) return "1";

  const ranges: string[] = [];
  let start = unique[0]!;
  let prev = start;

  for (let i = 1; i <= unique.length; i += 1) {
    const cur = unique[i];

    if (cur !== undefined && cur === prev + 1) {
      prev = cur;
      continue;
    }
    if (prev - start >= 2) {
      ranges.push(`${start}-${prev}`);
    } else if (prev > start) {
      ranges.push(`${start},${prev}`);
    } else {
      ranges.push(String(start));
    }
    if (cur !== undefined) {
      start = cur;
      prev = cur;
    }
  }

  return ranges.join(",");
}

export function buildCronFromState(state: CronBuilderState): string {
  switch (state.mode) {
    case "interval": {
      if (state.unit === "minutes") {
        const every = clampInt(state.every, 1, 59);

        return every === 1 ? "* * * * *" : `*/${every} * * * *`;
      }
      const every = clampInt(state.every, 1, 23);
      const offset = clampInt(state.minuteOffset ?? 0, 0, 59);

      return every === 1 ? `${offset} * * * *` : `${offset} */${every} * * *`;
    }
    case "daily": {
      const minute = clampInt(state.minute, 0, 59);
      const hour = clampInt(state.hour, 0, 23);

      return `${minute} ${hour} * * *`;
    }
    case "weekly": {
      const minute = clampInt(state.minute, 0, 59);
      const hour = clampInt(state.hour, 0, 23);
      const dow = formatDayList(state.days);

      return `${minute} ${hour} * * ${dow}`;
    }
    case "monthly": {
      const minute = clampInt(state.minute, 0, 59);
      const hour = clampInt(state.hour, 0, 23);
      const dom = clampInt(state.dayOfMonth, 1, 31);

      return `${minute} ${hour} ${dom} * *`;
    }
    case "cron":
      return state.raw;
  }
}

function parsePlainInt(token: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(token)) return null;
  const n = Number(token);

  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

function parseFieldAtom(
  raw: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  allowSevenAsZero = false,
): number | null {
  const upper = raw.toUpperCase();

  if (names && Object.hasOwn(names, upper)) {
    return names[upper]!;
  }
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);

  if (!Number.isInteger(n)) return null;
  if (allowSevenAsZero && n === 7) return 7;
  if (n < min || n > max) return null;

  return n;
}

type ParsedCronField = {
  values: number[];
  valueSet: Set<number>;
  isWildcard: boolean;
};

function parseCronField(
  token: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  isDow = false,
): ParsedCronField | null {
  if (token.length === 0) return null;
  const parts = token.split(",");
  const set = new Set<number>();

  for (const part of parts) {
    if (part.length === 0) return null;
    const slashParts = part.split("/");

    if (slashParts.length > 2) return null;

    const rangeExpr = slashParts[0]!;
    let step = 1;

    if (slashParts.length === 2) {
      const stepStr = slashParts[1]!;

      if (!/^\d+$/.test(stepStr)) return null;
      step = Number(stepStr);
      // Match croner@10 step upper bounds: minute 60, hour 24, dom 31, month 12, dow 7.
      const maxStep = max - min + 1;

      if (!Number.isInteger(step) || step <= 0 || step > maxStep) return null;
    }

    let start: number;
    let end: number;

    if (rangeExpr === "*") {
      start = min;
      end = max;
    } else if (rangeExpr.includes("-")) {
      const dashParts = rangeExpr.split("-");

      if (dashParts.length !== 2) return null;
      const s = parseFieldAtom(dashParts[0]!, min, max, names, isDow);
      const e = parseFieldAtom(dashParts[1]!, min, max, names, isDow);

      if (s === null || e === null) return null;
      // Match croner@10: allow named *-SUN wrapping to 7 (including SUN-SUN -> 0-7),
      // while rejecting numeric inverted ranges like 5-0.
      if (isDow && dashParts[1]!.toUpperCase() === "SUN") {
        start = s;
        end = 7;
      } else {
        start = s;
        end = e;
      }
      if (start > end) return null;
    } else {
      // Match croner@10: stepping with a numeric prefix (e.g. "5/10", "0/15") is rejected.
      if (slashParts.length === 2) return null;
      const single = parseFieldAtom(rangeExpr, min, max, names, isDow);

      if (single === null) return null;
      start = single;
      end = single;
    }

    for (let v = start; v <= end; v += step) {
      set.add(isDow && v === 7 ? 0 : v);
    }
  }

  if (set.size === 0) return null;

  const values = [...set].sort((a, b) => a - b);

  return {
    values,
    valueSet: set,
    isWildcard: token === "*",
  };
}

export function parseCronToState(cronExpr: string): CronBuilderState {
  const trimmed = cronExpr.trim();
  const fields = trimmed.split(/\s+/);

  if (fields.length !== 5) {
    debugLog("debug", "cron-builder.parse", {
      reason: "field_count",
      fieldCount: fields.length,
    });

    return { mode: "cron", raw: cronExpr };
  }

  const [minF, hourF, domF, monthF, dowF] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];

  // Every minute: * * * * *
  if (
    minF === "*" &&
    hourF === "*" &&
    domF === "*" &&
    monthF === "*" &&
    dowF === "*"
  ) {
    return { mode: "interval", unit: "minutes", every: 1 };
  }

  // Every N minutes: */N * * * *
  if (
    minF.startsWith("*/") &&
    hourF === "*" &&
    domF === "*" &&
    monthF === "*" &&
    dowF === "*"
  ) {
    const every = parsePlainInt(minF.slice(2), 1, 59);

    if (every !== null) {
      return { mode: "interval", unit: "minutes", every };
    }
  }

  // Every N hours: M * * * * or M */N * * *
  const plainMinute = parsePlainInt(minF, 0, 59);

  if (
    plainMinute !== null &&
    domF === "*" &&
    monthF === "*" &&
    dowF === "*"
  ) {
    if (hourF === "*") {
      return {
        mode: "interval",
        unit: "hours",
        every: 1,
        minuteOffset: plainMinute,
      };
    }
    if (hourF.startsWith("*/")) {
      const every = parsePlainInt(hourF.slice(2), 1, 23);

      if (every !== null) {
        return {
          mode: "interval",
          unit: "hours",
          every,
          minuteOffset: plainMinute,
        };
      }
    }
  }

  const plainHour = parsePlainInt(hourF, 0, 23);

  if (plainMinute !== null && plainHour !== null && monthF === "*") {
    // Daily: M H * * *
    if (domF === "*" && dowF === "*") {
      return { mode: "daily", hour: plainHour, minute: plainMinute };
    }

    // Weekly: M H * * DOW (without step syntax)
    if (domF === "*" && dowF !== "*" && !dowF.includes("/")) {
      const parsedDow = parseCronField(dowF, 0, 6, DOW_NAMES, true);

      if (parsedDow && parsedDow.values.length > 0 && parsedDow.values.length <= 7) {
        return {
          mode: "weekly",
          days: parsedDow.values,
          hour: plainHour,
          minute: plainMinute,
        };
      }
    }

    // Monthly: M H DOM * *
    if (dowF === "*") {
      const dom = parsePlainInt(domF, 1, 31);

      if (dom !== null) {
        return {
          mode: "monthly",
          dayOfMonth: dom,
          hour: plainHour,
          minute: plainMinute,
        };
      }
    }
  }

  debugLog("debug", "cron-builder.parse", {
    reason: "raw_cron_fallback",
  });

  return { mode: "cron", raw: cronExpr };
}

function isValidIanaTimezone(timezone: string): boolean {
  if (timezone.trim().length === 0) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });

    return true;
  } catch {
    return false;
  }
}

function daysInMonth(year: number, month: number): number {
  return Temporal.PlainYearMonth.from({ year, month }).daysInMonth;
}

function dayMatches(
  year: number,
  month: number,
  day: number,
  dom: ParsedCronField,
  dow: ParsedCronField,
): boolean {
  const domMatch = dom.valueSet.has(day);
  // Temporal dayOfWeek: 1=Mon..7=Sun -> cron 0=Sun..6=Sat
  const plainDate = Temporal.PlainDate.from({ year, month, day });
  const cronDow = plainDate.dayOfWeek % 7;
  const dowMatch = dow.valueSet.has(cronDow);

  if (!dom.isWildcard && !dow.isWildcard) {
    return domMatch || dowMatch;
  }

  return domMatch && dowMatch;
}

export function previewCronSchedule(
  cronExpr: string,
  timezone: string,
  options?: { count?: number; from?: Date },
): CronPreviewResult {
  const trimmed = cronExpr.trim();

  if (trimmed.length === 0) {
    return {
      ok: false,
      errorCode: "empty",
      message: "Cron expression cannot be empty",
    };
  }

  if (!isValidIanaTimezone(timezone)) {
    debugLog("debug", "cron-builder.preview", {
      errorCode: "invalid_timezone",
    });

    return {
      ok: false,
      errorCode: "invalid_timezone",
      message: `Unknown IANA timezone: ${timezone}`,
    };
  }

  const fields = trimmed.split(/\s+/);

  if (fields.length !== 5) {
    debugLog("debug", "cron-builder.preview", {
      errorCode: "field_count",
      fieldCount: fields.length,
    });

    return {
      ok: false,
      errorCode: "field_count",
      message: "Cron expression must have exactly 5 fields",
    };
  }

  const fieldSpecs: Array<{
    index: 0 | 1 | 2 | 3 | 4;
    min: number;
    max: number;
    names?: Readonly<Record<string, number>>;
    isDow?: boolean;
  }> = [
    { index: 0, min: 0, max: 59 },
    { index: 1, min: 0, max: 23 },
    { index: 2, min: 1, max: 31 },
    { index: 3, min: 1, max: 12, names: MONTH_NAMES },
    { index: 4, min: 0, max: 6, names: DOW_NAMES, isDow: true },
  ];

  const parsedFields: ParsedCronField[] = [];
  let usesExtendedCronerSyntax = false;

  for (const spec of fieldSpecs) {
    const rawToken = fields[spec.index]!;
    const parsed = parseCronField(
      rawToken,
      spec.min,
      spec.max,
      spec.names,
      Boolean(spec.isDow),
    );

    if (!parsed) {
      const parts = rawToken.split(",");
      const isExtendedDomPart = (part: string): boolean => {
        if (/^(\?|L|LW|0?[1-9]W|[12]\dW|3[01]W)$/i.test(part)) return true;
        if (/L$/i.test(part)) {
          const base = part.slice(0, -1);

          return (
            base.length > 0 &&
            parseCronField(base, spec.min, spec.max, spec.names, false) !== null
          );
        }

        return (
          parseCronField(part, spec.min, spec.max, spec.names, false) !== null
        );
      };
      const isExtendedDom =
        spec.index === 2 && parts.length > 0 && parts.every(isExtendedDomPart);
      const isExtendedDowBase = (base: string): boolean =>
        /^([0-7]|SUN|MON|TUE|WED|THU|FRI|SAT)(?:-([0-7]|SUN|MON|TUE|WED|THU|FRI|SAT)(?:\/[1-9]\d*)?)?$/i.test(
          base,
        ) && parseCronField(base, spec.min, spec.max, spec.names, true) !== null;
      const isExtendedDowPart = (part: string): boolean => {
        if (part === "?") return true;
        const hashMatch = /^(.+)#([1-5])$/i.exec(part);

        if (hashMatch) {
          return isExtendedDowBase(hashMatch[1]!);
        }
        if (/L$/i.test(part)) {
          return isExtendedDowBase(part.slice(0, -1));
        }

        return (
          parseCronField(part, spec.min, spec.max, spec.names, true) !== null
        );
      };
      const isExtendedDow =
        spec.index === 4 &&
        parts.length > 0 &&
        parts.every(isExtendedDowPart);

      if (isExtendedDom || isExtendedDow) {
        usesExtendedCronerSyntax = true;
        continue;
      }

      debugLog("debug", "cron-builder.preview", {
        errorCode: "invalid_field",
        fieldIndex: spec.index,
      });

      return {
        ok: false,
        errorCode: "invalid_field",
        fieldIndex: spec.index,
        message: `Invalid cron field #${spec.index + 1}: ${fields[spec.index]}`,
      };
    }
    parsedFields.push(parsed);
  }

  if (usesExtendedCronerSyntax) {
    return {
      ok: true,
      runs: [],
      isHighFrequency: false,
      normalizedExpr: fields.join(" "),
      serverValidatedOnly: true,
    };
  }

  const [minuteField, hourField, domField, monthField, dowField] = parsedFields as [
    ParsedCronField,
    ParsedCronField,
    ParsedCronField,
    ParsedCronField,
    ParsedCronField,
  ];

  const desiredCount = clampInt(options?.count ?? 3, 1, 10);
  const searchCount = Math.max(desiredCount, 2);
  const fromDate = options?.from ?? new Date();
  const fromMs = fromDate.getTime();

  if (Number.isNaN(fromMs)) {
    return {
      ok: false,
      errorCode: "never_matches",
      message: "Invalid preview reference time",
    };
  }
  const startZdt = Temporal.Instant.fromEpochMilliseconds(fromMs).toZonedDateTimeISO(
    timezone,
  );
  const maxYear = startZdt.year + MAX_SEARCH_YEARS;

  const runs: string[] = [];
  const seenInstants = new Set<number>();

  let year = startZdt.year;
  let month = startZdt.month;
  let day = startZdt.day;
  let minHour = startZdt.hour;
  let minMinute = startZdt.minute;

  outer: while (year <= maxYear) {
    for (const m of monthField.values) {
      if (year === startZdt.year && m < month) continue;
      const maxDay = daysInMonth(year, m);
      const startDay = year === startZdt.year && m === month ? day : 1;

      for (let d = startDay; d <= maxDay; d += 1) {
        if (!dayMatches(year, m, d, domField, dowField)) continue;

        const isStartDay =
          year === startZdt.year && m === month && d === day;
        const dayCandidates: number[] = [];

        for (const h of hourField.values) {
          if (isStartDay && h < minHour) continue;

          for (const min of minuteField.values) {
            if (isStartDay && h === minHour && min < minMinute) continue;

            const zdt = Temporal.ZonedDateTime.from(
              {
                timeZone: timezone,
                year,
                month: m,
                day: d,
                hour: h,
                minute: min,
                second: 0,
                millisecond: 0,
              },
              { disambiguation: "compatible" },
            );
            const candidateMs = Number(zdt.epochMilliseconds);

            if (candidateMs <= fromMs) continue;
            if (seenInstants.has(candidateMs)) continue;

            seenInstants.add(candidateMs);
            dayCandidates.push(candidateMs);
          }
        }

        // Sub-hour DST spring-forward transitions (e.g., Australia/Lord_Howe
        // +30m) can shift an earlier wall-clock minute past a later valid
        // minute on the same day. Sort each day's resolved instants before
        // appending so `runs` stays strictly chronological and `gapMs` >= 0.
        dayCandidates.sort((a, b) => a - b);

        for (const candidateMs of dayCandidates) {
          runs.push(new Date(candidateMs).toISOString());
          if (runs.length >= searchCount) {
            break outer;
          }
        }
      }
    }
    year += 1;
    month = 1;
    day = 1;
    minHour = 0;
    minMinute = 0;
  }

  if (runs.length === 0) {
    debugLog("warn", "cron-builder.preview", {
      errorCode: "never_matches",
      horizonYears: MAX_SEARCH_YEARS,
    });

    return {
      ok: false,
      errorCode: "never_matches",
      message: "Cron expression never matches within the scheduling horizon",
    };
  }

  let isHighFrequency = false;

  if (runs.length >= 2) {
    const gapMs = new Date(runs[1]!).getTime() - new Date(runs[0]!).getTime();

    isHighFrequency = gapMs < HIGH_FREQUENCY_THRESHOLD_MS;
  }

  return {
    ok: true,
    runs: runs.slice(0, desiredCount),
    isHighFrequency,
    normalizedExpr: fields.join(" "),
  };
}
