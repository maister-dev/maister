"use client";

import type { StatusChipTone } from "@/components/ui/status-chip";
import type { SchedulerJobKind } from "@/lib/db/schema";
import type { SchedulerProjectOption } from "@/lib/queries/scheduler";
import type {
  SchedulerJobRow,
  SchedulerRunScheduleOverviewViewRow,
  SchedulerScheduledLaunchOverviewView,
} from "@/types/scheduler";
import type { ReactElement } from "react";

import { PlusIcon } from "@heroicons/react/24/outline";
import clsx from "clsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState, useTransition } from "react";

import { AdminRunScheduleModal } from "@/components/admin/admin-run-schedule-modal";
import { SchedulerJobEditModal } from "@/components/admin/scheduler-job-edit-modal";
import { ListFilterControls } from "@/components/filters/list-filter-controls";
import { NumberedPagination } from "@/components/navigation/numbered-pagination";
import {
  formatCronSummary,
  formatDateTimeInTimezone,
  KNOWN_RUN_STATUS_KEYS,
  KNOWN_TASK_STATUS_KEYS,
} from "@/components/schedules/cron-summary-text";
import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { buttonRecipe } from "@/components/ui/primitives";
import { StatusChip } from "@/components/ui/status-chip";
import { NON_SINGLETON_SCHEDULER_JOB_KINDS } from "@/lib/scheduler/job-catalog";
import { summarizeSchedulerTargetForDisplay } from "@/lib/scheduler/job-targets";

export type SchedulerUnifiedRowType =
  "all" | "run_schedule" | "engine_job" | "one_time";

export interface SchedulerUnifiedFilters {
  type: SchedulerUnifiedRowType;
  projectId: string;
  jobKind: SchedulerJobKind | "all";
  state: "all" | "active" | "disabled";
}

export interface SchedulerUnifiedTableProps {
  filters: SchedulerUnifiedFilters;
  projects: SchedulerProjectOption[];
  schedules: SchedulerRunScheduleOverviewViewRow[];
  jobs: SchedulerJobRow[];
  launches: SchedulerScheduledLaunchOverviewView[];
  page: number;
  pageCount: number;
}

const OUTCOME_TONE: Record<
  NonNullable<SchedulerRunScheduleOverviewViewRow["lastFireOutcome"]>,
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

const ACTIVE_ONE_TIME_STATES = new Set([
  "Scheduled",
  "Dispatching",
  "RetryWaiting",
]);

const KNOWN_ONE_TIME_STATES = new Set([
  "Scheduled",
  "Dispatching",
  "RetryWaiting",
  "Launched",
  "Cancelled",
  "Failed",
]);

const KNOWN_JOB_STATUSES = new Set([
  "Claimed",
  "Running",
  "Succeeded",
  "Failed",
  "Skipped",
]);

function oneTimeStateTone(state: string): StatusChipTone {
  if (state === "Failed") return "danger";
  if (state === "Launched") return "good";
  if (ACTIVE_ONE_TIME_STATES.has(state)) return "attention";

  return "muted";
}

function isProjectScannerKind(kind: SchedulerJobKind): boolean {
  return kind === "repo_delivery_scan" || kind === "pr_state_scan";
}

