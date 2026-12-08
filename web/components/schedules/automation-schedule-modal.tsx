"use client";

import type { RunScheduleOverlapPolicy } from "@/lib/db/schema";
import type { ScheduleDTO } from "@/lib/run-schedules/queries";
import type {
  ScheduledLaunchDisambiguation,
  ScheduledLaunchRequest,
} from "@/lib/scheduled-launches/types";
import type { ReactElement } from "react";

import { Temporal } from "@js-temporal/polyfill";
import { ChevronDownIcon, ChevronRightIcon } from "@heroicons/react/24/outline";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { Tabs } from "@/components/navigation/tabs";
import { CronScheduleBuilder } from "@/components/schedules/cron-schedule-builder";
import {
  KNOWN_ONE_TIME_STATE_KEYS,
  KNOWN_TASK_STATUS_KEYS,
  pad2,
} from "@/components/schedules/cron-summary-text";
import {
  isOneTimeScheduleInPast,
  OneTimeScheduleFields,
} from "@/components/schedules/one-time-schedule-fields";
import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";
import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { ModalSurface } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { readApiError } from "@/lib/api-error";
import { previewCronSchedule } from "@/lib/run-schedules/cron-builder";
import { getBrowserTimezone } from "@/lib/run-schedules/timezones";
import {
  buildScheduledLaunchBody,
  buildScheduledLaunchPatchBody,
  stableDraftIdempotencyKey,
} from "@/lib/scheduled-launches/draft";
import { describeScheduledLaunchTime } from "@/lib/scheduled-launches/time";

const OVERLAP_POLICIES: RunScheduleOverlapPolicy[] = [
  "skip",
  "queue_one",
  "start_anyway",
];

const DEFAULT_RECURRING_CRON = "0 9 * * 1-5";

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

interface LaunchRunnerOption {
  id: string;
  model: string;
  enabled: boolean;
}

interface LaunchFlowOption {
  id: string;
  name?: string;
  enabled?: boolean;
}

