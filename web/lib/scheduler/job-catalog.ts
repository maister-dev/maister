import type { SchedulerJobKind } from "@/lib/db/schema";

export const ALL_SCHEDULER_JOB_KINDS = [
  "system_sweep",
  "command",
  "agent_tick",
  "flow_run",
  "run_schedule",
  "webhook_delivery",
  "domain_event_dispatch",
  "auto_launch_triaged",
  "auto_promote",
  "repo_delivery_scan",
  "pr_state_scan",
  "evaluation_dispatch",
  "evaluation_suite_scan",
] as const satisfies readonly SchedulerJobKind[];

export const CREATABLE_SCHEDULER_JOB_KINDS = [
  "system_sweep",
  "command",
  "flow_run",
  "webhook_delivery",
] as const satisfies readonly SchedulerJobKind[];

export const FILTERABLE_SCHEDULER_JOB_KINDS = ALL_SCHEDULER_JOB_KINDS;

/**
 * Job kinds that can appear in the Layer 2 Unified Schedules & Jobs table
 * (`excludeSeededSingletons: true`). Excludes the 7 singleton-only system
 * dispatcher kinds that live exclusively in `SchedulerClockCard` (ADR-241).
 */
export const NON_SINGLETON_SCHEDULER_JOB_KINDS = [
  "command",
  "flow_run",
  "system_sweep",
  "webhook_delivery",
  "repo_delivery_scan",
  "pr_state_scan",
] as const satisfies readonly SchedulerJobKind[];

export type SchedulerJobKindCatalogEntry = {
  creatable: boolean;
  filterable: boolean;
  systemManaged: boolean;
};

export const SCHEDULER_JOB_KIND_CATALOG: Record<
  SchedulerJobKind,
  SchedulerJobKindCatalogEntry
> = {
  system_sweep: {
    creatable: true,
    filterable: true,
    systemManaged: false,
  },
  command: {
    creatable: true,
    filterable: true,
    systemManaged: false,
  },
  agent_tick: {
    creatable: false,
    filterable: true,
    systemManaged: true,
  },
  flow_run: {
    creatable: true,
    filterable: true,
    systemManaged: false,
  },
  run_schedule: {
    creatable: false,
    filterable: true,
    systemManaged: true,
  },
  webhook_delivery: {
    creatable: true,
    filterable: true,
    systemManaged: false,
  },
  domain_event_dispatch: {
    creatable: false,
    filterable: true,
    systemManaged: true,
  },
  auto_launch_triaged: {
    creatable: false,
    filterable: true,
    systemManaged: true,
  },
  auto_promote: {
    creatable: false,
    filterable: true,
    systemManaged: true,
  },
  repo_delivery_scan: {
    creatable: false,
    filterable: true,
    systemManaged: true,
  },
  // ADR-140: per-project PR-state poll. Not creatable, system-managed, and NOT
  // a seeded singleton (one job per project, seeded by ensurePrStateScanJobs).
  pr_state_scan: {
    creatable: false,
    filterable: true,
    systemManaged: true,
  },
  evaluation_dispatch: {
    creatable: false,
    filterable: true,
    systemManaged: true,
  },
  evaluation_suite_scan: {
    creatable: false,
    filterable: true,
    systemManaged: true,
  },
};

const SEEDED_SINGLETON_IDS: Partial<Record<SchedulerJobKind, string>> = {
  agent_tick: "agent_tick.dispatcher",
  auto_launch_triaged: "auto_launch_triaged.default",
  auto_promote: "auto_promote.default",
  domain_event_dispatch: "domain_event_dispatch.default",
  evaluation_dispatch: "evaluation_dispatch.dispatcher",
  evaluation_suite_scan: "evaluation_suite_scan.dispatcher",
  run_schedule: "run_schedule.dispatcher",
  system_sweep: "system_sweep.default",
  webhook_delivery: "webhook_delivery.default",
};

/**
 * Ordered list of all 9 global seeded singleton system dispatchers (ADR-241).
 * Displayed and configured exclusively in `SchedulerClockCard` (interval-only)
 * and excluded from the unified non-singleton Schedules & Jobs table.
 */
export const SEEDED_SINGLETON_JOB_IDS = [
  "system_sweep.default",
  "domain_event_dispatch.default",
  "run_schedule.dispatcher",
  "agent_tick.dispatcher",
  "webhook_delivery.default",
  "auto_launch_triaged.default",
  "auto_promote.default",
  "evaluation_dispatch.dispatcher",
  "evaluation_suite_scan.dispatcher",
] as const;

export const SEEDED_SINGLETON_JOB_ID_SET: ReadonlySet<string> = new Set(
  SEEDED_SINGLETON_JOB_IDS,
);

export function isCreatableSchedulerJobKind(
  jobKind: SchedulerJobKind,
): boolean {
  return SCHEDULER_JOB_KIND_CATALOG[jobKind].creatable;
}

export function isSystemManagedSchedulerJobKind(
  jobKind: SchedulerJobKind,
): boolean {
  return SCHEDULER_JOB_KIND_CATALOG[jobKind].systemManaged;
}

export function isSeededSingletonSchedulerJob(job: {
  id: string;
  jobKind: SchedulerJobKind;
}): boolean {
  return (
    SEEDED_SINGLETON_IDS[job.jobKind] === job.id ||
    SEEDED_SINGLETON_JOB_ID_SET.has(job.id)
  );
}

/**
 * True when `job.id` is one of the 9 reserved seeded-singleton IDs, but
 * `job.jobKind` does not match the kind that owns that singleton ID.
 */
export function isReservedSingletonIdMismatch(job: {
  id: string;
  jobKind: SchedulerJobKind;
}): boolean {
  return (
    SEEDED_SINGLETON_JOB_ID_SET.has(job.id) &&
    SEEDED_SINGLETON_IDS[job.jobKind] !== job.id
  );
}
