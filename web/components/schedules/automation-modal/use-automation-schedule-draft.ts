"use client";

import type {
  AdminRecurringScheduleTarget,
  AutomationScheduleMode,
  OneTimeLaunchEditSeed,
  ScheduleTaskOption,
} from "@/components/schedules/automation-modal/automation-schedule-pure";
import type { RunScheduleOverlapPolicy } from "@/lib/db/schema";
import type { ScheduleDTO } from "@/lib/run-schedules/queries";
import type {
  ScheduledLaunchDisambiguation,
  ScheduledLaunchRequest,
} from "@/lib/scheduled-launches/types";

import { useMemo, useState } from "react";

import {
  DEFAULT_RECURRING_CRON,
  defaultOneTimeLocalTime,
} from "@/components/schedules/automation-modal/automation-schedule-pure";
import { isOneTimeScheduleInPast } from "@/components/schedules/one-time-schedule-fields";
import { previewCronSchedule } from "@/lib/run-schedules/cron-builder";
import { getBrowserTimezone } from "@/lib/run-schedules/timezones";
import { describeScheduledLaunchTime } from "@/lib/scheduled-launches/time";

export function useAutomationScheduleDraft({
  tasks,
  initialMode,
  canLaunchRun,
  editingRecurring,
  editingOneTime,
  lockRecurringMode,
  adminRecurringTarget,
}: {
  tasks: ScheduleTaskOption[];
  initialMode: AutomationScheduleMode;
  canLaunchRun: boolean;
  editingRecurring: ScheduleDTO | null;
  editingOneTime: OneTimeLaunchEditSeed | null;
  lockRecurringMode: boolean;
  adminRecurringTarget?: AdminRecurringScheduleTarget;
}) {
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

  const [taskId, setTaskId] = useState(
    editingRecurring?.taskId ?? editingOneTime?.taskId ?? "",
  );
  const [timezone, setTimezone] = useState(initialTimezone);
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
    editingRecurring !== null
      ? editingRecurring.overlapPolicy !== "skip" ||
        editingRecurring.runnerId !== null ||
        !editingRecurring.enabled
      : false,
  );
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
  const [cronDraftInvalid, setCronDraftInvalid] = useState(false);

  const recurringPreview = useMemo(
    () =>
      mode === "recurring"
        ? previewCronSchedule(cronExpr, timezone, { count: 1 })
        : null,
    [cronExpr, mode, timezone],
  );
  const oneTimeDescription = useMemo(() => {
    if (mode !== "one_time" || !scheduledLocalTime || !timezone) return null;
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
  const oneTimeTimeValid =
    mode !== "one_time" ||
    (oneTimeDescription !== null &&
      !isOneTimeScheduleInPast(oneTimeDescription));

  if (
    isCreate &&
    taskId.length > 0 &&
    !schedulableTasks.some((task) => task.id === taskId)
  ) {
    setTaskId("");
  }

  const applyStaleRefreshState = (patch: {
    revision?: number;
    etag?: string;
    scheduledLocalTime?: string;
    timezone?: string;
    disambiguation: ScheduledLaunchDisambiguation;
    launchRequest?: ScheduledLaunchRequest;
    terminal?: boolean;
  }): void => {
    setStaleRefreshOccurred(true);
    if (patch.revision !== undefined) setOneTimeRevision(patch.revision);
    if (patch.etag) setOneTimeEtag(patch.etag);
    if (patch.scheduledLocalTime)
      setScheduledLocalTime(patch.scheduledLocalTime);
    if (patch.timezone) setTimezone(patch.timezone);
    setDisambiguation(patch.disambiguation);
    if (patch.launchRequest) setOneTimeLaunchRequest(patch.launchRequest);
    if (patch.terminal) setOneTimeTerminal(true);
  };

  const lockedTaskOption = editingRecurring
    ? {
        label: editingRecurring.taskTitle ?? editingRecurring.taskId,
        value: editingRecurring.taskId,
      }
    : editingOneTime
      ? {
          label: editingOneTime.taskLabel,
          value: editingOneTime.taskId ?? editingOneTime.id,
        }
      : null;

  const isSubmitBlocked = (
    busy: boolean,
    launchOptionsReadyForTask: boolean,
    oneTimePreflightReady: boolean,
  ): boolean =>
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
        (isCreate && (!launchOptionsReadyForTask || !oneTimePreflightReady))));

  return {
    isEditRecurring,
    isEditOneTime,
    isCreate,
    resolvedInitialMode,
    mode,
    setMode,
    schedulableTasks,
    taskId,
    setTaskId,
    timezone,
    setTimezone,
    name,
    setName,
    cronExpr,
    setCronExpr,
    overlapPolicy,
    setOverlapPolicy,
    runnerId,
    setRunnerId,
    enabled,
    setEnabled,
    advancedOpen,
    setAdvancedOpen,
    scheduledLocalTime,
    setScheduledLocalTime,
    disambiguation,
    setDisambiguation,
    isAmbiguous: oneTimeDescription?.isAmbiguous ?? false,
    oneTimeRevision,
    oneTimeEtag,
    oneTimeLaunchRequest,
    oneTimeTerminal,
    staleRefreshOccurred,
    setCronDraftInvalid,
    applyStaleRefreshState,
    lockedTaskOption,
    isSubmitBlocked,
  };
}
