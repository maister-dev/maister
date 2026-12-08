"use client";

import type { SchedulerJobKind } from "@/lib/db/schema";
import type {
  SchedulerJobRow,
  SchedulerProjectOption,
  SchedulerRunScheduleOverviewViewRow,
  SchedulerScheduledLaunchOverviewView,
} from "@/types/scheduler";
import type { ReactElement } from "react";

import { PlusIcon } from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useMemo, useState, useTransition } from "react";

import { AdminRunScheduleModal } from "@/components/admin/admin-run-schedule-modal";
import { SchedulerJobEditModal } from "@/components/admin/scheduler-job-edit-modal";
import {
  EngineJobUnifiedRow,
  OneTimeLaunchUnifiedRow,
  ScheduleUnifiedRow,
} from "@/components/admin/scheduler-unified-rows";
import { FilterBar } from "@/components/filters/filter-bar";
import { useUrlFilters } from "@/components/filters/use-url-filters";
import { Button } from "@/components/ui/button";
import { NumberedPagination } from "@/components/navigation/numbered-pagination";
import { SelectField } from "@/components/ui/select-field";
import { NON_SINGLETON_SCHEDULER_JOB_KINDS } from "@/lib/scheduler/job-catalog";

export type SchedulerUnifiedRowType =
  "all" | "run_schedule" | "engine_job" | "one_time";

export type SchedulerUnifiedFilters = {
  type: SchedulerUnifiedRowType;
  projectId: string;
  jobKind: SchedulerJobKind | "all";
  state: "all" | "active" | "disabled";
};

export interface SchedulerUnifiedTableProps {
  schedules: SchedulerRunScheduleOverviewViewRow[];
  jobs: SchedulerJobRow[];
  launches: SchedulerScheduledLaunchOverviewView[];
  projects: SchedulerProjectOption[];
  filters: SchedulerUnifiedFilters;
  page: number;
  pageCount: number;
}

const FILTER_DEFAULTS = {
  type: "",
  projectId: "",
  jobKind: "",
  state: "",
};

const ACTIVE_ONE_TIME_STATES = new Set([
  "Scheduled",
  "Dispatching",
  "RetryWaiting",
]);

