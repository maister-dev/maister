"use client";

import type { ReactElement } from "react";

import {
  ArrowPathIcon,
  ExclamationTriangleIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocale, useTranslations } from "next-intl";

import {
  formatCronSummary,
  pad2,
} from "@/components/schedules/cron-summary-text";
import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";
import { TimezoneCombobox } from "@/components/schedules/timezone-combobox";
import { Tabs, type TabItem } from "@/components/navigation/tabs";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { StatusChip } from "@/components/ui/status-chip";
import { TextField } from "@/components/ui/text-field";
import { useIsClient } from "@/lib/use-is-client";
import {
  buildCronFromState,
  CRON_POWER_TEMPLATES,
  parseCronToState,
  previewCronSchedule,
  type CronBuilderState,
  type CronIntervalUnit,
  type CronRhythmMode,
} from "@/lib/run-schedules/cron-builder";

export interface CronScheduleBuilderProps {
  variant?: "full" | "compact";
  cronExpr: string;
  timezone: string;
  onCronChange: (cronExpr: string) => void;
  onTimezoneChange?: (timezone: string) => void;
  showTimezone?: boolean;
  recommendedCron?: { expr: string; timezone?: string } | null;
  allowClear?: boolean;
  /** Optional override when a parent has clearable metadata (e.g. timezone-only draft) even if `cronExpr` is empty. */
  hasClearableValue?: boolean;
  onClear?: () => void;
  disabled?: boolean;
  readOnly?: boolean;
  cronInputName?: string;
  timezoneInputName?: string;
  /** Fires whenever an internal numeric draft field enters or leaves an invalid state. */
  onDraftInvalidChange?: (invalid: boolean) => void;
  className?: string;
}

const WEEKDAY_DISPLAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
const CHIP_FOCUS_CLASS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber/35";

function NumericDraftField({
  value,
  min,
  max,
  label,
  rangeError,
  size,
  disabled,
  readOnly,
  testId,
  onCommit,
  onInvalidChange,
}: {
  value: number;
  min: number;
  max: number;
  label: string;
  rangeError: string;
  size: "sm" | "md";
  disabled: boolean;
  readOnly: boolean;
  testId: string;
  onCommit: (next: number) => void;
  onInvalidChange?: (invalid: boolean) => void;
}): ReactElement {
  const [draft, setDraft] = useState(String(value));
  const [prevValue, setPrevValue] = useState(value);
  const onInvalidRef = useRef(onInvalidChange);

  if (prevValue !== value) {
    setPrevValue(value);
    setDraft(String(value));
  }

  useEffect(() => {
    onInvalidRef.current = onInvalidChange;
  }, [onInvalidChange]);

  const trimmedDraft = draft.trim();
  const parsedDraft = Number(trimmedDraft);
  const draftValid =
    trimmedDraft.length > 0 &&
    Number.isInteger(parsedDraft) &&
    parsedDraft >= min &&
    parsedDraft <= max;

  useEffect(() => {
    onInvalidRef.current?.(!draftValid);

    return () => {
      onInvalidRef.current?.(false);
    };
  }, [draftValid]);

  return (
    <TextField
      disabled={disabled}
      errorMessage={draftValid ? null : rangeError}
      inputMode="numeric"
      label={label}
      max={max}
      min={min}
      readOnly={readOnly}
      size={size}
      testId={testId}
      type="number"
      value={draft}
      onBlur={() => {
        if (draftValid) {
          setDraft(String(parsedDraft));
          if (parsedDraft !== value) onCommit(parsedDraft);
        }
      }}
      onChange={(val) => {
        setDraft(val);
        const trimmed = val.trim();

        if (trimmed.length === 0) return;
        const parsed = Number(trimmed);

        if (Number.isInteger(parsed) && parsed >= min && parsed <= max) {
          onCommit(parsed);
        }
      }}
    />
  );
}

