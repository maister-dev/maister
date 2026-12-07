"use client";

import type { SchedulerRunScheduleOverviewViewRow } from "@/types/scheduler";
import type { StatusChipTone } from "@/components/ui/status-chip";
import type { ReactElement } from "react";

import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";

import { formatCronSummary } from "@/components/schedules/cron-summary-text";
import { StatusChip } from "@/components/ui/status-chip";

export type SchedulerRunScheduleOverviewRow =
  SchedulerRunScheduleOverviewViewRow;

export interface SchedulerRunSchedulesOverviewProps {
  schedules: SchedulerRunScheduleOverviewRow[];
}

const OUTCOME_TONE: Record<
  NonNullable<SchedulerRunScheduleOverviewRow["lastFireOutcome"]>,
  StatusChipTone
> = {
  catchup_queued: "attention",
  dispatching: "attention",
  launch_failed: "danger",
  incompatible_disabled: "danger",
  launched: "good",
  queued_pending: "attention",
  skipped_blocked: "muted",
  skipped_cap: "muted",
  skipped_crashed: "muted",
  skipped_flagged: "muted",
  skipped_clarification_pending: "muted",
  skipped_task_busy: "muted",
  skipped_target_terminal: "muted",
  skipped_unconfigured: "muted",
};

const KNOWN_TASK_STATUSES = new Set(["Backlog", "InFlight", "Done", "Abandoned"]);
const KNOWN_RUN_STATUSES = new Set([
  "Pending",
  "Running",
  "NeedsInput",
  "NeedsInputIdle",
  "HumanWorking",
  "Waiting",
  "WaitingOnChildren",
  "Review",
  "Done",
  "Abandoned",
  "Crashed",
  "Failed",
]);

