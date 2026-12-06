"use client";

import type { ReactElement } from "react";

import {
  ArrowPathIcon,
  ExclamationTriangleIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useMemo, useState } from "react";
import { useLocale, useTranslations } from "next-intl";

import { formatCronSummary } from "@/components/schedules/cron-summary-text";
import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";
import { TimezoneCombobox } from "@/components/schedules/timezone-combobox";
import { Tabs, type TabItem } from "@/components/navigation/tabs";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { StatusChip } from "@/components/ui/status-chip";
import { TextField } from "@/components/ui/text-field";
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
  onClear?: () => void;
  disabled?: boolean;
  readOnly?: boolean;
  cronInputName?: string;
  timezoneInputName?: string;
  className?: string;
}

const WEEKDAY_DISPLAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

function pad2(n: number): string {
  return String(Math.max(0, Math.trunc(n))).padStart(2, "0");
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
      hour12: false,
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
  onClear,
  disabled = false,
  readOnly = false,
  cronInputName,
  timezoneInputName,
  className,
}: CronScheduleBuilderProps): ReactElement {
  const t = useTranslations("scheduleBuilder");
  const locale = useLocale();
  const isInert = disabled || readOnly;

  const parsedState = useMemo(() => parseCronToState(cronExpr), [cronExpr]);
  // Track explicit user switch into the raw Cron tab even for simple expressions.
  const [forcedCronTab, setForcedCronTab] = useState(false);
  const [compactRawOpen, setCompactRawOpen] = useState(
    () => parsedState.mode === "cron" && cronExpr.trim().length > 0,
  );

  const activeMode: CronRhythmMode = forcedCronTab ? "cron" : parsedState.mode;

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

  const commitState = (next: CronBuilderState): void => {
    if (isInert) return;
    setForcedCronTab(next.mode === "cron");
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
      setForcedCronTab(true);

      return;
    }
    setForcedCronTab(false);
    if (parsedState.mode !== mode) {
      commitState(defaultStateForMode(mode, cronExpr));
    }
  };

  const handleRestoreRecommended = (): void => {
    if (isInert || !recommendedCron) return;
    setForcedCronTab(false);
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
    scheduleUiDebug("cron-builder", "invalidCron", {
      errorCode: preview.errorCode,
      fieldIndex: preview.fieldIndex,
    });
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
          const h = Number(hStr);
          const m = Number(mStr);

          if (Number.isInteger(h) && Number.isInteger(m)) {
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
          <TextField
            disabled={disabled}
            inputMode="numeric"
            label={t("cron.intervalEvery")}
            max={st.unit === "minutes" ? 59 : 23}
            min={1}
            readOnly={readOnly}
            size={variant === "compact" ? "sm" : "md"}
            testId="cron-interval-every"
            type="number"
            value={String(st.every)}
            onChange={(val) => {
              const n = Number(val);

              if (Number.isInteger(n) && n >= 1) {
                commitState({ ...st, every: n });
              }
            }}
          />
          <SelectField
            disabled={isInert}
            label={t("cron.modes.interval")}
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
            <TextField
              disabled={disabled}
              inputMode="numeric"
              label={t("cron.minuteOffset")}
              max={59}
              min={0}
              readOnly={readOnly}
              size={variant === "compact" ? "sm" : "md"}
              testId="cron-interval-offset"
              type="number"
              value={String(st.minuteOffset ?? 0)}
              onChange={(val) => {
                const n = Number(val);

                if (Number.isInteger(n) && n >= 0 && n <= 59) {
                  commitState({ ...st, minuteOffset: n });
                }
              }}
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
        commitState({ ...st, days: nextDays });
      };

      return (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
                {t("cron.daysOfWeek")}
              </span>
              <div className="flex flex-wrap gap-1.5">
                <button
                  className="rounded-md border border-line bg-ivory px-2 py-0.5 font-mono text-[10.5px] text-ink-2 transition-colors hover:border-amber disabled:opacity-50"
                  disabled={isInert}
                  type="button"
                  onClick={() => commitState({ ...st, days: [1, 2, 3, 4, 5] })}
                >
                  {t("cron.quickWeekdays")}
                </button>
                <button
                  className="rounded-md border border-line bg-ivory px-2 py-0.5 font-mono text-[10.5px] text-ink-2 transition-colors hover:border-amber disabled:opacity-50"
                  disabled={isInert}
                  type="button"
                  onClick={() => commitState({ ...st, days: [0, 6] })}
                >
                  {t("cron.quickWeekend")}
                </button>
                <button
                  className="rounded-md border border-line bg-ivory px-2 py-0.5 font-mono text-[10.5px] text-ink-2 transition-colors hover:border-amber disabled:opacity-50"
                  disabled={isInert}
                  type="button"
                  onClick={() =>
                    commitState({
                      mode: "daily",
                      hour: st.hour,
                      minute: st.minute,
                    })
                  }
                >
                  {t("cron.quickEveryDay")}
                </button>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {WEEKDAY_DISPLAY_ORDER.map((day) => {
                const active = st.days.includes(day);

                return (
                  <button
                    key={day}
                    aria-pressed={active}
                    className={clsx(
                      "min-w-[42px] rounded-md border px-2.5 py-1.5 font-mono text-[11px] font-medium transition-colors disabled:opacity-50",
                      active
                        ? "border-amber-line bg-amber-soft text-amber"
                        : "border-line bg-paper text-ink-2 hover:border-amber",
                    )}
                    data-testid={`cron-day-${day}`}
                    disabled={isInert}
                    type="button"
                    onClick={() => toggleDay(day)}
                  >
                    {t(`cron.daysShort.${day}`)}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="max-w-[200px]">
            {renderTimeInput(st.hour, st.minute, (hour, minute) =>
              commitState({ ...st, hour, minute }),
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
          <TextField
            disabled={disabled}
            inputMode="numeric"
            label={t("cron.dayOfMonth")}
            max={31}
            min={1}
            readOnly={readOnly}
            size={variant === "compact" ? "sm" : "md"}
            testId="cron-day-of-month"
            type="number"
            value={String(st.dayOfMonth)}
            onChange={(val) => {
              const n = Number(val);

              if (Number.isInteger(n) && n >= 1 && n <= 31) {
                commitState({ ...st, dayOfMonth: n });
              }
            }}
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
            setForcedCronTab(true);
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
                  {rawFields[idx] ?? "—"}
                </div>
                <div className="truncate text-[9.5px] text-mute">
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
              <button
                key={tpl.id}
                className="rounded-md border border-line bg-paper px-2 py-1 font-mono text-[10.5px] text-ink-2 transition-colors hover:border-amber disabled:opacity-50"
                data-testid={`cron-template-${tpl.id}`}
                disabled={isInert}
                type="button"
                onClick={() => {
                  if (isInert) return;
                  scheduleUiDebug("cron-builder", "templateClick", {
                    template: tpl.id,
                  });
                  setForcedCronTab(true);
                  onCronChange(tpl.cronExpr);
                }}
              >
                {t(`cron.templates.${tpl.id}`)}
              </button>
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
        {allowClear && onClear && cronExpr.trim().length > 0 && !isInert ? (
          <Button
            data-testid="cron-clear"
            size="sm"
            variant="ghost"
            onClick={onClear}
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
          <span
            className="text-[12.5px] font-medium text-ink"
            data-testid="cron-summary"
          >
            {summary}
          </span>
          <code className="rounded border border-line bg-paper px-1.5 py-0.5 font-mono text-[11px] text-ink-2">
            {cronExpr.trim()}
          </code>
        </div>
        {errorMessage && activeMode !== "cron" ? (
          <p className="font-mono text-[11px] text-danger" role="alert">
            {errorMessage}
          </p>
        ) : null}
        {preview?.ok ? (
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
              <ul className="flex flex-col gap-0.5 font-mono text-[11px] text-ink-2">
                {preview.runs.map((iso) => (
                  <li key={iso} data-testid="cron-preview-run">
                    {formatPreviewInstant(iso, timezone, locale)}
                  </li>
                ))}
              </ul>
            </div>
          </>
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
              <button
                key={preset.id}
                aria-pressed={selected}
                className={clsx(
                  "rounded-md border px-2 py-1 font-mono text-[10.5px] transition-colors disabled:opacity-50",
                  selected
                    ? "border-amber-line bg-amber-soft text-amber"
                    : "border-line bg-ivory text-ink-2 hover:border-amber",
                )}
                disabled={isInert}
                type="button"
                onClick={() => {
                  if (isInert) return;
                  setForcedCronTab(false);
                  onCronChange(preset.expr);
                }}
              >
                {formatCronSummary(preset.expr, (k, v) => t(k, v))}
              </button>
            );
          })}
          <button
            aria-expanded={compactRawOpen}
            className="ml-auto rounded-md border border-line bg-paper px-2 py-1 font-mono text-[10.5px] text-ink-2 transition-colors hover:border-amber disabled:opacity-50"
            data-testid="cron-compact-toggle-raw"
            disabled={disabled}
            type="button"
            onClick={() => setCompactRawOpen((open) => !open)}
          >
            {compactRawOpen ? t("cron.hideCron") : t("cron.editCron")}
          </button>
        </div>

        {compactRawOpen ? (
          <div className="flex flex-col gap-2.5">
            <Tabs
              activeKey={activeMode}
              ariaLabel={t("cron.rawLabel")}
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
        ariaLabel={t("cron.rawLabel")}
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