function formatPreviewInstant(
  iso: string,
  timezone: string,
  locale: string,
): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone: timezone,
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "short",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function defaultStateForMode(
  mode: CronRhythmMode,
  currentCron: string,
): CronBuilderState {
  const parsed = parseCronToState(currentCron);
  const hour =
    "hour" in parsed && typeof parsed.hour === "number" ? parsed.hour : 9;
  const minute =
    "minute" in parsed && typeof parsed.minute === "number" ? parsed.minute : 0;

  switch (mode) {
    case "interval":
      return { mode: "interval", unit: "hours", every: 1, minuteOffset: 0 };
    case "daily":
      return { mode: "daily", hour, minute };
    case "weekly":
      return { mode: "weekly", days: [1, 2, 3, 4, 5], hour, minute };
    case "monthly":
      return { mode: "monthly", dayOfMonth: 1, hour, minute };
    case "cron":
      return { mode: "cron", raw: currentCron || "0 9 * * 1-5" };
  }
}

export function CronScheduleBuilder({
  variant = "full",
  cronExpr,
  timezone,
  onCronChange,
  onTimezoneChange,
  showTimezone = false,
  recommendedCron = null,
  allowClear = false,
  hasClearableValue = false,
  onClear,
  disabled = false,
  readOnly = false,
  cronInputName,
  timezoneInputName,
  onDraftInvalidChange,
  className,
}: CronScheduleBuilderProps): ReactElement {
  const t = useTranslations("scheduleBuilder");
  const locale = useLocale();
  const isClient = useIsClient();
  const lastDayHintId = useId();
  const isInert = disabled || readOnly;

  const parsedState = useMemo(() => parseCronToState(cronExpr), [cronExpr]);
  // Track explicit user tab overrides (e.g. raw Cron tab or staying on Weekly
  // after clicking "Every day").
  const [forcedTab, setForcedTab] = useState<CronRhythmMode | null>(null);
  const [compactRawOpen, setCompactRawOpen] = useState(
    () => parsedState.mode === "cron" && cronExpr.trim().length > 0,
  );
  const [invalidDraftFields, setInvalidDraftFields] = useState<
    Record<string, boolean>
  >({});
  const onDraftInvalidRef = useRef(onDraftInvalidChange);

  useEffect(() => {
    onDraftInvalidRef.current = onDraftInvalidChange;
  }, [onDraftInvalidChange]);

  const setFieldInvalid = useCallback((fieldKey: string, invalid: boolean) => {
    setInvalidDraftFields((prev) => {
      if (Boolean(prev[fieldKey]) === invalid) return prev;
      const next = { ...prev };

      if (invalid) {
        next[fieldKey] = true;
      } else {
        delete next[fieldKey];
      }

      return next;
    });
  }, []);

  const hasInvalidNumericDraft = Object.keys(invalidDraftFields).length > 0;

  useEffect(() => {
    onDraftInvalidRef.current?.(hasInvalidNumericDraft);

    return () => {
      onDraftInvalidRef.current?.(false);
    };
  }, [hasInvalidNumericDraft]);

  const activeMode: CronRhythmMode = forcedTab ?? parsedState.mode;

  const preview = useMemo(
    () =>
      cronExpr.trim().length === 0
        ? null
        : previewCronSchedule(cronExpr, timezone, { count: 3 }),
    [cronExpr, timezone],
  );

  const summary = useMemo(
    () => formatCronSummary(cronExpr, (k, v) => t(k, v)),
    [cronExpr, t],
  );

  const matchesRecommended = Boolean(
    recommendedCron &&
    cronExpr.trim() === recommendedCron.expr.trim() &&
    (!recommendedCron.timezone || timezone === recommendedCron.timezone),
  );

  const commitState = (
    next: CronBuilderState,
    preserveTab?: CronRhythmMode,
  ): void => {
    if (isInert) return;
    setForcedTab(
      preserveTab ?? (next.mode === "cron" ? "cron" : null),
    );
    const nextExpr = buildCronFromState(next);

    scheduleUiDebug("cron-builder", "stateChange", {
      mode: next.mode,
      expr: nextExpr,
    });
    onCronChange(nextExpr);
  };

  const handleModeSelect = (key: string): void => {
    if (isInert) return;
    const mode = key as CronRhythmMode;

    scheduleUiDebug("cron-builder", "modeSwitch", { mode });
    if (mode === "cron") {
      setForcedTab("cron");

      return;
    }
    setForcedTab(null);
    if (parsedState.mode !== mode) {
      commitState(defaultStateForMode(mode, cronExpr));
    }
  };

  const handleRestoreRecommended = (): void => {
    if (isInert || !recommendedCron) return;
    setForcedTab(null);
    scheduleUiDebug("cron-builder", "restoreRecommended", {
      expr: recommendedCron.expr,
    });
    onCronChange(recommendedCron.expr);
    if (recommendedCron.timezone && onTimezoneChange) {
      onTimezoneChange(recommendedCron.timezone);
    }
  };

  const errorMessage = useMemo(() => {
    if (!preview || preview.ok) return null;
    if (
      preview.errorCode === "invalid_field" &&
      preview.fieldIndex !== undefined
    ) {
      return t("cron.errors.invalid_field", {
        field: t(`cron.fieldNames.${preview.fieldIndex}`),
      });
    }

    return t(`cron.errors.${preview.errorCode}`);
  }, [preview, t]);

  const rawFields = cronExpr.trim().split(/\s+/);

  const rhythmTabs: TabItem[] = [
    {
      key: "interval",
      label: t("cron.modes.interval"),
      testId: "cron-mode-interval",
    },
    { key: "daily", label: t("cron.modes.daily"), testId: "cron-mode-daily" },
    {
      key: "weekly",
      label: t("cron.modes.weekly"),
      testId: "cron-mode-weekly",
    },
    {
      key: "monthly",
      label: t("cron.modes.monthly"),
      testId: "cron-mode-monthly",
    },
    { key: "cron", label: t("cron.modes.cron"), testId: "cron-mode-cron" },
  ];

  const renderTimeInput = (
    hour: number,
    minute: number,
    onTimeChange: (h: number, m: number) => void,
  ): ReactElement => {
    const timeVal = `${pad2(hour)}:${pad2(minute)}`;

    return (
      <TextField
        disabled={disabled}
        label={t("cron.atTime")}
        readOnly={readOnly}
        size={variant === "compact" ? "sm" : "md"}
        testId="cron-time-input"
        type="time"
        value={timeVal}
        onChange={(next) => {
          const [hStr, mStr] = next.split(":");

          if (!hStr || !mStr) return;
          const h = Number(hStr);
          const m = Number(mStr);

          if (
            Number.isInteger(h) &&
            Number.isInteger(m) &&
            h >= 0 &&
            h <= 23 &&
            m >= 0 &&
            m <= 59
          ) {
            onTimeChange(h, m);
          }
        }}
      />
    );
  };

  const renderVisualControls = (): ReactElement => {
    if (activeMode === "interval") {
      const st =
        parsedState.mode === "interval"
          ? parsedState
          : {
              mode: "interval" as const,
              unit: "hours" as const,
              every: 1,
              minuteOffset: 0,
            };

      return (
        <div className="grid gap-3 sm:grid-cols-3">
          <NumericDraftField
            disabled={disabled}
            label={t("cron.intervalEvery")}
            max={st.unit === "minutes" ? 59 : 23}
            min={1}
            rangeError={t("cron.rangeError", {
              min: 1,
              max: st.unit === "minutes" ? 59 : 23,
            })}
            readOnly={readOnly}
            size={variant === "compact" ? "sm" : "md"}
            testId="cron-interval-every"
            value={st.every}
            onCommit={(n) => commitState({ ...st, every: n })}
            onInvalidChange={(invalid) =>
              setFieldInvalid("interval-every", invalid)
            }
          />
          <SelectField
            disabled={isInert}
            label={t("cron.intervalUnitLabel")}
            options={[
              { value: "minutes", label: t("cron.unitMinutes") },
              { value: "hours", label: t("cron.unitHours") },
            ]}
            size={variant === "compact" ? "sm" : "md"}
            value={st.unit}
            onChange={(next) => {
              const unit = next as CronIntervalUnit;

              commitState({
                mode: "interval",
                unit,
                every: unit === "minutes" ? 15 : 1,
                ...(unit === "hours"
                  ? { minuteOffset: st.minuteOffset ?? 0 }
                  : {}),
              });
            }}
          />
          {st.unit === "hours" ? (
            <NumericDraftField
              disabled={disabled}
              label={t("cron.minuteOffset")}
              max={59}
              min={0}
              rangeError={t("cron.rangeError", { min: 0, max: 59 })}
              readOnly={readOnly}
              size={variant === "compact" ? "sm" : "md"}
              testId="cron-interval-offset"
              value={st.minuteOffset ?? 0}
              onCommit={(n) => commitState({ ...st, minuteOffset: n })}
              onInvalidChange={(invalid) =>
                setFieldInvalid("interval-offset", invalid)
              }
            />
          ) : null}
        </div>
      );
    }

    if (activeMode === "daily") {
      const st =
        parsedState.mode === "daily"
          ? parsedState
          : { mode: "daily" as const, hour: 9, minute: 0 };

      return (
        <div className="max-w-[200px]">
          {renderTimeInput(st.hour, st.minute, (hour, minute) =>
            commitState({ mode: "daily", hour, minute }),
          )}
        </div>
      );
    }

    if (activeMode === "weekly") {
      const st =
        parsedState.mode === "weekly"
          ? parsedState
          : parsedState.mode === "daily"
            ? {
                mode: "weekly" as const,
                days: [0, 1, 2, 3, 4, 5, 6],
                hour: parsedState.hour,
                minute: parsedState.minute,
              }
            : {
                mode: "weekly" as const,
                days: [1, 2, 3, 4, 5],
                hour: 9,
                minute: 0,
              };

      const toggleDay = (day: number): void => {
        if (isInert) return;
        const exists = st.days.includes(day);
        const nextDays = exists
          ? st.days.filter((d) => d !== day)
          : [...st.days, day].sort((a, b) => a - b);

        if (nextDays.length === 0) return;
        commitState({ ...st, days: nextDays }, "weekly");
      };

      return (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
                {t("cron.daysOfWeek")}
              </span>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  className={clsx(
                    "h-auto min-h-0 rounded-md border-line bg-ivory px-2 py-0.5 font-mono text-[10.5px] font-normal text-ink-2 hover:border-amber",
                    CHIP_FOCUS_CLASS,
                  )}
                  disabled={isInert}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() =>
                    commitState({ ...st, days: [1, 2, 3, 4, 5] }, "weekly")
                  }
                >
                  {t("cron.quickWeekdays")}
                </Button>
                <Button
                  className={clsx(
                    "h-auto min-h-0 rounded-md border-line bg-ivory px-2 py-0.5 font-mono text-[10.5px] font-normal text-ink-2 hover:border-amber",
                    CHIP_FOCUS_CLASS,
                  )}
                  disabled={isInert}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => commitState({ ...st, days: [0, 6] }, "weekly")}
                >
                  {t("cron.quickWeekend")}
                </Button>
                <Button
                  className={clsx(
                    "h-auto min-h-0 rounded-md border-line bg-ivory px-2 py-0.5 font-mono text-[10.5px] font-normal text-ink-2 hover:border-amber",
                    CHIP_FOCUS_CLASS,
                  )}
                  disabled={isInert}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() =>
                    commitState(
                      {
                        mode: "weekly",
                        days: [0, 1, 2, 3, 4, 5, 6],
                        hour: st.hour,
                        minute: st.minute,
                      },
                      "weekly",
                    )
                  }
                >
                  {t("cron.quickEveryDay")}
                </Button>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {WEEKDAY_DISPLAY_ORDER.map((day) => {
                const active = st.days.includes(day);
                const isLastSelected = active && st.days.length === 1;

                return (
                  <Button
                    key={day}
                    aria-describedby={
                      isLastSelected ? lastDayHintId : undefined
                    }
                    aria-disabled={isLastSelected || undefined}
                    aria-pressed={active}
                    className={clsx(
                      "h-auto min-h-0 min-w-[42px] rounded-md px-2.5 py-1.5 font-mono text-[11px] font-medium",
                      CHIP_FOCUS_CLASS,
                      active
                        ? "border-amber-line bg-amber-soft text-amber"
                        : "border-line bg-paper text-ink-2 hover:border-amber",
                    )}
                    data-testid={`cron-day-${day}`}
                    disabled={isInert}
                    size="sm"
                    title={
                      isLastSelected ? t("cron.lastDayRequiredHint") : undefined
                    }
                    type="button"
                    variant="secondary"
                    onClick={() => toggleDay(day)}
                  >
                    {t(`cron.daysShort.${day}`)}
                  </Button>
                );
              })}
            </div>
            {st.days.length === 1 ? (
              <p
                className="font-mono text-[10.5px] text-mute"
                id={lastDayHintId}
              >
                {t("cron.lastDayRequiredHint")}
              </p>
            ) : null}
          </div>
          <div className="max-w-[200px]">
            {renderTimeInput(st.hour, st.minute, (hour, minute) =>
              commitState({ ...st, hour, minute }, "weekly"),
            )}
          </div>
        </div>
      );
    }

    if (activeMode === "monthly") {
      const st =
        parsedState.mode === "monthly"
          ? parsedState
          : { mode: "monthly" as const, dayOfMonth: 1, hour: 9, minute: 0 };

      return (
        <div className="grid gap-3 sm:grid-cols-2">
          <NumericDraftField
            disabled={disabled}
            label={t("cron.dayOfMonth")}
            max={31}
            min={1}
            rangeError={t("cron.rangeError", { min: 1, max: 31 })}
            readOnly={readOnly}
            size={variant === "compact" ? "sm" : "md"}
            testId="cron-day-of-month"
            value={st.dayOfMonth}
            onCommit={(n) => commitState({ ...st, dayOfMonth: n })}
            onInvalidChange={(invalid) =>
              setFieldInvalid("day-of-month", invalid)
            }
          />
          {renderTimeInput(st.hour, st.minute, (hour, minute) =>
            commitState({ ...st, hour, minute }),
          )}
        </div>
      );
    }

    // Raw 5-field Cron mode
    return (
      <div className="flex flex-col gap-3">
        <TextField
          description={t("cron.fieldsHint")}
          disabled={disabled}
          errorMessage={errorMessage}
          label={t("cron.rawLabel")}
          placeholder={t("cron.rawPlaceholder")}
          readOnly={readOnly}
          size={variant === "compact" ? "sm" : "md"}
          testId="cron-raw-input"
          value={cronExpr}
          onChange={(next) => {
            if (isInert) return;
            setForcedTab("cron");
            onCronChange(next);
          }}
        />
        <div className="grid grid-cols-5 gap-1.5">
          {([0, 1, 2, 3, 4] as const).map((idx) => {
            const isErrorField =
              preview !== null && !preview.ok && preview.fieldIndex === idx;

            return (
              <div
                key={idx}
                className={clsx(
                  "rounded-md border px-2 py-1 text-center font-mono",
                  isErrorField
                    ? "border-danger bg-danger-soft text-danger"
                    : "border-line bg-ivory text-ink-2",
                )}
              >
                <div className="truncate text-[11.5px] font-semibold">
                  {rawFields[idx] || "—"}
                </div>
                <div
                  className="truncate text-[9.5px] text-mute"
                  title={t(`cron.fieldNames.${idx}`)}
                >
                  {t(`cron.fieldNames.${idx}`)}
                </div>
              </div>
            );
          })}
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
            {t("cron.templatesLabel")}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {CRON_POWER_TEMPLATES.map((tpl) => (
              <Button
                key={tpl.id}
                className={clsx(
                  "h-auto min-h-0 rounded-md border-line bg-paper px-2 py-1 font-mono text-[10.5px] font-normal text-ink-2 hover:border-amber",
                  CHIP_FOCUS_CLASS,
                )}
                data-testid={`cron-template-${tpl.id}`}
                disabled={isInert}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => {
                  if (isInert) return;
                  scheduleUiDebug("cron-builder", "templateClick", {
                    template: tpl.id,
                  });
                  setForcedTab("cron");
                  onCronChange(tpl.cronExpr);
                }}
              >
                {t(`cron.templates.${tpl.id}`)}
              </Button>
            ))}
          </div>
        </div>
      </div>
    );
  };

  const renderRecommendedBar = (): ReactElement | null => {
    if (!recommendedCron && !allowClear) return null;

    return (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {matchesRecommended ? (
            <StatusChip
              data-testid="cron-recommended-badge"
              size="sm"
              tone="good"
            >
              {t("cron.packageRecommended")}
            </StatusChip>
          ) : recommendedCron && !isInert ? (
            <Button
              data-testid="cron-restore-recommended"
              size="sm"
              variant="secondary"
              onClick={handleRestoreRecommended}
            >
              <ArrowPathIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {t("cron.restoreRecommended")}
            </Button>
          ) : null}
        </div>
        {allowClear &&
        onClear &&
        (cronExpr.trim().length > 0 || hasClearableValue) &&
        !isInert ? (
          <Button
            data-testid="cron-clear"
            size="sm"
            variant="ghost"
            onClick={() => {
              setForcedTab(null);
              onClear();
            }}
          >
            <XMarkIcon aria-hidden="true" className="h-3.5 w-3.5" />
            {t("cron.clear")}
          </Button>
        ) : null}
      </div>
    );
  };

  const renderLivePreview = (): ReactElement | null => {
    if (cronExpr.trim().length === 0) return null;

    return (
      <div className="flex flex-col gap-2 rounded-[10px] border border-line bg-ivory p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          {preview === null || preview.ok ? (
            <span
              className="text-[12.5px] font-medium text-ink"
              data-testid="cron-summary"
            >
              {summary}
            </span>
          ) : null}
          <code className="rounded border border-line bg-paper px-1.5 py-0.5 font-mono text-[11px] text-ink-2">
            {cronExpr.trim()}
          </code>
        </div>
        {errorMessage &&
        (activeMode !== "cron" || (variant === "compact" && !compactRawOpen)) ? (
          <p className="font-mono text-[11px] text-danger" role="alert">
            {errorMessage}
          </p>
        ) : null}
        {preview?.ok ? (
          preview.serverValidatedOnly ? (
            <p
              className="font-mono text-[11px] text-mute"
              data-testid="cron-server-validated-notice"
              role="status"
            >
              {t("cron.serverValidatedNotice")}
            </p>
          ) : (
            <>
              {preview.isHighFrequency ? (
                <div
                  className="flex items-start gap-1.5 rounded-md border border-attention bg-attention-soft px-2.5 py-1.5 text-[11.5px] text-attention"
                  data-testid="cron-high-frequency-warning"
                  role="status"
                >
                  <ExclamationTriangleIcon
                    aria-hidden="true"
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                  />
                  <span>{t("cron.highFrequencyWarning")}</span>
                </div>
              ) : null}
              <div className="flex flex-col gap-1">
                <span className="font-mono text-[9.5px] font-semibold uppercase tracking-[0.06em] text-mute">
                  {t("cron.previewHeading")}
                </span>
                {isClient ? (
                  <ul
                    suppressHydrationWarning
                    className="flex flex-col gap-0.5 font-mono text-[11px] text-ink-2"
                  >
                    {preview.runs.map((iso) => (
                      <li
                        key={iso}
                        suppressHydrationWarning
                        data-instant={iso}
                        data-testid="cron-preview-run"
                      >
                        {formatPreviewInstant(iso, timezone, locale)}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </>
          )
        ) : null}
      </div>
    );
  };

  if (variant === "compact") {
    const compactPresets = [
      { id: "hourly", expr: "0 * * * *" },
      { id: "daily", expr: "0 9 * * *" },
      { id: "weekdays", expr: "0 9 * * 1-5" },
      { id: "weekly", expr: "0 9 * * 1" },
    ] as const;

    return (
      <div
        className={clsx(
          "flex flex-col gap-2.5 rounded-[10px] border border-line bg-paper p-3",
          className,
        )}
        data-testid="cron-builder-compact"
      >
        {cronInputName ? (
          <input
            disabled={disabled}
            name={cronInputName}
            type="hidden"
            value={cronExpr}
          />
        ) : null}
        {renderRecommendedBar()}
        <div className="flex flex-wrap items-center gap-1.5">
          {compactPresets.map((preset) => {
            const selected = cronExpr.trim() === preset.expr;

            return (
              <Button
                key={preset.id}
                aria-pressed={selected}
                className={clsx(
                  "h-auto min-h-0 rounded-md px-2 py-1 font-mono text-[10.5px] font-normal",
                  CHIP_FOCUS_CLASS,
                  selected
                    ? "border-amber-line bg-amber-soft text-amber"
                    : "border-line bg-ivory text-ink-2 hover:border-amber",
                )}
                disabled={isInert}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => {
                  if (isInert) return;
                  setForcedTab(null);
                  onCronChange(preset.expr);
                }}
              >
                {formatCronSummary(preset.expr, (k, v) => t(k, v))}
              </Button>
            );
          })}
          <Button
            aria-expanded={compactRawOpen}
            className={clsx(
              "ml-auto h-auto min-h-0 rounded-md border-line bg-paper px-2 py-1 font-mono text-[10.5px] font-normal text-ink-2 hover:border-amber",
              CHIP_FOCUS_CLASS,
            )}
            data-testid="cron-compact-toggle-raw"
            disabled={disabled}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => setCompactRawOpen((open) => !open)}
          >
            {compactRawOpen
              ? t("cron.hideCron")
              : readOnly
                ? t("cron.showCron")
                : t("cron.editCron")}
          </Button>
        </div>

        {compactRawOpen ? (
          <div className="flex flex-col gap-2.5">
            <Tabs
              activeKey={activeMode}
              ariaLabel={t("cron.modesAriaLabel")}
              disabled={isInert}
              items={rhythmTabs}
              mode="tabs"
              size="sm"
              onSelect={handleModeSelect}
            />
            {renderVisualControls()}
          </div>
        ) : null}

        {showTimezone && onTimezoneChange ? (
          <TimezoneCombobox
            disabled={disabled}
            name={timezoneInputName}
            readOnly={readOnly}
            size="sm"
            value={timezone}
            onChange={onTimezoneChange}
          />
        ) : null}

        {renderLivePreview()}
      </div>
    );
  }

  return (
    <div
      className={clsx("flex flex-col gap-3", className)}
      data-testid="cron-builder-full"
    >
      {cronInputName ? (
        <input
          disabled={disabled}
          name={cronInputName}
          type="hidden"
          value={cronExpr}
        />
      ) : null}
      {renderRecommendedBar()}
      <Tabs
        activeKey={activeMode}
        ariaLabel={t("cron.modesAriaLabel")}
        disabled={isInert}
        items={rhythmTabs}
        layout="fill"
        mode="tabs"
        size="sm"
        onSelect={handleModeSelect}
      />
      <div className="rounded-[10px] border border-line bg-paper p-3.5">
        {renderVisualControls()}
      </div>
      {showTimezone && onTimezoneChange ? (
        <TimezoneCombobox
          disabled={disabled}
          name={timezoneInputName}
          readOnly={readOnly}
          value={timezone}
          onChange={onTimezoneChange}
        />
      ) : null}
      {renderLivePreview()}
    </div>
  );
}
