import "server-only";

import { Cron } from "croner";

import { MaisterError } from "@/lib/errors";

const CRON_FIELD_COUNT = 5;

export function validateTimezone(timezone: string): void {
  if (timezone.trim().length === 0) {
    throw new MaisterError("CONFIG", "timezone must be a non-empty IANA name");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new MaisterError(
      "CONFIG",
      `unknown IANA timezone: ${JSON.stringify(timezone)}`,
    );
  }
}

function buildCron(cronExpr: string, timezone: string): Cron {
  const fields = cronExpr.trim().split(/\s+/);

  if (fields.length !== CRON_FIELD_COUNT) {
    throw new MaisterError(
      "CONFIG",
      `cron expression must be 5-field (minute hour day month weekday), got ${JSON.stringify(cronExpr)}`,
    );
  }
  try {
    return new Cron(cronExpr, { timezone });
  } catch (err) {
    throw new MaisterError(
      "CONFIG",
      `invalid cron expression ${JSON.stringify(cronExpr)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function safeNextRun(cron: Cron, cronExpr: string, from?: Date): Date {
  let next: Date | null;

  try {
    next = from ? cron.nextRun(from) : cron.nextRun();
  } catch (err) {
    throw new MaisterError(
      "CONFIG",
      `invalid cron expression ${JSON.stringify(cronExpr)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (next === null) {
    throw new MaisterError(
      "CONFIG",
      `cron expression ${JSON.stringify(cronExpr)} never matches`,
    );
  }

  return next;
}

export function validateCronExpression(
  cronExpr: string,
  timezone: string,
): void {
  validateTimezone(timezone);
  const cron = buildCron(cronExpr, timezone);

  safeNextRun(cron, cronExpr);
}

export function nextFireAt(
  cronExpr: string,
  timezone: string,
  from: Date,
): Date {
  validateTimezone(timezone);

  return safeNextRun(buildCron(cronExpr, timezone), cronExpr, from);
}

/** Preview the same successive instants used to advance a due calendar. */
export function calendarPreview(cron: string, timezone: string, from: Date) {
  validateTimezone(timezone);
  const rule = buildCron(cron, timezone);
  const occurrences: string[] = [];
  let next = from;

  for (let i = 0; i < 5; i++) {
    next = safeNextRun(rule, cron, next);
    occurrences.push(next.toISOString());
  }

  return {
    occurrences,
    nextFireAt: occurrences[0],
    dstPolicy: "croner",
    timezone,
  };
}
