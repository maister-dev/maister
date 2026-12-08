import type { Metadata } from "next";
import type { ReactElement } from "react";
import type {
  BrainIndexQueueViewData,
  SchedulerCoreJobClockRow,
  SchedulerJobRow,
  SchedulerRunScheduleOverviewViewRow,
  SchedulerScheduledLaunchOverviewView,
} from "@/types/scheduler";

import { getTranslations } from "next-intl/server";

import { SchedulerBrainIndexQueue } from "@/components/admin/scheduler-brain-index-queue";
import { SchedulerClockCard } from "@/components/admin/scheduler-clock-card";
import {
  SchedulerUnifiedTable,
  type SchedulerUnifiedRowType,
} from "@/components/admin/scheduler-unified-table";
import { WorkspaceReconciliationFindings } from "@/components/admin/workspace-reconciliation-findings";
import { PageHeader } from "@/components/ui/page-header";
import { requireGlobalRole } from "@/lib/authz";
import { parsePageParam } from "@/lib/numbered-page";
import {
  getSchedulerClockStatus,
  listActiveSchedulerProjects,
  listBrainIndexQueueRows,
  listSchedulerRunScheduleOverviewRows,
  listSchedulerScheduledLaunchOverviewRows,
  listSchedulerStatusPage,
  listSystemSingletonSchedulerStatusRows,
} from "@/lib/queries/scheduler";
import { listWorkspaceReconciliationFindings } from "@/lib/queries/workspace-reconciliation-findings";
import {
  NON_SINGLETON_SCHEDULER_JOB_KINDS,
  SEEDED_SINGLETON_JOB_IDS,
} from "@/lib/scheduler/job-catalog";

const STATES = ["active", "disabled"] as const;
const ROW_TYPES = ["run_schedule", "engine_job", "one_time"] as const;

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("adminScheduler");

  return { title: t("title") };
}