export function SchedulerUnifiedTable({
  filters,
  projects,
  schedules,
  jobs,
  launches,
  page,
  pageCount,
}: SchedulerUnifiedTableProps): ReactElement {
  const t = useTranslations("adminScheduler");
  const tBuilder = useTranslations("scheduleBuilder");
  const common = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  const [creatingSchedule, setCreatingSchedule] = useState(false);
  const [editingSchedule, setEditingSchedule] =
    useState<SchedulerRunScheduleOverviewViewRow | null>(null);
  const [creatingJob, setCreatingJob] = useState(false);
  const [editingJob, setEditingJob] = useState<SchedulerJobRow | null>(null);

  const applied = {
    type: filters.type === "all" ? "" : filters.type,
    projectId: filters.projectId,
    jobKind: filters.jobKind === "all" ? "" : filters.jobKind,
    state: filters.state === "all" ? "" : filters.state,
  };

  const pageHref = (target: number): string => {
    const params = new URLSearchParams();

    if (applied.type) params.set("type", applied.type);
    if (applied.projectId) params.set("projectId", applied.projectId);
    if (applied.jobKind) params.set("jobKind", applied.jobKind);
    if (applied.state) params.set("state", applied.state);
    if (target > 1) params.set("page", String(target));

    return params.size ? `/admin/scheduler?${params}` : "/admin/scheduler";
  };

  const showSchedules =
    page === 1 &&
    (filters.type === "all" || filters.type === "run_schedule") &&
    filters.jobKind === "all";
  const showJobs = filters.type === "all" || filters.type === "engine_job";
  const showLaunches =
    page === 1 &&
    (filters.type === "all" || filters.type === "one_time") &&
    filters.jobKind === "all";
  const showJobKindFilter =
    filters.type === "all" || filters.type === "engine_job";

  const visibleSchedules = showSchedules ? schedules : [];
  const visibleJobs = showJobs ? jobs : [];
  const visibleLaunches = showLaunches
    ? launches.filter((launch) => {
        if (filters.state === "active") {
          return ACTIVE_ONE_TIME_STATES.has(launch.state);
        }
        if (filters.state === "disabled") {
          return !ACTIVE_ONE_TIME_STATES.has(launch.state);
        }

        return true;
      })
    : [];

  const totalVisible =
    visibleSchedules.length + visibleJobs.length + visibleLaunches.length;

  const refresh = (): void => {
    startTransition(() => router.refresh());
  };

  return (
    <section
      aria-busy={pending}
      className="rounded-[14px] border border-line bg-paper shadow-[var(--shadow-sm)]"
      data-testid="scheduler-unified-section"
    >
      <div className="flex flex-col gap-3 border-b border-line px-5 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="m-0 text-[17px] font-semibold tracking-[-0.015em] text-ink">
              {t("unifiedTitle")}
            </h2>
            <p className="mt-1 text-[12.5px] leading-[1.5] text-mute">
              {t("unifiedSub")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              className="shrink-0"
              data-testid="admin-new-schedule-button"
              disabled={projects.length === 0}
              type="button"
              variant="primary"
              onClick={() => setCreatingSchedule(true)}
            >
              <PlusIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
              {t("newSchedule")}
            </Button>
            <Button
              className="shrink-0"
              data-testid="admin-new-job-button"
              type="button"
              variant="secondary"
              onClick={() => setCreatingJob(true)}
            >
              <PlusIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
              {t("newJob")}
            </Button>
          </div>
        </div>

        <ListFilterControls
          applied={applied}
          label={t("unifiedTitle")}
          selects={[
            {
              key: "type",
              label: t("filterTypeAll"),
              options: [
                { value: "", label: t("filterTypeAll") },
                { value: "run_schedule", label: t("rowType.run_schedule") },
                { value: "engine_job", label: t("rowType.engine_job") },
                { value: "one_time", label: t("rowType.one_time") },
              ],
            },
            {
              key: "projectId",
              label: t("filterProjectAll"),
              options: [
                { value: "", label: t("filterProjectAll") },
                { value: "__global__", label: t("filterProjectGlobal") },
                ...projects.map((project) => ({
                  value: project.id,
                  label: project.name,
                })),
              ],
            },
            ...(showJobKindFilter
              ? [
                  {
                    key: "jobKind",
                    label: t("filterKindAll"),
                    options: [
                      { value: "", label: t("filterKindAll") },
                      ...NON_SINGLETON_SCHEDULER_JOB_KINDS.map((value) => ({
                        value,
                        label: t(`kind.${value}`),
                      })),
                    ],
                  },
                ]
              : []),
            {
              key: "state",
              label: t("filterStateAll"),
              options: [
                { value: "", label: t("filterStateAll") },
                { value: "active", label: t("state.active") },
                { value: "disabled", label: t("state.disabled") },
              ],
            },
          ]}
        />
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[1120px] border-collapse text-left">
          <thead className="border-b border-line bg-ivory">
            <tr className="font-mono text-[10px] uppercase tracking-[0.12em] text-mute">
              <th className="px-5 py-3">{t("columnItem")}</th>
              <th className="px-4 py-3">{t("projectLabel")}</th>
              <th className="px-4 py-3">{t("columnSchedule")}</th>
              <th className="px-4 py-3">{t("stateLabel")}</th>
              <th className="px-4 py-3">{t("nextRun")}</th>
              <th className="px-4 py-3">{t("columnLastActivity")}</th>
              <th className="px-5 py-3 text-right">{t("actions")}</th>
            </tr>
          </thead>
          <tbody>
            {totalVisible === 0 ? (
              <tr>
                <td
                  className="px-5 py-8 text-center font-mono text-[11.5px] text-mute"
                  colSpan={7}
                >
                  {t("unifiedNoResults")}
                </td>
              </tr>
            ) : (
              <>
                {visibleSchedules.map((schedule) => (
                  <ScheduleUnifiedRow
                    key={`schedule:${schedule.scheduleId}`}
                    locale={locale}
                    pending={pending}
                    schedule={schedule}
                    t={t}
                    tBuilder={tBuilder}
                    onEdit={() => setEditingSchedule(schedule)}
                  />
                ))}
                {visibleJobs.map((job) => (
                  <EngineJobUnifiedRow
                    key={`job:${job.id}`}
                    job={job}
                    locale={locale}
                    pending={pending}
                    t={t}
                    tBuilder={tBuilder}
                    onEdit={() => setEditingJob(job)}
                  />
                ))}
                {visibleLaunches.map((launch) => (
                  <OneTimeLaunchUnifiedRow
                    key={`launch:${launch.scheduledLaunchId}`}
                    launch={launch}
                    t={t}
                    tBuilder={tBuilder}
                  />
                ))}
              </>
            )}
          </tbody>
        </table>
      </div>

      {showJobs && pageCount > 1 ? (
        <NumberedPagination
          currentPage={page}
          hrefForPage={pageHref}
          labels={{
            ariaLabel: t("unifiedTitle"),
            next: common("nextPage"),
            page: common.raw("pageNumber"),
            previous: common("previousPage"),
          }}
          pageCount={pageCount}
          surface="panel"
        />
      ) : null}

      {creatingSchedule ? (
        <AdminRunScheduleModal
          initialProjectId={
            filters.projectId && filters.projectId !== "__global__"
              ? filters.projectId
              : ""
          }
          projects={projects}
          onClose={() => setCreatingSchedule(false)}
          onSaved={refresh}
        />
      ) : null}

      {editingSchedule ? (
        <AdminRunScheduleModal
          editingSchedule={editingSchedule}
          projects={projects}
          onClose={() => setEditingSchedule(null)}
          onSaved={refresh}
        />
      ) : null}

      {creatingJob ? (
        <SchedulerJobEditModal
          initialProjectId={filters.projectId}
          job={null}
          projects={projects}
          onClose={() => setCreatingJob(false)}
          onSaved={refresh}
        />
      ) : null}

      {editingJob ? (
        <SchedulerJobEditModal
          job={editingJob}
          projects={projects}
          onClose={() => setEditingJob(null)}
          onSaved={refresh}
        />
      ) : null}
    </section>
  );
}

function ScheduleUnifiedRow({
  schedule,
  locale,
  pending,
  t,
  tBuilder,
  onEdit,
}: {
  schedule: SchedulerRunScheduleOverviewViewRow;
  locale: string;
  pending: boolean;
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
        {formatDateTimeInTimezone(
          schedule.nextFireAt,
          schedule.timezone,
          locale,
        ) ?? "—"}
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
                {formatDateTimeInTimezone(
                  schedule.queuedFireAt,
                  schedule.timezone,
                  locale,
                ) ?? "—"}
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
            disabled={pending}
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

function EngineJobUnifiedRow({
  job,
  locale,
  pending,
  t,
  tBuilder,
  onEdit,
}: {
  job: SchedulerJobRow;
  locale: string;
  pending: boolean;
  t: ReturnType<typeof useTranslations<"adminScheduler">>;
  tBuilder: ReturnType<typeof useTranslations<"scheduleBuilder">>;
  onEdit: () => void;
}): ReactElement {
  const isDisabled = job.disabledAt !== null;
  const isScanner = isProjectScannerKind(job.jobKind);
  const targetSummary = summarizeSchedulerTargetForDisplay({
    jobKind: job.jobKind,
    target: job.target,
  });
  const cronSummary = job.cronExpr
    ? formatCronSummary(job.cronExpr, (k, v) => tBuilder(k, v))
    : null;
  const localizedJobStatus =
    job.lastStatus && KNOWN_JOB_STATUSES.has(job.lastStatus)
      ? t(`clockCard.jobStatus.${job.lastStatus}`)
      : job.lastStatus;
  const nextRunInJobTz =
    job.cronExpr && job.timezone
      ? formatDateTimeInTimezone(job.nextRunAt, job.timezone, locale)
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
              targetSummary.ok ? "text-ink-2" : "font-mono text-danger",
            )}
            title={
              targetSummary.ok
                ? targetSummary.summary
                : targetSummary.errorMessage
            }
          >
            {targetSummary.ok ? targetSummary.summary : t("invalidTarget")}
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
            {job.cadenceIntervalSeconds ?? "—"}
            {t("secondsSuffix")}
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
        {nextRunInJobTz ?? <LocalTime iso={job.nextRunAt} />}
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
          disabled={pending}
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

function OneTimeLaunchUnifiedRow({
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
  const localizedState = KNOWN_ONE_TIME_STATES.has(launch.state)
    ? tBuilder(`modal.oneTimeStates.${launch.state}`)
    : launch.state;

  return (
    <tr
      className="border-b border-line align-middle last:border-b-0"
      data-testid={`unified-launch-row-${launch.scheduledLaunchId}`}
    >
      <td className="px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <StatusChip tone="attention">{t("rowType.one_time")}</StatusChip>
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
      <td className="px-4 py-3.5 font-mono text-[10.5px] text-mute">
        {t("scheduledLaunches.attempt")} {launch.attemptCount}
        {launch.latestOutcome ? ` · ${launch.latestOutcome}` : ""}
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
