import type { RunScheduleOverlapPolicy } from "@/lib/db/schema";
import type { ScheduleDTO } from "@/lib/run-schedules/queries";
import type {
  ScheduledLaunchDisambiguation,
  ScheduledLaunchRequest,
} from "@/lib/scheduled-launches/types";
import type { ReactElement } from "react";

import { Temporal } from "@js-temporal/polyfill";

import {
  KNOWN_ONE_TIME_STATE_KEYS,
  pad2,
} from "@/components/schedules/cron-summary-text";

export const OVERLAP_POLICIES: RunScheduleOverlapPolicy[] = [
  "skip",
  "queue_one",
  "start_anyway",
];

export const DEFAULT_RECURRING_CRON = "0 9 * * 1-5";

export const KNOWN_LAUNCH_REASON_KEYS = new Set([
  "unconfigured",
  "busy",
  "blocked",
  "crashed",
  "flagged",
  "clarification_pending",
  "queue_paused",
  "not_enabled",
  "untrusted",
  "incompatible",
  "no_revision",
  "not_installed",
  "setup_pending",
  "setup_failed",
  "unsupported_schema",
  "flow_capability_unavailable",
  "launch_task_held",
  "flow_missing",
  "runner_unresolved",
  "target_terminal",
  "unknown",
]);

export const TERMINAL_ONE_TIME_STATES = new Set([
  "Launched",
  "Cancelled",
  "Failed",
]);

export type AutomationScheduleMode = "one_time" | "recurring";

export interface ScheduleTaskOption {
  id: string;
  title: string;
  status: string;
}

export type ScheduleDraft = {
  name: string;
  cronExpr: string;
  timezone: string;
  overlapPolicy: RunScheduleOverlapPolicy;
  runnerId: string | null;
  enabled: boolean;
};

export type SchedulePatch = {
  name?: string | null;
  cronExpr?: string;
  timezone?: string;
  overlapPolicy?: RunScheduleOverlapPolicy;
  runnerId?: string | null;
  enabled?: boolean;
};

export type OneTimeLaunchEditSeed = {
  id: string;
  revision: number;
  etag?: string;
  taskId?: string | null;
  taskLabel: string;
  scheduledLocalTime: string;
  timezone: string;
  disambiguation: ScheduledLaunchDisambiguation | null;
  launchRequest: ScheduledLaunchRequest;
};

export interface LaunchRunnerOption {
  id: string;
  model: string;
  enabled: boolean;
}

export interface LaunchFlowOption {
  id: string;
  name?: string;
  enabled?: boolean;
}

export interface LaunchOptionsPayload {
  launchability?: {
    launchable: boolean;
    reason?: string;
  };
  flowPublicationRequired?: boolean;
  selectedFlowId?: string | null;
  selectedRunnerId?: string | null;
  flows?: LaunchFlowOption[];
  runners?: LaunchRunnerOption[];
}

export type OneTimePreflightResult =
  | { ready: true }
  | { ready: false; kind: "flowPublicationRequired" }
  | { ready: false; kind: "fetchFailed" }
  | { ready: false; kind: "notReady"; reason: string };

export interface AdminRecurringScheduleTarget {
  projectId: string;
  runners: Array<{ id: string; label: string }>;
}

export interface AutomationScheduleModalProps {
  slug: string;
  tasks: ScheduleTaskOption[];
  initialMode?: AutomationScheduleMode;
  canLaunchRun?: boolean;
  editingRecurring?: ScheduleDTO | null;
  editingOneTime?: OneTimeLaunchEditSeed | null;
  lockRecurringMode?: boolean;
  /** When set, recurring create/edit/delete use global-admin `/api/admin/run-schedules` endpoints (ADR-241). */
  adminRecurringTarget?: AdminRecurringScheduleTarget;
  /** Suppress empty-task notice while parent is fetching tasks or showing an error alert. */
  loadingTasks?: boolean;
  /** Show loading indicator under the runner select while parent is fetching runners. */
  loadingRunners?: boolean;
  tasksLoadFailed?: boolean;
  /** Optional slot rendered above the Task selector (e.g. Project picker in Admin Scheduler). */
  renderHeaderSlot?: (ctx: { busy: boolean }) => ReactElement | null;
  onClose: () => void;
  onSaved: () => void;
}

