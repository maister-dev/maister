"use client";

import type { RunScheduleFireOutcome, SchedulerJobKind } from "@/lib/db/schema";
import type {
  SchedulerJobRow,
  SchedulerRunScheduleOverviewViewRow,
  SchedulerScheduledLaunchOverviewView,
} from "@/types/scheduler";
import type { useTranslations } from "next-intl";
import type { ReactElement } from "react";

import clsx from "clsx";
import Link from "next/link";

import {
  formatCronSummary,
  formatDateTimeInTimezone,
  KNOWN_JOB_STATUSES,
  KNOWN_ONE_TIME_OUTCOME_KEYS,
  KNOWN_ONE_TIME_STATE_KEYS,
  KNOWN_RUN_STATUS_KEYS,
  KNOWN_TASK_STATUS_KEYS,
} from "@/components/schedules/cron-summary-text";
import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { buttonRecipe } from "@/components/ui/primitives";
import { StatusChip, type StatusChipTone } from "@/components/ui/status-chip";
import { parseSchedulerTargetForDisplay } from "@/lib/scheduler/job-targets";

const OUTCOME_TONE: Record<RunScheduleFireOutcome, StatusChipTone> = {
  launched: "good",
  queued_pending: "attention",
  catchup_queued: "attention",
  dispatching: "attention",
  skipped_task_busy: "muted",
  skipped_cap: "muted",
  skipped_target_terminal: "muted",
  skipped_crashed: "danger",
  skipped_flagged: "attention",
  skipped_clarification_pending: "attention",
  skipped_blocked: "muted",
  skipped_unconfigured: "attention",
  launch_failed: "danger",
  incompatible_disabled: "danger",
};

function oneTimeStateTone(state: string): StatusChipTone {
  if (state === "Launched") return "good";
  if (state === "Failed") return "danger";
  if (
    state === "Scheduled" ||
    state === "Dispatching" ||
    state === "RetryWaiting"
  ) {
    return "attention";
  }

  return "muted";
}

function isProjectScannerKind(jobKind: SchedulerJobKind): boolean {
  return jobKind === "repo_delivery_scan" || jobKind === "pr_state_scan";
}

