// Pure client-safe IANA timezone catalog & offset formatter (ADR-240).

import { Temporal } from "@js-temporal/polyfill";

export type TimezoneOption = Readonly<{
  id: string;
  label: string;
  offsetLabel: string;
  offsetMinutes: number;
  pinned?: boolean;
}>;

const FALLBACK_TIMEZONES = [
  "UTC",
  "Europe/Moscow",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Amsterdam",
  "Europe/Paris",
  "Europe/Warsaw",
  "Europe/Istanbul",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Toronto",
  "America/Sao_Paulo",
  "Asia/Dubai",
  "Asia/Almaty",
  "Asia/Kolkata",
  "Asia/Bangkok",
  "Asia/Singapore",
  "Asia/Shanghai",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Australia/Sydney",
  "Pacific/Auckland",
] as const;

export function getBrowserTimezone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

    if (zone && isSupportedTimezone(zone)) {
      return zone;
    }
  } catch {
    // Fall through to UTC
  }

  return "UTC";
}

function isSupportedTimezone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });

    return true;
  } catch {
    return false;
  }
}

export function formatUtcOffset(
  timezone: string,
  at: Date = new Date(),
): { offsetLabel: string; offsetMinutes: number } {
  try {
    const zdt = Temporal.Instant.fromEpochMilliseconds(
      at.getTime(),
    ).toZonedDateTimeISO(timezone);
    const offsetMinutes = Math.round(zdt.offsetNanoseconds / 60_000_000_000);

    if (offsetMinutes === 0) {
      return { offsetLabel: "UTC", offsetMinutes: 0 };
    }

    const sign = offsetMinutes > 0 ? "+" : "-";
    const abs = Math.abs(offsetMinutes);
    const hours = Math.floor(abs / 60);
    const minutes = abs % 60;
    const offsetLabel =
      minutes === 0
        ? `UTC${sign}${hours}`
        : `UTC${sign}${hours}:${String(minutes).padStart(2, "0")}`;

    return { offsetLabel, offsetMinutes };
  } catch {
    return { offsetLabel: "UTC", offsetMinutes: 0 };
  }
}

function supportedIanaZones(): string[] {
  const intlWithSupported = Intl as typeof Intl & {
    supportedValuesOf?: (key: "timeZone") => string[];
  };

  if (typeof intlWithSupported.supportedValuesOf === "function") {
    try {
      const zones = intlWithSupported.supportedValuesOf("timeZone");

      if (zones.length > 0) return zones;
    } catch {
      // Fall back to curated list
    }
  }

  return [...FALLBACK_TIMEZONES];
}

function buildOption(
  id: string,
  at: Date,
  pinned: boolean,
): TimezoneOption {
  const { offsetLabel, offsetMinutes } = formatUtcOffset(id, at);
  const label = id === "UTC" ? "UTC" : `${id} (${offsetLabel})`;

  return {
    id,
    label,
    offsetLabel,
    offsetMinutes,
    ...(pinned ? { pinned: true } : {}),
  };
}

const TIMEZONE_CATALOG_CACHE = new Map<string, readonly TimezoneOption[]>();
const MAX_TIMEZONE_CACHE_ENTRIES = 16;

export function listTimezoneOptions(options?: {
  browserTimezone?: string;
  at?: Date;
}): TimezoneOption[] {
  const hasExplicitAt = options?.at !== undefined;
  const at = options?.at ?? new Date();
  const browserTz = options?.browserTimezone ?? getBrowserTimezone();
  const cacheKey = hasExplicitAt
    ? null
    : `${browserTz}|${Math.floor(at.getTime() / 3_600_000)}`;

  if (cacheKey !== null) {
    const cached = TIMEZONE_CATALOG_CACHE.get(cacheKey);

    if (cached) return [...cached];
  }

  const seen = new Set<string>();
  const result: TimezoneOption[] = [];

  const pushUnique = (zone: string, pinned: boolean): void => {
    if (!zone || seen.has(zone) || !isSupportedTimezone(zone)) return;
    seen.add(zone);
    result.push(buildOption(zone, at, pinned));
  };

  pushUnique(browserTz, true);
  pushUnique("UTC", true);

  for (const zone of supportedIanaZones()) {
    pushUnique(zone, false);
  }

  if (cacheKey !== null) {
    if (TIMEZONE_CATALOG_CACHE.size >= MAX_TIMEZONE_CACHE_ENTRIES) {
      const oldestKey = TIMEZONE_CATALOG_CACHE.keys().next().value;

      if (oldestKey !== undefined) TIMEZONE_CATALOG_CACHE.delete(oldestKey);
    }
    TIMEZONE_CATALOG_CACHE.set(cacheKey, result);
  }

  return [...result];
}

export function filterTimezoneOptions(
  options: readonly TimezoneOption[],
  query: string,
): TimezoneOption[] {
  const needle = query.trim().toLowerCase();

  if (needle.length === 0) return [...options];

  const normalizedNeedle = needle.replace(/_/g, " ");

  return options.filter((opt) => {
    const idLower = opt.id.toLowerCase();
    const idSpaced = idLower.replace(/_/g, " ");
    const labelLower = opt.label.toLowerCase();
    const offsetLower = opt.offsetLabel.toLowerCase();

    return (
      idLower.includes(needle) ||
      idSpaced.includes(normalizedNeedle) ||
      labelLower.includes(needle) ||
      offsetLower.includes(needle)
    );
  });
}