interface LaunchOptionsPayload {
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

const KNOWN_LAUNCH_REASON_KEYS = new Set([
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

const TERMINAL_ONE_TIME_STATES = new Set(["Launched", "Cancelled", "Failed"]);

function defaultOneTimeLocalTime(timezone: string): string {
  try {
    const zdt = Temporal.Instant.fromEpochMilliseconds(Date.now())
      .toZonedDateTimeISO(timezone)
      .add({ hours: 1 });

    return `${zdt.year}-${pad2(zdt.month)}-${pad2(zdt.day)}T${pad2(zdt.hour)}:${pad2(zdt.minute)}`;
  } catch {
    return new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 16);
  }
}

function formatQuotedEtag(etag: string | undefined, revision: number): string {
  if (etag && etag.trim().length > 0) {
    const trimmed = etag.trim();

    return trimmed.startsWith('"') || trimmed.startsWith('W/"')
      ? trimmed
      : `"${trimmed}"`;
  }

  return `"${revision}"`;
}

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

export function AutomationScheduleModal({
  slug,
  tasks,
  initialMode = "recurring",
  canLaunchRun = true,
  editingRecurring = null,
  editingOneTime = null,
  lockRecurringMode = false,
  adminRecurringTarget,
  loadingTasks = false,
  loadingRunners = false,
  tasksLoadFailed = false,
  renderHeaderSlot,
  onClose,
  onSaved,
}: AutomationScheduleModalProps): ReactElement {
  const t = useTranslations("scheduleBuilder");
  const tSchedules = useTranslations("projectSchedules");
  const tApiErrors = useTranslations("apiErrors");
  const formId = useId();

  const isEditRecurring = editingRecurring !== null;
  const isEditOneTime = editingOneTime !== null;
  const isCreate = !isEditRecurring && !isEditOneTime;

  const resolvedInitialMode: AutomationScheduleMode = isEditOneTime
    ? "one_time"
    : isEditRecurring || lockRecurringMode
      ? "recurring"
      : initialMode === "one_time" && !canLaunchRun
        ? "recurring"
        : initialMode;

  const [mode, setMode] = useState<AutomationScheduleMode>(resolvedInitialMode);

  // Terminal tasks can never fire — exclude from create picker.
  const schedulableTasks = useMemo(
    () =>
      tasks.filter(
        (task) => task.status !== "Done" && task.status !== "Abandoned",
      ),
    [tasks],
  );

  const initialTimezone =
    editingRecurring?.timezone ??
    editingOneTime?.timezone ??
    getBrowserTimezone();

  // Shared task & timezone state
  const [taskId, setTaskId] = useState(
    editingRecurring?.taskId ?? editingOneTime?.taskId ?? "",
  );
  const [timezone, setTimezone] = useState(initialTimezone);

  // Recurring state
  const [name, setName] = useState(editingRecurring?.name ?? "");
  const [cronExpr, setCronExpr] = useState(
    editingRecurring?.cronExpr ?? DEFAULT_RECURRING_CRON,
  );
  const [overlapPolicy, setOverlapPolicy] = useState<RunScheduleOverlapPolicy>(
    editingRecurring?.overlapPolicy ?? "skip",
  );
  const [runnerId, setRunnerId] = useState<string | null>(
    editingRecurring?.runnerId ?? null,
  );
  const [enabled, setEnabled] = useState(editingRecurring?.enabled ?? true);
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(() =>
    isEditRecurring
      ? editingRecurring.overlapPolicy !== "skip" ||
        editingRecurring.runnerId !== null ||
        !editingRecurring.enabled
      : false,
  );

  // One-time state
  const [scheduledLocalTime, setScheduledLocalTime] = useState<string>(
    () =>
      editingOneTime?.scheduledLocalTime ??
      defaultOneTimeLocalTime(initialTimezone),
  );
  const [disambiguation, setDisambiguation] =
    useState<ScheduledLaunchDisambiguation>(
      editingOneTime?.disambiguation ?? "earlier",
    );
  const [oneTimeRevision, setOneTimeRevision] = useState<number>(
    editingOneTime?.revision ?? 1,
  );
  const [oneTimeEtag, setOneTimeEtag] = useState<string | undefined>(
    editingOneTime?.etag,
  );
  const [oneTimeLaunchRequest, setOneTimeLaunchRequest] =
    useState<ScheduledLaunchRequest>(editingOneTime?.launchRequest ?? {});
  const [oneTimeTerminal, setOneTimeTerminal] = useState(false);
  const [staleRefreshOccurred, setStaleRefreshOccurred] = useState(false);

  // Launch options state (used for runner picker in recurring mode & preflight in one-time create)
  const [launchOptionsState, setLaunchOptionsState] = useState<{
    requestKey: string;
    payload: LaunchOptionsPayload | null;
    fetchFailed: boolean;
  } | null>(null);
  const [launchOptionsRetryNonce, setLaunchOptionsRetryNonce] = useState(0);
  const launchOptionsRequestKey =
    adminRecurringTarget || !taskId || isEditOneTime
      ? null
      : `${taskId}:${launchOptionsRetryNonce}`;

  // Lifecycle state
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const idempotencyCacheRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    scheduleUiDebug("automation-modal", "open", {
      mode: resolvedInitialMode,
      isCreate,
      slug,
      entityId: editingRecurring?.id ?? editingOneTime?.id,
    });
  }, [
    editingOneTime?.id,
    editingRecurring?.id,
    isCreate,
    resolvedInitialMode,
    slug,
  ]);

  useEffect(() => {
    if (!launchOptionsRequestKey || !taskId) {
      return;
    }

    let cancelled = false;
    const controller = new AbortController();

    scheduleUiDebug("automation-modal", "launchOptionsFetch", {
      isCreate,
      slug,
      taskId,
    });

    fetch(`/api/runs/launch-options?taskId=${encodeURIComponent(taskId)}`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          return { payload: null, fetchFailed: true };
        }

        return {
          payload: (await res.json()) as LaunchOptionsPayload,
          fetchFailed: false,
        };
      })
      .then(({ payload, fetchFailed }) => {
        if (cancelled) return;
        setLaunchOptionsState({
          requestKey: launchOptionsRequestKey,
          payload,
          fetchFailed,
        });
      })
      .catch(() => {
        if (cancelled || controller.signal.aborted) return;
        setLaunchOptionsState({
          requestKey: launchOptionsRequestKey,
          payload: null,
          fetchFailed: true,
        });
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isCreate, launchOptionsRequestKey, slug, taskId]);