export default async function AdminSchedulerPage({
  searchParams,
}: {
  searchParams: SearchParams;
}): Promise<ReactElement> {
  await requireGlobalRole("admin");

  const t = await getTranslations("adminScheduler");
  const sp = await searchParams;

  const state = STATES.find((value) => value === sp.state);
  const rowType: SchedulerUnifiedRowType =
    ROW_TYPES.find((value) => value === sp.type) ?? "all";
  const isNonEngineType = rowType === "run_schedule" || rowType === "one_time";
  const jobKind = isNonEngineType
    ? undefined
    : NON_SINGLETON_SCHEDULER_JOB_KINDS.find((kind) => kind === sp.jobKind);
  const rawProjectId =
    typeof sp.projectId === "string" && sp.projectId.trim().length > 0
      ? sp.projectId.trim()
      : "";

  const projects = await listActiveSchedulerProjects();
  const projectId =
    (!isNonEngineType && rawProjectId === "__global__") ||
    projects.some((project) => project.id === rawProjectId)
      ? rawProjectId
      : "";

  const page = isNonEngineType ? 1 : parsePageParam(sp.page);
  const fetchSchedules =
    (rowType === "run_schedule" || (rowType === "all" && page === 1)) &&
    jobKind === undefined;
  const fetchLaunches =
    (rowType === "one_time" || (rowType === "all" && page === 1)) &&
    jobKind === undefined;

  const clock = getSchedulerClockStatus();
  const [
    jobs,
    singletonJobs,
    schedules,
    scheduledLaunches,
    brainQueue,
    reconciliation,
  ] = await Promise.all([
    isNonEngineType
      ? Promise.resolve({ rows: [], page: 1, pageCount: 1, total: 0 })
      : listSchedulerStatusPage({
          jobKind,
          state,
          projectId: projectId || undefined,
          excludeSeededSingletons: true,
          page,
        }),
    listSystemSingletonSchedulerStatusRows(),
    fetchSchedules
      ? listSchedulerRunScheduleOverviewRows({
          limit: 200,
          projectId: projectId || undefined,
          state,
        })
      : Promise.resolve([]),
    fetchLaunches
      ? listSchedulerScheduledLaunchOverviewRows({
          limit: 200,
          projectId: projectId || undefined,
          state,
        })
      : Promise.resolve([]),
    listBrainIndexQueueRows({ limit: 50 }),
    listWorkspaceReconciliationFindings({ limit: 50 }),
  ]);

  const singletonClockRows: SchedulerCoreJobClockRow[] = singletonJobs.map(
    (job) => ({
      id: job.id,
      jobKind: job.jobKind,
      cadenceIntervalSeconds: job.cadenceIntervalSeconds,
      maxFailures: job.maxFailures,
      consecutiveFailures: job.consecutiveFailures,
      nextRunAt: job.nextRunAt.toISOString(),
      disabledAt: job.disabledAt?.toISOString() ?? null,
      lastStartedAt: job.lastStartedAt?.toISOString() ?? null,
      lastFinishedAt: job.lastFinishedAt?.toISOString() ?? null,
      lastStatus: job.lastStatus,
      lastErrorCode: job.lastErrorCode,
    }),
  );

  const rows: SchedulerJobRow[] = jobs.rows.map((job) => ({
    id: job.id,
    projectId: job.projectId,
    projectName: job.projectName,
    projectSlug: job.projectSlug,
    jobKind: job.jobKind,
    target: job.target,
    cadenceIntervalSeconds: job.cadenceIntervalSeconds,
    cronExpr: job.cronExpr,
    timezone: job.timezone,
    nextRunAt: job.nextRunAt.toISOString(),
    lastFiredAt: job.lastFiredAt?.toISOString() ?? null,
    disabledAt: job.disabledAt?.toISOString() ?? null,
    consecutiveFailures: job.consecutiveFailures,
    maxFailures: job.maxFailures,
    lastStatus: job.lastStatus,
    lastFinishedAt: job.lastFinishedAt?.toISOString() ?? null,
    lastErrorCode: job.lastErrorCode,
  }));

  const scheduleRows: SchedulerRunScheduleOverviewViewRow[] = schedules.map(
    (schedule) => ({
      scheduleId: schedule.scheduleId,
      scheduleName: schedule.scheduleName,
      projectId: schedule.projectId,
      projectSlug: schedule.projectSlug,
      projectName: schedule.projectName,
      taskId: schedule.taskId,
      taskNumber: schedule.taskNumber,
      taskTitle: schedule.taskTitle,
      taskStatus: schedule.taskStatus,
      cronExpr: schedule.cronExpr,
      timezone: schedule.timezone,
      overlapPolicy: schedule.overlapPolicy,
      runnerId: schedule.runnerId,
      enabled: schedule.enabled,
      nextFireAt: schedule.nextFireAt.toISOString(),
      queueOnePending: schedule.queueOnePending,
      queuedFireAt: schedule.queuedFireAt?.toISOString() ?? null,
      lastFiredAt: schedule.lastFiredAt?.toISOString() ?? null,
      lastFireOutcome: schedule.lastFireOutcome,
      lastFireError: schedule.lastFireError,
      lastRunId: schedule.lastRunId,
      lastRunStatus: schedule.lastRunStatus,
    }),
  );

  const scheduledLaunchRows: SchedulerScheduledLaunchOverviewView[] =
    scheduledLaunches.map((launch) => ({
      scheduledLaunchId: launch.scheduledLaunchId,
      projectSlug: launch.projectSlug,
      projectName: launch.projectName,
      taskKey: launch.taskKey,
      taskNumber: launch.taskNumber,
      taskTitle: launch.taskTitle,
      state: launch.state,
      nextAttemptAt: launch.nextAttemptAt?.toISOString() ?? null,
      attemptCount: launch.attemptCount,
      latestOutcome: launch.latestOutcome,
      errorCode: launch.errorCode,
    }));

  const brainQueueRows: BrainIndexQueueViewData = {
    rows: brainQueue.rows.map((row) => ({
      createdAt: row.createdAt.toISOString(),
      id: row.id,
      progress: row.progress,
      projectId: row.projectId,
      projectName: row.projectName,
      projectSlug: row.projectSlug,
      reason: row.reason,
      resumableCursor: row.resumableCursor,
      sourceId: row.sourceId,
      sourceLastError: row.sourceLastError,
      sourceLastIndexedAt: row.sourceLastIndexedAt?.toISOString() ?? null,
      sourcePath: row.sourcePath,
      status: row.status,
    })),
    schemaApplied: brainQueue.schemaApplied,
    summary: brainQueue.summary,
  };

  return (
    <div className="flex w-full flex-col gap-6">
      <PageHeader
        eyebrow={t("eyebrow")}
        subtitle={t("sub")}
        title={t("title")}
      />

      {/* Layer 1: Clock telemetry + all 9 editable global system singletons */}
      <SchedulerClockCard
        clock={clock}
        coreJobIds={SEEDED_SINGLETON_JOB_IDS}
        coreJobs={singletonClockRows}
      />

      {/* Layer 2: Unified Schedules & Engine Jobs table */}
      <SchedulerUnifiedTable
        filters={{
          type: rowType,
          projectId,
          jobKind: jobKind ?? "all",
          state: state ?? "all",
        }}
        jobs={rows}
        launches={scheduledLaunchRows}
        page={jobs.page}
        pageCount={jobs.pageCount}
        projects={projects}
        schedules={scheduleRows}
      />

      {/* Layer 3: Diagnostic queues */}
      <SchedulerBrainIndexQueue queue={brainQueueRows} />
      <WorkspaceReconciliationFindings
        findings={reconciliation.findings}
        labels={{
          title: t("reconciliation.title"),
          subtitle: t("reconciliation.subtitle"),
          empty: t("reconciliation.empty"),
          path: t("reconciliation.path"),
          state: t("reconciliation.state"),
          attempts: t("reconciliation.attempts"),
          error: t("reconciliation.error"),
          rescueRef: t("reconciliation.rescueRef"),
        }}
      />
    </div>
  );
}