function formatInTimezone(
  iso: string | null,
  timeZone: string,
  locale: string,
): string {
  if (!iso) return "—";

  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function SchedulerRunSchedulesOverview({
  schedules,
}: SchedulerRunSchedulesOverviewProps): ReactElement {
  const t = useTranslations("adminScheduler");

  return (
    <section className="rounded-[14px] border border-line bg-paper shadow-[var(--shadow-sm)]">
      <div className="border-b border-line px-5 py-4">
        <h2 className="m-0 text-[17px] font-semibold tracking-[-0.015em] text-ink">
          {t("schedules.tableTitle")}
        </h2>
        <p className="mt-1 text-[12.5px] leading-[1.5] text-mute">
          {t("schedules.tableSub")}
        </p>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[1180px] border-collapse text-left">
          <thead className="border-b border-line bg-ivory">
            <tr className="font-mono text-[10px] uppercase tracking-[0.12em] text-mute">
              <th className="px-5 py-3">{t("schedules.schedule")}</th>
              <th className="px-4 py-3">{t("projectLabel")}</th>
              <th className="px-4 py-3">{t("schedules.task")}</th>
              <th className="px-4 py-3">{t("schedules.cron")}</th>
              <th className="px-4 py-3">{t("stateLabel")}</th>
              <th className="px-4 py-3">{t("schedules.nextFire")}</th>
              <th className="px-4 py-3">{t("schedules.lastOutcome")}</th>
              <th className="px-5 py-3 text-right">{t("actions")}</th>
            </tr>
          </thead>
          <tbody>
            {schedules.length === 0 ? (
              <tr>
                <td
                  className="px-5 py-8 text-center font-mono text-[11.5px] text-mute"
                  colSpan={8}
                >
                  {t("schedules.noResults")}
                </td>
              </tr>
            ) : (
              schedules.map((schedule) => (
                <ScheduleRow key={schedule.scheduleId} schedule={schedule} />
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function ScheduleRow({
  schedule,
}: {
  schedule: SchedulerRunScheduleOverviewRow;
}): ReactElement {
  const t = useTranslations("adminScheduler");
  const tBuilder = useTranslations("scheduleBuilder");
  const locale = useLocale();
  const cronSummary = formatCronSummary(schedule.cronExpr, (k, v) =>
    tBuilder(k, v),
  );
  const automationsHref = `/projects/${encodeURIComponent(schedule.projectSlug)}?tab=automations`;
  const lastRunHref = schedule.lastRunId
    ? `/runs/${encodeURIComponent(schedule.lastRunId)}`
    : null;
  const localizedTaskStatus = KNOWN_TASK_STATUSES.has(schedule.taskStatus)
    ? tBuilder(`events.taskStatuses.${schedule.taskStatus}`)
    : schedule.taskStatus;
  const localizedLastRunStatus =
    schedule.lastRunStatus && KNOWN_RUN_STATUSES.has(schedule.lastRunStatus)
      ? tBuilder(`panel.runStatuses.${schedule.lastRunStatus}`)
      : schedule.lastRunStatus;

  return (
    <tr className="border-b border-line align-middle last:border-b-0">
      <td className="px-5 py-3.5">
        <div className="max-w-[220px] truncate font-semibold text-[12.5px] text-ink">
          {schedule.scheduleName}
        </div>
        <div className="mt-1 font-mono text-[10px] text-mute">
          {schedule.scheduleId}
        </div>
      </td>
      <td className="px-4 py-3.5">
        <Link
          className="block max-w-[180px] truncate text-[12px] font-semibold text-ink-2 underline-offset-2 hover:underline"
          href={automationsHref}
        >
          {schedule.projectName}
        </Link>
      </td>
      <td className="px-4 py-3.5">
        <div className="max-w-[240px] truncate text-[12px] text-ink-2">
          #{schedule.taskNumber} {schedule.taskTitle}
        </div>
        <div className="mt-1 font-mono text-[10px] text-mute">
          {localizedTaskStatus}
        </div>
      </td>
      <td className="px-4 py-3.5">
        <div className="text-[12px] font-medium text-ink">{cronSummary}</div>
        <div className="mt-0.5 font-mono text-[11px] text-ink-2">
          {schedule.cronExpr}
        </div>
        <div className="mt-1 font-mono text-[10px] text-mute">
          {schedule.timezone} ·{" "}
          {t(`schedules.overlap.${schedule.overlapPolicy}`)}
        </div>
        {schedule.runnerId ? (
          <div className="mt-1 max-w-[220px] truncate font-mono text-[10px] text-mute">
            {schedule.runnerId}
          </div>
        ) : null}
      </td>
      <td className="px-4 py-3.5">
        <StatusChip tone={schedule.enabled ? "good" : "muted"}>
          {schedule.enabled ? t("state.active") : t("state.disabled")}
        </StatusChip>
      </td>
      <td
        suppressHydrationWarning
        className="px-4 py-3.5 font-mono text-[10.5px] tabular-nums text-mute"
      >
        {formatInTimezone(schedule.nextFireAt, schedule.timezone, locale)}
        {schedule.queueOnePending ? (
          <div className="mt-1.5">
            <StatusChip tone="attention">
              {t("schedules.queuedCatchUp")}
            </StatusChip>
            {schedule.queuedFireAt ? (
              <div
                suppressHydrationWarning
                className="mt-1 text-[10px] tabular-nums text-mute"
              >
                {formatInTimezone(
                  schedule.queuedFireAt,
                  schedule.timezone,
                  locale,
                )}
              </div>
            ) : null}
          </div>
        ) : null}
      </td>
      <td suppressHydrationWarning className="px-4 py-3.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {schedule.lastFireOutcome ? (
            <StatusChip
              className={
                schedule.lastFireOutcome === "dispatching"
                  ? "animate-pulse"
                  : undefined
              }
              tone={OUTCOME_TONE[schedule.lastFireOutcome]}
            >
              {t(`schedules.outcome.${schedule.lastFireOutcome}`)}
            </StatusChip>
          ) : (
            <span className="font-mono text-[11px] text-mute">—</span>
          )}
          {lastRunHref ? (
            <StatusChip
              aria-label={`${t("schedules.openLastRun")} · ${schedule.scheduleName}`}
              className="underline-offset-2 hover:underline"
              href={lastRunHref}
            >
              {localizedLastRunStatus ?? t("schedules.openLastRun")}
            </StatusChip>
          ) : localizedLastRunStatus ? (
            <StatusChip tone="neutral">{localizedLastRunStatus}</StatusChip>
          ) : null}
        </div>
        {schedule.lastFireError ? (
          <div
            className="mt-1 max-w-[260px] truncate font-mono text-[10px] tracking-[0.02em] text-danger"
            title={schedule.lastFireError}
          >
            {schedule.lastFireError}
          </div>
        ) : null}
        {schedule.lastFiredAt ? (
          <div
            suppressHydrationWarning
            className="mt-1 font-mono text-[10px] tabular-nums text-mute"
          >
            {formatInTimezone(schedule.lastFiredAt, schedule.timezone, locale)}
          </div>
        ) : null}
      </td>
      <td className="px-5 py-3.5 text-right">
        <Link
          aria-label={`${t("schedules.openProjectSchedules")} · ${schedule.scheduleName}`}
          className="touch-manipulation rounded-md border border-line bg-paper px-3 py-1.5 font-mono text-[10.5px] font-semibold tracking-[0.03em] text-ink-2 transition-colors hover:border-mute hover:text-ink"
          href={automationsHref}
        >
          {t("schedules.openProjectSchedules")}
        </Link>
      </td>
    </tr>
  );
}