  const launchOptionsResolved =
    launchOptionsRequestKey !== null &&
    launchOptionsState?.requestKey === launchOptionsRequestKey;
  const loadingLaunchOptions =
    launchOptionsRequestKey !== null && !launchOptionsResolved;
  const launchOptions = launchOptionsResolved
    ? (launchOptionsState?.payload ?? null)
    : null;
  const launchOptionsFetchFailed =
    launchOptionsResolved && Boolean(launchOptionsState?.fetchFailed);
  const launchOptionsReadyForTask = launchOptionsResolved;

  const runners = useMemo(() => {
    const enabledRunners = adminRecurringTarget
      ? adminRecurringTarget.runners.map((r) => ({
          id: r.id,
          label: r.label,
        }))
      : (launchOptions?.runners ?? [])
          .filter((r) => r.enabled)
          .map((r) => ({
            id: r.id,
            label: r.model ? `${r.id} · ${r.model}` : r.id,
          }));

    if (
      runnerId !== null &&
      !enabledRunners.some((runner) => runner.id === runnerId)
    ) {
      return [{ id: runnerId, label: runnerId }, ...enabledRunners];
    }

    return enabledRunners;
  }, [adminRecurringTarget, launchOptions, runnerId]);

  const recurringPreview = useMemo(
    () =>
      mode === "recurring"
        ? previewCronSchedule(cronExpr, timezone, { count: 1 })
        : null,
    [cronExpr, mode, timezone],
  );

  const oneTimeDescription = useMemo(() => {
    if (mode !== "one_time") return null;
    if (!scheduledLocalTime || !timezone) return null;
    try {
      return describeScheduledLaunchTime({
        scheduledLocalTime,
        timezone,
        disambiguation,
      });
    } catch {
      return null;
    }
  }, [disambiguation, mode, scheduledLocalTime, timezone]);

  const isAmbiguous = oneTimeDescription?.isAmbiguous ?? false;
  const oneTimeTimeValid =
    mode !== "one_time" ||
    (oneTimeDescription !== null &&
      !isOneTimeScheduleInPast(oneTimeDescription));

  const oneTimePreflight: OneTimePreflightResult | null = useMemo(() => {
    if (
      mode !== "one_time" ||
      !isCreate ||
      !taskId ||
      !launchOptionsReadyForTask
    ) {
      return null;
    }

    return evaluateOneTimeLaunchOptions(launchOptions, {
      fetchFailed: launchOptionsFetchFailed,
    });
  }, [
    isCreate,
    launchOptions,
    launchOptionsFetchFailed,
    launchOptionsReadyForTask,
    mode,
    taskId,
  ]);

  const [cronDraftInvalid, setCronDraftInvalid] = useState(false);

  const adminProjectId = adminRecurringTarget?.projectId;
  const [prevAdminProjectId, setPrevAdminProjectId] = useState(adminProjectId);

  if (isCreate && adminProjectId !== prevAdminProjectId) {
    setPrevAdminProjectId(adminProjectId);
    if (adminProjectId !== undefined) {
      setError(null);
    }
  }

  if (
    isCreate &&
    taskId.length > 0 &&
    !schedulableTasks.some((t) => t.id === taskId)
  ) {
    setTaskId("");
  }

  const submitBlockedByValidation =
    busy ||
    oneTimeTerminal ||
    (isCreate &&
      (taskId.length === 0 ||
        (adminRecurringTarget !== undefined &&
          adminRecurringTarget.projectId.length === 0))) ||
    (mode === "recurring" &&
      (cronDraftInvalid ||
        cronExpr.trim().length === 0 ||
        (recurringPreview !== null && !recurringPreview.ok))) ||
    (mode === "one_time" &&
      (!oneTimeTimeValid ||
        (isCreate &&
          (!launchOptionsReadyForTask ||
            (oneTimePreflight !== null && !oneTimePreflight.ready)))));