export function ScheduleUnifiedRow({
  schedule,
  locale,
  t,
  tBuilder,
  onEdit,
}: {
  schedule: SchedulerRunScheduleOverviewViewRow;
  locale: string;
  t: ReturnType<typeof useTranslations<"adminScheduler">>;
  tBuilder: ReturnType<typeof useTranslations<"scheduleBuilder">>;
  onEdit: () => void;
}): ReactElement {
  const cronSummary = formatCronSummary(schedule.cronExpr, (k, v) =>
    tBuilder(k, v),
  );
  const automationsHref = `/projects/${encodeURIComponent(schedule.projectSlug)}?tab=automations`;
  const lastRunHref = schedule.lastRunId
    ? `/runs/${encodeURIComponent(schedule.lastRunId)}`
    : null;
  const localizedTaskStatus = KNOWN_TASK_STATUS_KEYS.has(schedule.taskStatus)
    ? tBuilder(`events.taskStatuses.${schedule.taskStatus}`)
    : schedule.taskStatus;
  const localizedLastRunStatus =
    schedule.lastRunStatus && KNOWN_RUN_STATUS_KEYS.has(schedule.lastRunStatus)
      ? tBuilder(`panel.runStatuses.${schedule.lastRunStatus}`)
      : schedule.lastRunStatus;
  const nextFireLabel = formatDateTimeInTimezone(
    schedule.nextFireAt,
    schedule.timezone,
    locale,
    { includeTimeZoneName: true },
  );
  const queuedFireLabel = schedule.queuedFireAt
    ? formatDateTimeInTimezone(
        schedule.queuedFireAt,
        schedule.timezone,
        locale,
        { includeTimeZoneName: true },
      )
    : null;

  return (
    <tr
      className="border-b border-line align-middle last:border-b-0"
      data-testid={`unified-schedule-row-${schedule.scheduleId}`}
    >
      <td className="px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <StatusChip tone="neutral">{t("rowType.run_schedule")}</StatusChip>
          <span
            className="max-w-[240px] truncate text-[12.5px] font-semibold text-ink"
            title={schedule.scheduleName}
          >
            {schedule.scheduleName}
          </span>
        </div>
        <div
          className="mt-1 max-w-[300px] truncate text-[11.5px] text-ink-2"
          title={`#${schedule.taskNumber} ${schedule.taskTitle}`}
        >
          #{schedule.taskNumber} {schedule.taskTitle} ·{" "}
          <span className="font-mono text-[10px] text-mute">
            {localizedTaskStatus}
          </span>
        </div>
      </td>
      <td className="px-4 py-3.5">
        <Link
          className="block max-w-[180px] truncate text-[12px] font-semibold text-ink-2 underline-offset-2 hover:underline"
          href={automationsHref}
          title={schedule.projectName}
        >
          {schedule.projectName}
        </Link>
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
          <div
            className="mt-1 max-w-[220px] truncate font-mono text-[10px] text-mute"
            title={schedule.runnerId}
          >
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
        {nextFireLabel ? (
          <time dateTime={schedule.nextFireAt} title={schedule.timezone}>
            {nextFireLabel}
          </time>
        ) : (
          "—"
        )}
        {schedule.queueOnePending ? (
          <div className="mt-1.5">
            <StatusChip tone="attention">
              {t("schedules.queuedCatchUp")}
            </StatusChip>
            {schedule.queuedFireAt && queuedFireLabel ? (
              <div
                suppressHydrationWarning
                className="mt-1 text-[10px] tabular-nums text-mute"
              >
                <time
                  dateTime={schedule.queuedFireAt}
                  title={schedule.timezone}
                >
                  {queuedFireLabel}
                </time>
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
                  ? "animate-pulse motion-reduce:animate-none"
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
              aria-label={
                localizedLastRunStatus
                  ? `${localizedLastRunStatus} · ${t("schedules.openLastRun")} · ${schedule.scheduleName}`
                  : `${t("schedules.openLastRun")} · ${schedule.scheduleName}`
              }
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
            className="mt-1 max-w-[240px] truncate font-mono text-[10px] tracking-[0.02em] text-danger"
            title={schedule.lastFireError}
          >
            {schedule.lastFireError}
          </div>
        ) : null}
        {schedule.lastFiredAt ? (
          <div className="mt-1 font-mono text-[10px] tabular-nums text-mute">
            <LocalTime iso={schedule.lastFiredAt} />
          </div>
        ) : null}
      </td>
      <td className="px-5 py-3.5 text-right">
        <div className="inline-flex items-center gap-2">
          <Button
            aria-label={`${t("edit")} · ${schedule.scheduleName}`}
            size="sm"
            type="button"
            variant="secondary"
            onClick={onEdit}
          >
            {t("edit")}
          </Button>
          <Link
            aria-label={`${t("schedules.openProjectSchedules")} · ${schedule.scheduleName}`}
            className={buttonRecipe({ size: "sm", variant: "secondary" })}
            href={automationsHref}
          >
            {t("schedules.openProjectSchedules")}
          </Link>
        </div>
      </td>
    </tr>
  );
}

export function EngineJobUnifiedRow({
  job,
  locale,
  t,
  tBuilder,
  onEdit,
}: {
  job: SchedulerJobRow;
  locale: string;
  t: ReturnType<typeof useTranslations<"adminScheduler">>;
  tBuilder: ReturnType<typeof useTranslations<"scheduleBuilder">>;
  onEdit: () => void;
}): ReactElement {
  const isDisabled = job.disabledAt !== null;
  const isScanner = isProjectScannerKind(job.jobKind);
  const parsedTarget = parseSchedulerTargetForDisplay({
    jobKind: job.jobKind,
    target: job.target,
  });
  const targetDisplayText = parsedTarget.ok
    ? parsedTarget.kind === "http_ping"
      ? parsedTarget.timeoutMs !== undefined
        ? t("targetSummary.httpPingTimeout", {
            url: parsedTarget.url,
            timeoutMs: parsedTarget.timeoutMs,
          })
        : t("targetSummary.httpPing", { url: parsedTarget.url })
      : parsedTarget.kind === "console_ping"
        ? parsedTarget.timeoutMs !== undefined
          ? t("targetSummary.consolePingTimeout", {
              host: parsedTarget.host,
              timeoutMs: parsedTarget.timeoutMs,
            })
          : t("targetSummary.consolePing", { host: parsedTarget.host })
        : parsedTarget.kind === "flow_run"
          ? parsedTarget.runnerId
            ? t("targetSummary.flowRunWithRunner", {
                taskId: parsedTarget.taskId,
                runnerId: parsedTarget.runnerId,
              })
            : t("targetSummary.flowRun", { taskId: parsedTarget.taskId })
          : t("targetSummary.none")
    : t("invalidTarget");
  const cronSummary = job.cronExpr
    ? formatCronSummary(job.cronExpr, (k, v) => tBuilder(k, v))
    : null;
  const localizedJobStatus =
    job.lastStatus && KNOWN_JOB_STATUSES.has(job.lastStatus)
      ? t(`clockCard.jobStatus.${job.lastStatus}`)
      : job.lastStatus;
  const nextRunInJobTz =
    job.cronExpr && job.timezone
      ? formatDateTimeInTimezone(job.nextRunAt, job.timezone, locale, {
          includeTimeZoneName: true,
        })
      : null;

  return (
    <tr
      className="border-b border-line align-middle last:border-b-0"
      data-testid={`unified-job-row-${job.id}`}
    >
      <td className="px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <StatusChip tone={isScanner ? "muted" : "neutral"}>
            {isScanner ? t("rowType.project_scanner") : t("rowType.engine_job")}
          </StatusChip>
          <span
            className="max-w-[260px] truncate font-mono text-[11.5px] font-semibold text-ink"
            title={job.id}
          >
            {job.id}
          </span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <span className="font-mono text-[10px] text-mute">
            {t(`kind.${job.jobKind}`)}
          </span>
          <span
            className={clsx(
              "max-w-[240px] truncate text-[11.5px]",
              parsedTarget.ok ? "text-ink-2" : "font-mono text-danger",
            )}
            title={
              parsedTarget.ok ? targetDisplayText : parsedTarget.errorMessage
            }
          >
            {targetDisplayText}
          </span>
        </div>
      </td>
      <td className="px-4 py-3.5">
        {job.projectSlug ? (
          <Link
            className="block max-w-[180px] truncate text-[12px] font-semibold text-ink-2 underline-offset-2 hover:underline"
            href={`/projects/${encodeURIComponent(job.projectSlug)}?tab=automations`}
            title={job.projectName ?? job.projectSlug}
          >
            {job.projectName ?? job.projectSlug}
          </Link>
        ) : (
          <span className="font-mono text-[11px] text-mute">
            {t("globalProjectLabel")}
          </span>
        )}
      </td>
      <td className="px-4 py-3.5">
        {job.cronExpr ? (
          <>
            <div className="text-[12px] font-medium text-ink">
              {cronSummary}
            </div>
            <div className="mt-0.5 font-mono text-[11px] text-ink-2">
              {job.cronExpr}
            </div>
            {job.timezone ? (
              <div className="mt-1 font-mono text-[10px] text-mute">
                {job.timezone}
              </div>
            ) : null}
          </>
        ) : (
          <span className="font-mono text-[11px] tabular-nums text-ink-2">
            {typeof job.cadenceIntervalSeconds === "number"
              ? `${job.cadenceIntervalSeconds}${t("secondsSuffix")}`
              : "—"}
          </span>
        )}
      </td>
      <td className="px-4 py-3.5">
        <StatusChip tone={isDisabled ? "muted" : "good"}>
          {isDisabled ? t("state.disabled") : t("state.active")}
        </StatusChip>
      </td>
      <td
        className="px-4 py-3.5 font-mono text-[10.5px] tabular-nums text-mute"
        suppressHydrationWarning={nextRunInJobTz !== null}
      >
        {nextRunInJobTz ? (
          <time dateTime={job.nextRunAt} title={job.timezone ?? undefined}>
            {nextRunInJobTz}
          </time>
        ) : (
          <LocalTime iso={job.nextRunAt} />
        )}
      </td>
      <td className="px-4 py-3.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {job.lastStatus === "Failed" || job.consecutiveFailures > 0 ? (
            <StatusChip
              tone={job.lastStatus === "Failed" ? "danger" : "attention"}
            >
              {job.consecutiveFailures}/{job.maxFailures}
              {localizedJobStatus ? ` · ${localizedJobStatus}` : ""}
            </StatusChip>
          ) : (
            <span className="font-mono text-[11px] tabular-nums text-ink-2">
              {job.consecutiveFailures}/{job.maxFailures}
              {localizedJobStatus ? ` · ${localizedJobStatus}` : ""}
            </span>
          )}
        </div>
        {job.lastErrorCode ? (
          <div
            className="mt-1 max-w-[220px] truncate font-mono text-[10px] text-danger"
            title={job.lastErrorCode}
          >
            {job.lastErrorCode}
          </div>
        ) : null}
        {job.lastFinishedAt ? (
          <div className="mt-1 font-mono text-[10px] tabular-nums text-mute">
            <LocalTime iso={job.lastFinishedAt} />
          </div>
        ) : null}
      </td>
      <td className="px-5 py-3.5 text-right">
        <Button
          aria-label={`${t("edit")} · ${job.id}`}
          size="sm"
          type="button"
          variant="secondary"
          onClick={onEdit}
        >
          {t("edit")}
        </Button>
      </td>
    </tr>
  );
}

