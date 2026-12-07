"use client";

import type { ReactElement } from "react";
import type { ScheduledLaunchDisambiguation } from "@/lib/scheduled-launches/types";

import { Temporal } from "@js-temporal/polyfill";
import { ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { pad2 } from "@/components/schedules/cron-summary-text";
import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";
import { TimezoneCombobox } from "@/components/schedules/timezone-combobox";
import { Button } from "@/components/ui/button";
import { NATIVE_RADIO_CLASS } from "@/components/ui/primitives";
import { TextField } from "@/components/ui/text-field";
import {
  describeScheduledLaunchTime,
  type ScheduledLaunchTimeDescription,
} from "@/lib/scheduled-launches/time";

export interface OneTimeScheduleFieldsProps {
  scheduledLocalTime: string;
  timezone: string;
  disambiguation: ScheduledLaunchDisambiguation;
  onLocalTimeChange: (localTime: string) => void;
  onTimezoneChange: (timezone: string) => void;
  onDisambiguationChange: (
    disambiguation: ScheduledLaunchDisambiguation,
  ) => void;
  onAmbiguityChange?: (isAmbiguous: boolean) => void;
  compact?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  className?: string;
}

function formatZdtLocalInput(zdt: Temporal.ZonedDateTime): string {
  return `${zdt.year}-${pad2(zdt.month)}-${pad2(zdt.day)}T${pad2(zdt.hour)}:${pad2(zdt.minute)}`;
}

export function isOneTimeScheduleInPast(
  description: ScheduledLaunchTimeDescription,
  nowMs: number = Date.now(),
): boolean {
  const resolvedMs = Date.parse(description.resolvedAt);

  return Number.isNaN(resolvedMs) || resolvedMs <= nowMs;
}

export function isToday18PastInTimezone(
  timezone: string,
  now: Date = new Date(),
): boolean {
  try {
    const zdtNow = Temporal.Instant.fromEpochMilliseconds(
      now.getTime(),
    ).toZonedDateTimeISO(timezone);
    const candidate = zdtNow.with({
      hour: 18,
      minute: 0,
      second: 0,
      millisecond: 0,
    });

    return candidate.epochMilliseconds <= zdtNow.epochMilliseconds;
  } catch {
    return false;
  }
}

function computeQuickChipLocalTime(
  chip: "plus15m" | "plus1h" | "today18" | "tomorrow09",
  timezone: string,
  now: Date = new Date(),
): string {
  try {
    const zdtNow = Temporal.Instant.fromEpochMilliseconds(
      now.getTime(),
    ).toZonedDateTimeISO(timezone);

    switch (chip) {
      case "plus15m":
        return formatZdtLocalInput(zdtNow.add({ minutes: 15 }));
      case "plus1h":
        return formatZdtLocalInput(zdtNow.add({ hours: 1 }));
      case "today18": {
        const candidate = zdtNow.with({
          hour: 18,
          minute: 0,
          second: 0,
          millisecond: 0,
        });

        return formatZdtLocalInput(
          candidate.epochMilliseconds <= zdtNow.epochMilliseconds
            ? candidate.add({ days: 1 })
            : candidate,
        );
      }
      case "tomorrow09":
        return formatZdtLocalInput(
          zdtNow
            .add({ days: 1 })
            .with({ hour: 9, minute: 0, second: 0, millisecond: 0 }),
        );
    }
  } catch {
    const fallback = new Date(now.getTime() + 60 * 60 * 1000);

    return fallback.toISOString().slice(0, 16);
  }
}

function splitLocalDateTime(value: string): { date: string; time: string } {
  const [datePart = "", timePart = ""] = value.split("T");

  return {
    date: datePart.slice(0, 10),
    time: timePart.slice(0, 5),
  };
}

export function OneTimeScheduleFields({
  scheduledLocalTime,
  timezone,
  disambiguation,
  onLocalTimeChange,
  onTimezoneChange,
  onDisambiguationChange,
  onAmbiguityChange,
  compact = false,
  disabled = false,
  readOnly = false,
  className,
}: OneTimeScheduleFieldsProps): ReactElement {
  const t = useTranslations("scheduleBuilder");
  const radioName = useId();
  const isInert = disabled || readOnly;
  const onAmbiguityChangeRef = useRef(onAmbiguityChange);
  const [partialDraft, setPartialDraft] = useState<{
    date: string;
    time: string;
  } | null>(null);
  const [prevScheduledLocalTime, setPrevScheduledLocalTime] =
    useState(scheduledLocalTime);

  if (prevScheduledLocalTime !== scheduledLocalTime) {
    setPrevScheduledLocalTime(scheduledLocalTime);
    if (scheduledLocalTime) {
      setPartialDraft(null);
    }
  }

  useEffect(() => {
    onAmbiguityChangeRef.current = onAmbiguityChange;
  }, [onAmbiguityChange]);

  const { date: datePart, time: timePart } = useMemo(() => {
    if (scheduledLocalTime) {
      return splitLocalDateTime(scheduledLocalTime);
    }

    return partialDraft ?? { date: "", time: "" };
  }, [partialDraft, scheduledLocalTime]);

  const hasIncompleteDraft =
    !scheduledLocalTime &&
    partialDraft !== null &&
    Boolean(partialDraft.date || partialDraft.time);

  const previewState = useMemo(() => {
    if (!scheduledLocalTime || !timezone) {
      return { status: "empty" as const };
    }

    try {
      const description = describeScheduledLaunchTime({
        scheduledLocalTime,
        timezone,
        disambiguation,
      });

      return { status: "ok" as const, description };
    } catch (error) {
      const msg = error instanceof Error ? error.message : "";
      const isNonexistent = msg.toLowerCase().includes("does not exist");

      return {
        status: "error" as const,
        kind: isNonexistent ? ("nonexistent" as const) : ("invalid" as const),
      };
    }
  }, [scheduledLocalTime, timezone, disambiguation]);

  const [, setClockTick] = useState(0);
  const isPast =
    previewState.status === "ok" &&
    isOneTimeScheduleInPast(previewState.description);

  useEffect(() => {
    if (previewState.status !== "ok" || isPast) return;
    const msUntilPast =
      new Date(previewState.description.resolvedAt).getTime() - Date.now();
    const delay = Math.max(1_000, Math.min(msUntilPast + 250, 60_000));
    const timer = setTimeout(() => {
      setClockTick((n) => n + 1);
    }, delay);

    return () => clearTimeout(timer);
  }, [isPast, previewState]);

  const isAmbiguous =
    previewState.status === "ok" && previewState.description.isAmbiguous;

  useEffect(() => {
    onAmbiguityChangeRef.current?.(isAmbiguous);
    if (isAmbiguous) {
      scheduleUiDebug("one-time-fields", "dstAmbiguity", {
        timezone,
        isAmbiguous: true,
      });
    }
  }, [isAmbiguous, timezone]);

  const handleChipClick = (
    chip: "plus15m" | "plus1h" | "today18" | "tomorrow09",
  ): void => {
    if (isInert) return;
    const next = computeQuickChipLocalTime(chip, timezone);

    setPartialDraft(null);
    scheduleUiDebug("one-time-fields", "quickChip", { chip, timezone });
    onLocalTimeChange(next);
  };

  const updateDateOrTime = (nextDate: string, nextTime: string): void => {
    if (isInert) return;
    if (!nextDate && !nextTime) {
      setPartialDraft(null);
      onLocalTimeChange("");

      return;
    }
    if (!nextDate || !nextTime) {
      setPartialDraft({ date: nextDate, time: nextTime });
      if (scheduledLocalTime !== "") {
        onLocalTimeChange("");
      }

      return;
    }

    setPartialDraft(null);
    onLocalTimeChange(`${nextDate}T${nextTime}`);
  };

  const today18Label = isToday18PastInTimezone(timezone)
    ? t("oneTime.chips.tomorrow18")
    : t("oneTime.chips.today18");

  const chips: Array<{
    id: "plus15m" | "plus1h" | "today18" | "tomorrow09";
    label: string;
  }> = [
    { id: "plus15m", label: t("oneTime.chips.plus15m") },
    { id: "plus1h", label: t("oneTime.chips.plus1h") },
    { id: "today18", label: today18Label },
    { id: "tomorrow09", label: t("oneTime.chips.tomorrow09") },
  ];

  return (
    <div
      className={clsx(
        "flex flex-col",
        compact ? "gap-2.5" : "gap-3",
        className,
      )}
      data-testid="one-time-schedule-fields"
    >
      <div className="flex flex-col gap-1.5">
        <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
          {t("oneTime.quickLabel")}
        </span>
        <div className="flex flex-wrap gap-1.5">
          {chips.map((chip) => (
            <Button
              key={chip.id}
              className="h-auto min-h-0 rounded-md border-line bg-ivory px-2.5 py-1 font-mono text-[11px] font-normal text-ink-2 hover:border-amber"
              data-testid={`one-time-chip-${chip.id}`}
              disabled={isInert}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => handleChipClick(chip.id)}
            >
              {chip.label}
            </Button>
          ))}
        </div>
      </div>

      <div className="grid gap-2.5 sm:grid-cols-2">
        <TextField
          disabled={disabled}
          label={t("oneTime.dateLabel")}
          readOnly={readOnly}
          size={compact ? "sm" : "md"}
          testId="one-time-date-input"
          type="date"
          value={datePart}
          onChange={(nextDate) => updateDateOrTime(nextDate, timePart)}
        />
        <TextField
          disabled={disabled}
          label={t("oneTime.timeLabel")}
          readOnly={readOnly}
          size={compact ? "sm" : "md"}
          testId="one-time-time-input"
          type="time"
          value={timePart}
          onChange={(nextTime) => updateDateOrTime(datePart, nextTime)}
        />
      </div>

      <TimezoneCombobox
        disabled={disabled}
        readOnly={readOnly}
        size={compact ? "sm" : "md"}
        value={timezone}
        onChange={onTimezoneChange}
      />

      {hasIncompleteDraft ? (
        <div
          className="flex items-start gap-2 rounded-lg border border-attention bg-attention-soft px-3 py-2 text-[12px] text-attention"
          data-testid="one-time-incomplete-error"
          role="alert"
        >
          <ExclamationTriangleIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0"
          />
          <span>{t("oneTime.incompleteError")}</span>
        </div>
      ) : null}

      {previewState.status === "error" ? (
        <div
          className="flex items-start gap-2 rounded-lg border border-danger bg-danger-soft px-3 py-2 text-[12px] text-danger"
          role="alert"
        >
          <ExclamationTriangleIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0"
          />
          <span>
            {previewState.kind === "nonexistent"
              ? t("oneTime.nonexistentError", { timezone })
              : t("oneTime.invalidError")}
          </span>
        </div>
      ) : null}

      {previewState.status === "ok" && isPast ? (
        <div
          className="flex items-start gap-2 rounded-lg border border-danger bg-danger-soft px-3 py-2 text-[12px] text-danger"
          data-testid="one-time-past-error"
          role="alert"
        >
          <ExclamationTriangleIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0"
          />
          <span>{t("oneTime.pastError")}</span>
        </div>
      ) : null}

      {previewState.status === "ok" && previewState.description.isAmbiguous ? (
        <fieldset
          className="flex flex-col gap-2 rounded-lg border border-attention bg-attention-soft p-3"
          data-testid="one-time-dst-selector"
        >
          <legend className="px-1 font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-attention">
            {t("oneTime.dstHeading")}
          </legend>
          <p className="text-[11.5px] text-ink-2">
            {t("oneTime.dstHint", { timezone })}
          </p>
          <div className="flex flex-col gap-1.5">
            <label className="flex cursor-pointer items-center gap-2 font-mono text-[11.5px] text-ink">
              <input
                checked={disambiguation === "earlier"}
                className={NATIVE_RADIO_CLASS}
                disabled={isInert}
                name={radioName}
                type="radio"
                value="earlier"
                onChange={() => onDisambiguationChange("earlier")}
              />
              <span>
                {t("oneTime.dstEarlier", {
                  utc: previewState.description.earlierAt,
                })}
              </span>
            </label>
            <label className="flex cursor-pointer items-center gap-2 font-mono text-[11.5px] text-ink">
              <input
                checked={disambiguation === "later"}
                className={NATIVE_RADIO_CLASS}
                disabled={isInert}
                name={radioName}
                type="radio"
                value="later"
                onChange={() => onDisambiguationChange("later")}
              />
              <span>
                {t("oneTime.dstLater", {
                  utc: previewState.description.laterAt,
                })}
              </span>
            </label>
          </div>
        </fieldset>
      ) : null}

      {previewState.status === "ok" ? (
        <div className="flex flex-col gap-1 rounded-[10px] border border-line bg-ivory px-3 py-2">
          <div
            className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-ink-2"
            data-testid="one-time-utc-preview"
          >
            <span className="text-mute">{t("oneTime.utcPreview")}</span>
            <span className="font-semibold text-ink">
              {previewState.description.resolvedAt}
            </span>
          </div>
          <p className="text-[11px] text-mute" data-testid="one-time-tick-note">
            {t("oneTime.tickNote")}
          </p>
        </div>
      ) : null}
    </div>
  );
}