  const handleModeSwitch = (nextMode: AutomationScheduleMode): void => {
    if (busy || !isCreate || lockRecurringMode) return;
    if (nextMode === "one_time" && !canLaunchRun) return;
    setError(null);
    setCronDraftInvalid(false);
    setMode(nextMode);
    scheduleUiDebug("automation-modal", "modeSwitch", {
      mode: nextMode,
      isCreate,
      slug,
      taskId,
    });
  };

  async function saveRecurring(): Promise<void> {
    if (isCreate && taskId.length === 0) {
      setError(tSchedules("modal.taskRequired"));

      return;
    }
    if (cronExpr.trim().length === 0) {
      setError(tSchedules("modal.cronRequired"));

      return;
    }

    const draft: ScheduleDraft = {
      name: name.trim(),
      cronExpr: cronExpr.trim(),
      timezone,
      overlapPolicy,
      runnerId,
      enabled,
    };

    if (isEditRecurring) {
      const patch = buildSchedulePatch(editingRecurring, draft);

      if (Object.keys(patch).length === 0) {
        onClose();

        return;
      }

      const patchUrl = adminRecurringTarget
        ? `/api/admin/run-schedules/${encodeURIComponent(editingRecurring.id)}`
        : `/api/projects/${encodeURIComponent(slug)}/schedules/${encodeURIComponent(editingRecurring.id)}`;

      await submitJson(
        patchUrl,
        "PATCH",
        patch,
        { "content-type": "application/json" },
        editingRecurring.id,
      );

      return;
    }

    const payload: Record<string, unknown> = {
      ...(adminRecurringTarget
        ? { projectId: adminRecurringTarget.projectId }
        : {}),
      taskId,
      cronExpr: draft.cronExpr,
      timezone: draft.timezone,
      overlapPolicy: draft.overlapPolicy,
      runnerId: draft.runnerId,
      enabled: draft.enabled,
      ...(draft.name.length > 0 ? { name: draft.name } : {}),
    };

    const createUrl = adminRecurringTarget
      ? "/api/admin/run-schedules"
      : `/api/projects/${encodeURIComponent(slug)}/schedules`;

    await submitJson(createUrl, "POST", payload, {
      "content-type": "application/json",
    });
  }