export function SchedulerUnifiedTable({
  schedules,
  jobs,
  launches,
  projects,
  filters,
  page,
  pageCount,
}: SchedulerUnifiedTableProps): ReactElement {
  const t = useTranslations("adminScheduler");
  const tBuilder = useTranslations("scheduleBuilder");
  const common = useTranslations("common");
  const locale = useLocale();
  const router = useRouter();
  const [isRefreshing, startTransition] = useTransition();

  const [creatingSchedule, setCreatingSchedule] = useState(false);
  const [editingSchedule, setEditingSchedule] =
    useState<SchedulerRunScheduleOverviewViewRow | null>(null);
  const [creatingJob, setCreatingJob] = useState(false);
  const [editingJob, setEditingJob] = useState<SchedulerJobRow | null>(null);

  const applied = useMemo(
    () => ({
      type: filters.type === "all" ? "" : filters.type,
      projectId: filters.projectId,
      jobKind: filters.jobKind === "all" ? "" : filters.jobKind,
      state: filters.state === "all" ? "" : filters.state,
    }),
    [filters.jobKind, filters.projectId, filters.state, filters.type],
  );

  const {
    clearFilters,
    hasActiveFilters,
    isPending: isFilterPending,
    setFilter,
    setFilters,
    values,
  } = useUrlFilters({
    appliedValues: applied,
    defaults: FILTER_DEFAULTS,
  });

  const pending = isRefreshing || isFilterPending;

  const pageHref = (target: number): string => {
    const params = new URLSearchParams();

    if (applied.type) params.set("type", applied.type);
    if (applied.projectId) params.set("projectId", applied.projectId);
    if (applied.jobKind) params.set("jobKind", applied.jobKind);
    if (applied.state) params.set("state", applied.state);
    if (target > 1) params.set("page", String(target));

    return params.size ? `/admin/scheduler?${params}` : "/admin/scheduler";
  };

  const isNonEngineSelected =
    values.type === "run_schedule" || values.type === "one_time";
  const showJobKindFilter = !isNonEngineSelected;

  const showSchedules =
    (filters.type === "run_schedule" ||
      (filters.type === "all" && page === 1)) &&
    filters.jobKind === "all";
  const showJobs = filters.type === "all" || filters.type === "engine_job";
  const showLaunches =
    (filters.type === "one_time" || (filters.type === "all" && page === 1)) &&
    filters.jobKind === "all";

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

  const handleTypeChange = (nextType: string): void => {
    if (nextType === "run_schedule" || nextType === "one_time") {
      setFilters({
        type: nextType,
        jobKind: "",
        ...(values.projectId === "__global__" ? { projectId: "" } : {}),
      });

      return;
    }

    setFilter("type", nextType);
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
              disabled={pending || projects.length === 0}
              title={
                projects.length === 0 ? t("noProjectsAvailable") : undefined
              }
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
              disabled={pending}
              type="button"
              variant="secondary"
              onClick={() => setCreatingJob(true)}
            >
              <PlusIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
              {t("newJob")}
            </Button>
          </div>
        </div>

        <FilterBar
          ariaLabel={t("unifiedTitle")}
          hasActiveFilters={hasActiveFilters}
          isPending={isFilterPending}
          onClear={clearFilters}
        >
          <SelectField
            aria-label={t("typeLabel")}
            options={[
              { value: "", label: t("filterTypeAll") },
              { value: "run_schedule", label: t("rowType.run_schedule") },
              { value: "engine_job", label: t("rowType.engine_job") },
              { value: "one_time", label: t("rowType.one_time") },
            ]}
            size="sm"
            testId="scheduler-filter-type"
            value={values.type}
            onChange={handleTypeChange}
          />
          <SelectField
            aria-label={t("projectLabel")}
            options={[
              { value: "", label: t("filterProjectAll") },
              ...(isNonEngineSelected
                ? []
                : [{ value: "__global__", label: t("filterProjectGlobal") }]),
              ...projects.map((project) => ({
                value: project.id,
                label: project.name,
              })),
            ]}
            size="sm"
            testId="scheduler-filter-project"
            value={
              isNonEngineSelected && values.projectId === "__global__"
                ? ""
                : values.projectId
            }
            onChange={(nextValue) => setFilter("projectId", nextValue)}
          />
          {showJobKindFilter ? (
            <SelectField
              aria-label={t("kindLabel")}
              options={[
                { value: "", label: t("filterKindAll") },
                ...NON_SINGLETON_SCHEDULER_JOB_KINDS.map((value) => ({
                  value,
                  label: t(`kind.${value}`),
                })),
              ]}
              size="sm"
              testId="scheduler-filter-kind"
              value={values.jobKind}
              onChange={(nextValue) => setFilter("jobKind", nextValue)}
            />
          ) : null}
          <SelectField
            aria-label={t("stateLabel")}
            options={[
              { value: "", label: t("filterStateAll") },
              { value: "active", label: t("state.active") },
              { value: "disabled", label: t("state.disabled") },
            ]}
            size="sm"
            testId="scheduler-filter-state"
            value={values.state}
            onChange={(nextValue) => setFilter("state", nextValue)}
          />
        </FilterBar>
      </div>

      <div className="overflow-x-auto">
        <table
          className={clsx(
            "w-full min-w-[1120px] border-collapse text-left transition-opacity",
            pending && "opacity-60",
          )}
        >
          <thead className="border-b border-line bg-ivory">
            <tr className="font-mono text-[10px] uppercase tracking-[0.12em] text-mute">
              <th className="px-5 py-3" scope="col">
                {t("columnItem")}
              </th>
              <th className="px-4 py-3" scope="col">
                {t("projectLabel")}
              </th>
              <th className="px-4 py-3" scope="col">
                {t("columnSchedule")}
              </th>
              <th className="px-4 py-3" scope="col">
                {t("stateLabel")}
              </th>
              <th className="px-4 py-3" scope="col">
                {t("nextRun")}
              </th>
              <th className="px-4 py-3" scope="col">
                {t("columnLastActivity")}
              </th>
              <th className="px-5 py-3 text-right" scope="col">
                {t("actions")}
              </th>
            </tr>
          </thead>
          <tbody>
            {totalVisible === 0 ? (
              <tr>
                <td
                  className="px-5 py-8 text-center font-mono text-[11.5px] text-mute"
                  colSpan={7}
                >
                  {hasActiveFilters ? t("unifiedNoResults") : t("unifiedEmpty")}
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
          key={editingSchedule.scheduleId}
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
          key={editingJob.id}
          job={editingJob}
          projects={projects}
          onClose={() => setEditingJob(null)}
          onSaved={refresh}
        />
      ) : null}
    </section>
  );
}