export type StaleRefreshOutcome =
  | { outcome: "refreshed" }
  | { outcome: "in_flight" }
  | { outcome: "terminal"; state: string }
  | { outcome: "failed" };

export type StaleConflictFeedback =
  | { key: "modal.staleConflictRefreshFailed" }
  | { key: "modal.staleConflictInFlight" }
  | { key: "modal.staleConflict" }
  | {
      key: "modal.staleConflictTerminal";
      state: string;
      knownStateKey: boolean;
    };

export function resolveStaleConflictFeedback(
  refreshed: StaleRefreshOutcome,
): StaleConflictFeedback {
  if (refreshed.outcome === "failed") {
    return { key: "modal.staleConflictRefreshFailed" };
  }
  if (refreshed.outcome === "in_flight") {
    return { key: "modal.staleConflictInFlight" };
  }
  if (refreshed.outcome === "terminal") {
    return {
      key: "modal.staleConflictTerminal",
      state: refreshed.state,
      knownStateKey: KNOWN_ONE_TIME_STATE_KEYS.has(refreshed.state),
    };
  }

  return { key: "modal.staleConflict" };
}

export function evaluateOneTimeLaunchOptions(
  payload: LaunchOptionsPayload | null,
  options?: { fetchFailed?: boolean },
): OneTimePreflightResult {
  if (options?.fetchFailed) {
    return { ready: false, kind: "fetchFailed" };
  }
  if (!payload) {
    return { ready: false, kind: "notReady", reason: "unconfigured" };
  }
  if (payload.flowPublicationRequired === true) {
    return { ready: false, kind: "flowPublicationRequired" };
  }
  if (payload.launchability && !payload.launchability.launchable) {
    return {
      ready: false,
      kind: "notReady",
      reason: payload.launchability.reason || "unconfigured",
    };
  }
  if (
    !payload.selectedFlowId &&
    (!payload.flows || payload.flows.length === 0)
  ) {
    return { ready: false, kind: "notReady", reason: "unconfigured" };
  }

  return { ready: true };
}

export function buildSchedulePatch(
  original: Pick<
    ScheduleDTO,
    "name" | "cronExpr" | "timezone" | "overlapPolicy" | "runnerId" | "enabled"
  >,
  draft: ScheduleDraft,
): SchedulePatch {
  const patch: SchedulePatch = {};
  const trimmedName = draft.name.trim();

  if (trimmedName.length === 0 && original.name.trim().length > 0) {
    patch.name = null;
  } else if (trimmedName !== original.name) {
    patch.name = trimmedName;
  }

  if (draft.cronExpr !== original.cronExpr) patch.cronExpr = draft.cronExpr;
  if (draft.timezone !== original.timezone) patch.timezone = draft.timezone;
  if (draft.overlapPolicy !== original.overlapPolicy) {
    patch.overlapPolicy = draft.overlapPolicy;
  }
  if (draft.runnerId !== original.runnerId) patch.runnerId = draft.runnerId;
  if (draft.enabled !== original.enabled) patch.enabled = draft.enabled;

  return patch;
}

export function defaultOneTimeLocalTime(timezone: string): string {
  try {
    const zdt = Temporal.Instant.fromEpochMilliseconds(Date.now())
      .toZonedDateTimeISO(timezone)
      .add({ hours: 1 });

    return `${zdt.year}-${pad2(zdt.month)}-${pad2(zdt.day)}T${pad2(zdt.hour)}:${pad2(zdt.minute)}`;
  } catch {
    return new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 16);
  }
}

export function formatQuotedEtag(
  etag: string | undefined,
  revision: number,
): string {
  if (etag && etag.trim().length > 0) {
    const trimmed = etag.trim();

    return trimmed.startsWith('"') || trimmed.startsWith('W/"')
      ? trimmed
      : `"${trimmed}"`;
  }

  return `"${revision}"`;
}