  async function refreshStaleOneTime(
    id: string,
  ): Promise<
    | { outcome: "refreshed" }
    | { outcome: "in_flight" }
    | { outcome: "terminal"; state: string }
    | { outcome: "failed" }
  > {
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(slug)}/scheduled-launches/${encodeURIComponent(id)}`,
      );

      if (!res.ok) return { outcome: "failed" };
      const freshEtag = res.headers.get("ETag") ?? undefined;
      const body = (await res.json()) as {
        intent?: {
          state?: string;
          revision?: number;
          scheduledLocalTime?: string;
          timezone?: string;
          disambiguation?: ScheduledLaunchDisambiguation | null;
          launchRequest?: ScheduledLaunchRequest;
        };
      };

      if (!body.intent) return { outcome: "failed" };
      setStaleRefreshOccurred(true);
      if (typeof body.intent.revision === "number") {
        setOneTimeRevision(body.intent.revision);
      }
      if (freshEtag) setOneTimeEtag(freshEtag);
      if (body.intent.scheduledLocalTime) {
        setScheduledLocalTime(body.intent.scheduledLocalTime);
      }
      if (body.intent.timezone) setTimezone(body.intent.timezone);
      setDisambiguation(body.intent.disambiguation ?? "earlier");
      if (body.intent.launchRequest) {
        setOneTimeLaunchRequest(body.intent.launchRequest);
      }
      if (
        typeof body.intent.state === "string" &&
        TERMINAL_ONE_TIME_STATES.has(body.intent.state)
      ) {
        setOneTimeTerminal(true);

        return { outcome: "terminal", state: body.intent.state };
      }
      if (body.intent.state === "Dispatching") {
        return { outcome: "in_flight" };
      }

      return { outcome: "refreshed" };
    } catch {
      return { outcome: "failed" };
    }
  }

  async function saveOneTime(): Promise<void> {
    if (isCreate && taskId.length === 0) {
      setError(tSchedules("modal.taskRequired"));

      return;
    }

    if (isEditOneTime) {
      const payload = buildScheduledLaunchPatchBody({
        scheduledLocalTime,
        timezone,
        disambiguation,
        isAmbiguous,
        ...oneTimeLaunchRequest,
      });
      const ifMatch = formatQuotedEtag(oneTimeEtag, oneTimeRevision);

      setBusy(true);
      scheduleUiDebug("automation-modal", "submitStart", {
        mode: "one_time",
        isCreate: false,
        slug,
        entityId: editingOneTime.id,
      });

      try {
        const res = await fetch(
          `/api/projects/${encodeURIComponent(slug)}/scheduled-launches/${encodeURIComponent(editingOneTime.id)}`,
          {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              "If-Match": ifMatch,
            },
            body: JSON.stringify(payload),
          },
        );

        if (res.status === 409) {
          scheduleUiDebug("automation-modal", "submitRefused", {
            mode: "one_time",
            isCreate: false,
            slug,
            entityId: editingOneTime.id,
            status: 409,
          });
          const refreshed = await refreshStaleOneTime(editingOneTime.id);

          if (refreshed.outcome === "failed") {
            setError(t("modal.staleConflictRefreshFailed"));
          } else if (refreshed.outcome === "terminal") {
            const localizedState = KNOWN_ONE_TIME_STATE_KEYS.has(
              refreshed.state,
            )
              ? t(`modal.oneTimeStates.${refreshed.state}`)
              : refreshed.state;

            setError(
              t("modal.staleConflictTerminal", { state: localizedState }),
            );
          } else if (refreshed.outcome === "in_flight") {
            setError(t("modal.staleConflictInFlight"));
          } else {
            setError(t("modal.staleConflict"));
          }

          return;
        }

        if (!res.ok) {
          scheduleUiDebug("automation-modal", "submitRefused", {
            mode: "one_time",
            isCreate: false,
            slug,
            entityId: editingOneTime.id,
            status: res.status,
          });
          setError(await readApiError(res, tApiErrors));

          return;
        }

        scheduleUiDebug("automation-modal", "submitOk", {
          mode: "one_time",
          isCreate: false,
          slug,
          entityId: editingOneTime.id,
          status: res.status,
        });
        onSaved();
        onClose();
      } catch {
        setError(tApiErrors("requestFailed"));
      } finally {
        setBusy(false);
      }

      return;
    }

    // One-time mode does not expose a runner override control; never leak a
    // runnerId selected while viewing Recurring mode.
    const payload = buildScheduledLaunchBody({
      taskId,
      scheduledLocalTime,
      timezone,
      disambiguation,
      isAmbiguous,
      flowId: launchOptions?.selectedFlowId ?? undefined,
      initialRunnerId: launchOptions?.selectedRunnerId ?? null,
    });
    const idempotencyKey = stableDraftIdempotencyKey(
      payload,
      idempotencyCacheRef.current,
    );

    await submitJson(
      `/api/projects/${encodeURIComponent(slug)}/scheduled-launches`,
      "POST",
      payload,
      {
        "content-type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
    );
  }

  async function submitJson(
    url: string,
    method: "POST" | "PATCH",
    body: Record<string, unknown>,
    headers: Record<string, string>,
    entityId?: string,
  ): Promise<void> {
    setBusy(true);
    scheduleUiDebug("automation-modal", "submitStart", {
      mode,
      isCreate,
      slug,
      taskId,
      entityId,
    });

    try {
      const res = await fetch(url, {
        method,
        headers,
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        scheduleUiDebug("automation-modal", "submitRefused", {
          mode,
          isCreate,
          slug,
          taskId,
          entityId,
          status: res.status,
        });
        setError(await readApiError(res, tApiErrors));

        return;
      }

      scheduleUiDebug("automation-modal", "submitOk", {
        mode,
        isCreate,
        slug,
        taskId,
        entityId,
        status: res.status,
      });
      onSaved();
      onClose();
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function handleSave(): Promise<void> {
    setError(null);
    if (mode === "recurring") {
      await saveRecurring();
    } else {
      await saveOneTime();
    }
  }

  async function removeRecurring(): Promise<void> {
    if (!editingRecurring) return;

    setBusy(true);
    setDeleteError(null);
    scheduleUiDebug("automation-modal", "deleteConfirm", {
      mode: "recurring",
      isCreate: false,
      slug,
      entityId: editingRecurring.id,
    });

    try {
      const deleteUrl = adminRecurringTarget
        ? `/api/admin/run-schedules/${encodeURIComponent(editingRecurring.id)}`
        : `/api/projects/${encodeURIComponent(slug)}/schedules/${encodeURIComponent(editingRecurring.id)}`;
      const res = await fetch(deleteUrl, { method: "DELETE" });

      if (!res.ok) {
        setDeleteError(await readApiError(res, tApiErrors));

        return;
      }

      onSaved();
      onClose();
    } catch {
      setDeleteError(tApiErrors("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  const title = isEditRecurring
    ? t("modal.editRecurringTitle")
    : isEditOneTime
      ? t("modal.editOneTimeTitle")
      : t("modal.createTitle");

  const subtitle = isEditRecurring
    ? editingRecurring.name
    : isEditOneTime
      ? editingOneTime.taskLabel
      : undefined;

  const submitLabel = busy
    ? t("modal.submitting")
    : !isCreate
      ? t("modal.submitSave")
      : mode === "one_time"
        ? t("modal.submitCreateOneTime")
        : t("modal.submitCreateRecurring");

  return (
    <>
      <ModalSurface
        isOpen
        busy={busy}
        closeLabel={t("modal.closeLabel")}
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {isEditRecurring ? (
                <Button
                  data-testid="automation-delete-trigger"
                  disabled={busy}
                  type="button"
                  variant="danger-soft"
                  onClick={() => {
                    setDeleteError(null);
                    setConfirmingDelete(true);
                  }}
                >
                  {t("modal.deleteAction")}
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button
                disabled={busy}
                type="button"
                onClick={() => {
                  if (staleRefreshOccurred) onSaved();
                  onClose();
                }}
              >
                {tSchedules("modal.cancel")}
              </Button>
              <Button
                data-testid="automation-submit"
                disabled={submitBlockedByValidation}
                form={formId}
                type="submit"
                variant="primary"
              >
                {submitLabel}
              </Button>
            </div>
          </div>
        }
        size="lg"
        subtitle={subtitle}
        title={title}
        onClose={() => {
          if (staleRefreshOccurred) onSaved();
          onClose();
        }}
      >
        <form
          noValidate
          className="flex flex-col gap-4"
          id={formId}
          onSubmit={(e) => {
            e.preventDefault();
            if (!submitBlockedByValidation) void handleSave();
          }}
        >
          {isCreate && !lockRecurringMode ? (
            <div className="flex flex-col gap-1.5">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
                {t("modal.modeLabel")}
              </span>
              <Tabs
                activeKey={mode}
                ariaLabel={t("modal.modeLabel")}
                disabled={busy}
                items={[
                  {
                    key: "one_time",
                    label: t("modal.modeOneTime"),
                    disabled: !canLaunchRun,
                    testId: "automation-mode-one-time",
                  },
                  {
                    key: "recurring",
                    label: t("modal.modeRecurring"),
                    testId: "automation-mode-recurring",
                  },
                ]}
                layout="fill"
                mode="radio"
                size="sm"
                tone="sans"
                onSelect={(nextKey) =>
                  handleModeSwitch(nextKey as AutomationScheduleMode)
                }
              />
              {!canLaunchRun ? (
                <p
                  className="text-[11.5px] text-mute"
                  data-testid="one-time-disabled-reason"
                >
                  {t("modal.oneTimeDisabledReason")}
                </p>
              ) : null}
            </div>
          ) : null}

          {renderHeaderSlot ? renderHeaderSlot({ busy }) : null}

          {isCreate &&
          schedulableTasks.length === 0 &&
          (loadingTasks || tasksLoadFailed) ? null : (
            <div className="flex flex-col gap-1.5">
              {isCreate ? (
                schedulableTasks.length > 0 ? (
                  <SelectField
                    disabled={busy}
                    label={t("modal.taskLabel")}
                    options={[
                      { label: t("modal.taskPlaceholder"), value: "" },
                      ...schedulableTasks.map((task) => {
                        const statusLabel = KNOWN_TASK_STATUS_KEYS.has(
                          task.status,
                        )
                          ? t(`events.taskStatuses.${task.status}`)
                          : task.status;

                        return {
                          label: `${task.title} (${statusLabel})`,
                          value: task.id,
                        };
                      }),
                    ]}
                    value={taskId}
                    onChange={(nextTaskId) => {
                      setTaskId(nextTaskId);
                      setRunnerId(null);
                      setError(null);
                    }}
                  />
                ) : (
                  <p className="rounded-lg border border-line bg-ivory px-3 py-2 text-[12px] text-mute">
                    {t("modal.noTasksAvailable")}
                  </p>
                )
              ) : (
                <SelectField
                  disabled
                  label={t("modal.taskLabel")}
                  options={[
                    {
                      label: isEditRecurring
                        ? (editingRecurring.taskTitle ??
                          editingRecurring.taskId)
                        : editingOneTime!.taskLabel,
                      value: isEditRecurring
                        ? editingRecurring.taskId
                        : (editingOneTime!.taskId ?? editingOneTime!.id),
                    },
                  ]}
                  value={
                    isEditRecurring
                      ? editingRecurring.taskId
                      : (editingOneTime!.taskId ?? editingOneTime!.id)
                  }
                />
              )}
            </div>
          )}

          {mode === "recurring" ? (
            <>
              <TextField
                description={t("modal.nameHint")}
                disabled={busy}
                label={t("modal.nameLabel")}
                maxLength={120}
                placeholder={t("modal.namePlaceholder")}
                spellCheck={false}
                testId="automation-name-input"
                value={name}
                onChange={setName}
              />

              <CronScheduleBuilder
                showTimezone
                cronExpr={cronExpr}
                disabled={busy}
                timezone={timezone}
                variant="full"
                onCronChange={setCronExpr}
                onDraftInvalidChange={setCronDraftInvalid}
                onTimezoneChange={setTimezone}
              />

              <div className="rounded-[10px] border border-line bg-ivory/60">
                <Button
                  fullWidth
                  aria-expanded={advancedOpen}
                  className="h-auto min-h-0 justify-between rounded-[10px] px-3 py-2 text-left text-[12px] font-medium text-ink-2 hover:text-ink"
                  data-testid="automation-advanced-toggle"
                  disabled={busy}
                  size="sm"
                  type="button"
                  variant="ghost"
                  onClick={() => setAdvancedOpen((open) => !open)}
                >
                  <span className="flex items-center gap-1.5">
                    {advancedOpen ? (
                      <ChevronDownIcon
                        aria-hidden="true"
                        className="h-3.5 w-3.5"
                      />
                    ) : (
                      <ChevronRightIcon
                        aria-hidden="true"
                        className="h-3.5 w-3.5"
                      />
                    )}
                    {t("modal.advancedToggle")}
                  </span>
                </Button>

                {advancedOpen ? (
                  <div className="flex flex-col gap-3 border-t border-line px-3 py-3">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="flex flex-col gap-1">
                        <SelectField
                          disabled={busy}
                          label={t("modal.overlapLabel")}
                          options={OVERLAP_POLICIES.map((policy) => ({
                            label: tSchedules(`overlap.${policy}`),
                            value: policy,
                          }))}
                          value={overlapPolicy}
                          onChange={(nextValue) =>
                            setOverlapPolicy(
                              nextValue as RunScheduleOverlapPolicy,
                            )
                          }
                        />
                        <span className="font-mono text-[10px] text-mute">
                          {tSchedules(`modal.overlapHint.${overlapPolicy}`)}
                        </span>
                      </div>

                      <div className="flex flex-col gap-1">
                        <SelectField
                          disabled={busy}
                          label={t("modal.runnerLabel")}
                          options={[
                            { label: t("modal.runnerDefault"), value: "" },
                            ...runners.map((runner) => ({
                              label: runner.label,
                              value: runner.id,
                            })),
                          ]}
                          value={runnerId ?? ""}
                          onChange={(nextValue) =>
                            setRunnerId(nextValue || null)
                          }
                        />
                        {(taskId && loadingLaunchOptions) || loadingRunners ? (
                          <span
                            className="font-mono text-[10px] text-mute"
                            role="status"
                          >
                            {t("modal.loadingRunners")}
                          </span>
                        ) : taskId && launchOptionsFetchFailed ? (
                          <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-attention">
                            <span>{t("modal.runnerOptionsLoadFailed")}</span>
                            <Button
                              size="sm"
                              type="button"
                              variant="ghost"
                              onClick={() =>
                                setLaunchOptionsRetryNonce(
                                  (current) => current + 1,
                                )
                              }
                            >
                              {t("modal.retryLaunchOptions")}
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    </div>

                    <CheckboxField
                      disabled={busy}
                      isSelected={enabled}
                      onChange={setEnabled}
                    >
                      {t("modal.enabledLabel")}
                    </CheckboxField>
                  </div>
                ) : null}
              </div>
            </>
          ) : (
            <>
              {isCreate && taskId && loadingLaunchOptions ? (
                <p className="font-mono text-[11px] text-mute" role="status">
                  {t("modal.loadingLaunchOptions")}
                </p>
              ) : null}

              {isCreate &&
              oneTimePreflight !== null &&
              !oneTimePreflight.ready ? (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger bg-danger-soft px-3 py-2 text-[12px] text-danger"
                  data-testid="one-time-launch-blocked"
                  role="alert"
                >
                  <span>
                    {oneTimePreflight.kind === "fetchFailed"
                      ? t("modal.launchOptionsFetchFailed")
                      : oneTimePreflight.kind === "flowPublicationRequired"
                        ? t("modal.flowPublicationRequired")
                        : t("modal.launchNotReady", {
                            reason: KNOWN_LAUNCH_REASON_KEYS.has(
                              oneTimePreflight.reason,
                            )
                              ? t(
                                  `modal.launchReasons.${oneTimePreflight.reason}`,
                                )
                              : t("modal.launchReasons.unknown"),
                          })}
                  </span>
                  {oneTimePreflight.kind === "fetchFailed" ? (
                    <Button
                      data-testid="one-time-launch-retry"
                      size="sm"
                      type="button"
                      variant="secondary"
                      onClick={() =>
                        setLaunchOptionsRetryNonce((current) => current + 1)
                      }
                    >
                      {t("modal.retryLaunchOptions")}
                    </Button>
                  ) : null}
                </div>
              ) : null}

              <OneTimeScheduleFields
                disabled={busy || oneTimeTerminal}
                disambiguation={disambiguation}
                scheduledLocalTime={scheduledLocalTime}
                timezone={timezone}
                onDisambiguationChange={setDisambiguation}
                onLocalTimeChange={setScheduledLocalTime}
                onTimezoneChange={setTimezone}
              />
            </>
          )}

          {error ? (
            <div
              aria-live="assertive"
              className="rounded-lg border border-danger bg-danger-soft px-3 py-2 font-mono text-[11px] font-semibold text-danger"
              role="alert"
            >
              {error}
            </div>
          ) : null}
        </form>
      </ModalSurface>

      {confirmingDelete && isEditRecurring ? (
        <ConfirmDeleteDialog
          body={tSchedules("modal.deleteConfirm")}
          busy={busy}
          cancelLabel={tSchedules("modal.deleteConfirmNo")}
          confirmLabel={tSchedules("modal.deleteConfirmYes")}
          error={deleteError}
          testId="run-schedule-delete-confirm"
          title={tSchedules("modal.delete")}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={() => void removeRecurring()}
        />
      ) : null}
    </>
  );
}