export function OneTimeLaunchUnifiedRow({
  launch,
  t,
  tBuilder,
}: {
  launch: SchedulerScheduledLaunchOverviewView;
  t: ReturnType<typeof useTranslations<"adminScheduler">>;
  tBuilder: ReturnType<typeof useTranslations<"scheduleBuilder">>;
}): ReactElement {
  const automationsHref = `/projects/${encodeURIComponent(launch.projectSlug)}?tab=automations`;
  const taskRef = `${launch.taskKey}-${launch.taskNumber}`;
  const localizedState = KNOWN_ONE_TIME_STATE_KEYS.has(launch.state)
    ? tBuilder(`modal.oneTimeStates.${launch.state}`)
    : launch.state;
  const localizedOutcome =
    launch.latestOutcome &&
    KNOWN_ONE_TIME_OUTCOME_KEYS.has(launch.latestOutcome)
      ? t(`scheduledLaunches.outcomes.${launch.latestOutcome}`)
      : launch.latestOutcome;

  return (
    <tr
      className="border-b border-line align-middle last:border-b-0"
      data-testid={`unified-launch-row-${launch.scheduledLaunchId}`}
    >
      <td className="px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <StatusChip tone="neutral">{t("rowType.one_time")}</StatusChip>
          <span
            className="max-w-[260px] truncate text-[12.5px] font-semibold text-ink"
            title={`${taskRef} ${launch.taskTitle}`}
          >
            {taskRef} {launch.taskTitle}
          </span>
        </div>
      </td>
      <td className="px-4 py-3.5">
        <Link
          className="block max-w-[180px] truncate text-[12px] font-semibold text-ink-2 underline-offset-2 hover:underline"
          href={automationsHref}
          title={launch.projectName}
        >
          {launch.projectName}
        </Link>
      </td>
      <td className="px-4 py-3.5 font-mono text-[11px] text-mute">
        {t("rowType.one_time")}
      </td>
      <td className="px-4 py-3.5">
        <StatusChip tone={oneTimeStateTone(launch.state)}>
          {localizedState}
        </StatusChip>
      </td>
      <td className="px-4 py-3.5 font-mono text-[10.5px] tabular-nums text-mute">
        {launch.nextAttemptAt ? <LocalTime iso={launch.nextAttemptAt} /> : "—"}
      </td>
      <td className="px-4 py-3.5 font-mono text-[10.5px] tabular-nums text-mute">
        {t("scheduledLaunches.attempt")} {launch.attemptCount}
        {localizedOutcome ? ` · ${localizedOutcome}` : ""}
        {launch.errorCode ? (
          <div
            className="mt-1 max-w-[220px] truncate text-danger"
            title={launch.errorCode}
          >
            {launch.errorCode}
          </div>
        ) : null}
      </td>
      <td className="px-5 py-3.5 text-right">
        <Link
          aria-label={`${t("schedules.openProjectSchedules")} · ${taskRef}`}
          className={buttonRecipe({ size: "sm", variant: "secondary" })}
          href={automationsHref}
        >
          {t("schedules.openProjectSchedules")}
        </Link>
      </td>
    </tr>
  );
}
