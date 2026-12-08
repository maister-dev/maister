import type {
  RunScheduleFireOutcome,
  RunScheduleOverlapPolicy,
  RunStatus,
  SchedulerJobKind,
} from "@/lib/db/schema";

export type SchedulerProjectOption = {
  id: string;
  slug: string;
  name: string;
};

export type SchedulerJobRow = {
  id: string;
  projectId: string | null;
  projectName?: string | null;
  projectSlug?: string | null;
  jobKind: SchedulerJobKind;
  target: Record<string, unknown>;
  cadenceIntervalSeconds: number | null;
  cronExpr?: string | null;
  timezone?: string | null;
  nextRunAt: string;
  lastFiredAt: string | null;
  disabledAt: string | null;
  consecutiveFailures: number;
  maxFailures: number;
  lastStatus: string | null;
  lastFinishedAt: string | null;
  lastErrorCode: string | null;
};

export type SchedulerScheduledLaunchOverviewView = {
  scheduledLaunchId: string;
  projectSlug: string;
  projectName: string;
  taskKey: string;
  taskNumber: number;
  taskTitle: string;
  state: string;
  nextAttemptAt: string | null;
  attemptCount: number;
  latestOutcome: string | null;
  errorCode: string | null;
};

export type SchedulerRunScheduleOverviewShape<TDate> = {
  scheduleId: string;
  scheduleName: string;
  projectId: string;
  projectSlug: string;
  projectName: string;
  taskId: string;
  taskNumber: number;
  taskTitle: string;
  taskStatus: "Backlog" | "InFlight" | "Done" | "Abandoned";
  cronExpr: string;
  timezone: string;
  overlapPolicy: RunScheduleOverlapPolicy;
  runnerId: string | null;
  enabled: boolean;
  nextFireAt: TDate;
  queueOnePending: boolean;
  queuedFireAt: TDate | null;
  lastFiredAt: TDate | null;
  lastFireOutcome: RunScheduleFireOutcome | null;
  lastFireError: string | null;
  lastRunId: string | null;
  lastRunStatus: RunStatus | null;
};

export type SchedulerRunScheduleOverviewDataRow =
  SchedulerRunScheduleOverviewShape<Date>;

export type SchedulerRunScheduleOverviewViewRow =
  SchedulerRunScheduleOverviewShape<string>;

export type SchedulerClockDriver =
  "fallback_timer" | "external_tick" | "missing_tick";

export type SchedulerClockConfiguration = {
  cronTokenConfigured: boolean;
  driver: SchedulerClockDriver;
  fallbackTimerEnabled: boolean;
  tickIntervalSeconds: number;
  tickPath: "/api/cron/tick";
};

export type SchedulerClockTickOutcome =
  "completed" | "partial" | "failed" | "maintenance_noop";

export type SchedulerClockHealthView = {
  processId: number;
  observedAt: string;
  activeCount: number;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastDurationMs: number | null;
  lastOutcome: SchedulerClockTickOutcome | null;
  skippedOverlapTotal: number;
  skippedOverlapCurrentStreak: number;
  skippedOverlapLastStreak: number;
};

export type SchedulerClockStatus = SchedulerClockConfiguration & {
  health: SchedulerClockHealthView;
};

export type SchedulerCoreJobClockRow = {
  id: string;
  jobKind?: SchedulerJobKind;
  cadenceIntervalSeconds?: number | null;
  maxFailures?: number;
  consecutiveFailures?: number;
  // `scheduler_jobs.next_run_at` is NOT NULL, so a core row always carries one
  // — an optional type here would invite a dead "never scheduled" branch.
  nextRunAt: string;
  disabledAt: string | null;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastStatus: string | null;
  lastErrorCode: string | null;
};

export type BrainIndexJobReason =
  "model_switch" | "manual" | "event" | "chunker_upgrade";

export type BrainIndexJobStatus = "queued" | "running" | "completed" | "failed";

export type BrainIndexQueueSummary = {
  completed: number;
  failed: number;
  queued: number;
  running: number;
  total: number;
};

export type BrainIndexQueueShape<TDate> = {
  createdAt: TDate;
  id: string;
  progress: number;
  projectId: string;
  projectName: string;
  projectSlug: string;
  reason: BrainIndexJobReason;
  resumableCursor: Record<string, unknown> | null;
  sourceId: string | null;
  sourceLastError: Record<string, unknown> | null;
  sourceLastIndexedAt: TDate | null;
  sourcePath: string | null;
  status: BrainIndexJobStatus;
};

export type BrainIndexQueueDataRow = BrainIndexQueueShape<Date>;

export type BrainIndexQueueViewRow = BrainIndexQueueShape<string>;

export type BrainIndexQueueData = {
  rows: BrainIndexQueueDataRow[];
  schemaApplied: boolean;
  summary: BrainIndexQueueSummary;
};

export type BrainIndexQueueViewData = {
  rows: BrainIndexQueueViewRow[];
  schemaApplied: boolean;
  summary: BrainIndexQueueSummary;
};
