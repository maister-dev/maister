"use client";

import type { ScheduleDTO } from "@/lib/run-schedules/queries";
import type {
  SchedulerProjectOption,
  SchedulerRunScheduleOverviewViewRow,
} from "@/types/scheduler";
import type { ReactElement } from "react";

import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";

import {
  AutomationScheduleModal,
  type ScheduleTaskOption,
} from "@/components/schedules/automation-schedule-modal";
import { Button } from "@/components/ui/button";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import { SelectField } from "@/components/ui/select-field";

export interface AdminRunScheduleModalProps {
  projects: SchedulerProjectOption[];
  initialProjectId?: string;
  editingSchedule?: SchedulerRunScheduleOverviewViewRow | null;
  onClose: () => void;
  onSaved: () => void;
}

type ProjectOptionsState = {
  requestKey: string;
  slug: string;
  tasks: ScheduleTaskOption[];
  runners: Array<{ id: string; label: string }>;
  failed: boolean;
};

function toScheduleDTO(row: SchedulerRunScheduleOverviewViewRow): ScheduleDTO {
  return {
    id: row.scheduleId,
    name: row.scheduleName,
    taskId: row.taskId,
    taskTitle: `#${row.taskNumber} ${row.taskTitle}`,
    cronExpr: row.cronExpr,
    timezone: row.timezone,
    overlapPolicy: row.overlapPolicy,
    runnerId: row.runnerId,
    enabled: row.enabled,
    nextFireAt: row.nextFireAt,
    queueOnePending: row.queueOnePending,
    queuedFireAt: row.queuedFireAt,
    lastFiredAt: row.lastFiredAt,
    lastFireOutcome: row.lastFireOutcome,
    lastFireError: row.lastFireError,
    lastRunId: row.lastRunId,
    lastRunStatus: row.lastRunStatus,
    createdAt: "",
    updatedAt: "",
  };
}

export function AdminRunScheduleModal({
  projects,
  initialProjectId = "",
  editingSchedule = null,
  onClose,
  onSaved,
}: AdminRunScheduleModalProps): ReactElement {
  const t = useTranslations("adminScheduler");
  const isEdit = editingSchedule !== null;

  const [selectedProjectId, setSelectedProjectId] = useState<string>(() => {
    if (editingSchedule) return editingSchedule.projectId;
    if (
      initialProjectId &&
      projects.some((project) => project.id === initialProjectId)
    ) {
      return initialProjectId;
    }

    return projects[0]?.id ?? "";
  });

  const [retryNonce, setRetryNonce] = useState(0);
  const [optionsState, setOptionsState] = useState<ProjectOptionsState | null>(
    null,
  );
  const requestKey = selectedProjectId
    ? `${selectedProjectId}:${retryNonce}`
    : "";

  useEffect(() => {
    if (!selectedProjectId || !requestKey) return;

    let cancelled = false;
    const controller = new AbortController();

    fetch(
      `/api/admin/run-schedules/options?projectId=${encodeURIComponent(selectedProjectId)}`,
      { signal: controller.signal },
    )
      .then(async (res) => {
        if (!res.ok) {
          return {
            requestKey,
            slug: "",
            tasks: [] as ScheduleTaskOption[],
            runners: [] as Array<{ id: string; label: string }>,
            failed: true,
          };
        }
        const data = (await res.json()) as {
          project?: { slug?: string };
          tasks?: Array<{
            id: string;
            number?: number;
            title: string;
            status: string;
          }>;
          runners?: Array<{ id: string; label: string }>;
        };

        return {
          requestKey,
          slug: data.project?.slug ?? "",
          tasks: (data.tasks ?? []).map((task) => ({
            id: task.id,
            title:
              typeof task.number === "number"
                ? `#${task.number} ${task.title}`
                : task.title,
            status: task.status,
          })),
          runners: data.runners ?? [],
          failed: false,
        };
      })
      .then((next) => {
        if (!cancelled) setOptionsState(next);
      })
      .catch(() => {
        if (!cancelled && !controller.signal.aborted) {
          setOptionsState({
            requestKey,
            slug: "",
            tasks: [],
            runners: [],
            failed: true,
          });
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [requestKey, selectedProjectId]);

  const loadedForSelected =
    requestKey.length > 0 && optionsState?.requestKey === requestKey;
  const loadingOptions = requestKey.length > 0 && !loadedForSelected;
  const optionsFailed = loadedForSelected && Boolean(optionsState?.failed);

  const selectedProject = useMemo(
    () => projects.find((project) => project.id === selectedProjectId) ?? null,
    [projects, selectedProjectId],
  );

  const editingDto = useMemo(
    () => (editingSchedule ? toScheduleDTO(editingSchedule) : null),
    [editingSchedule],
  );

  const tasks: ScheduleTaskOption[] = isEdit
    ? [
        {
          id: editingSchedule.taskId,
          title: `#${editingSchedule.taskNumber} ${editingSchedule.taskTitle}`,
          status: editingSchedule.taskStatus,
        },
      ]
    : loadedForSelected
      ? (optionsState?.tasks ?? [])
      : [];

  const runners = useMemo(
    () => (loadedForSelected ? (optionsState?.runners ?? []) : []),
    [loadedForSelected, optionsState?.runners],
  );
  const adminRecurringTarget = useMemo(
    () => ({
      projectId: selectedProjectId,
      runners,
    }),
    [selectedProjectId, runners],
  );
  const resolvedSlug =
    editingSchedule?.projectSlug ??
    selectedProject?.slug ??
    optionsState?.slug ??
    "";
  const editingTerminalTask =
    editingSchedule !== null &&
    (editingSchedule.taskStatus === "Done" ||
      editingSchedule.taskStatus === "Abandoned");

  const renderOptionsStatus = (busy: boolean): ReactElement => (
    <>
      {loadingOptions ? (
        <span className="text-[11.5px] text-mute" role="status">
          {isEdit ? t("loadingRunners") : t("loadingProjectOptions")}
        </span>
      ) : null}
      {optionsFailed ? (
        <div
          className="flex items-center justify-between gap-2 rounded-lg border border-danger bg-danger-soft px-3 py-2 text-[11.5px] text-danger"
          role="alert"
        >
          <span>
            {isEdit ? t("runnerOptionsFailed") : t("projectOptionsFailed")}
          </span>
          <Button
            data-testid="admin-schedule-options-retry"
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => setRetryNonce((current) => current + 1)}
          >
            {t("retry")}
          </Button>
        </div>
      ) : null}
    </>
  );

  return (
    <AutomationScheduleModal
      lockRecurringMode
      adminRecurringTarget={adminRecurringTarget}
      canLaunchRun={false}
      editingRecurring={editingDto}
      initialMode="recurring"
      loadingRunners={false}
      loadingTasks={loadingOptions}
      renderHeaderSlot={({ busy }) =>
        isEdit ? (
          <div className="flex flex-col gap-1.5">
            <span className={FIELD_LABEL_CLASS}>{t("projectPickerLabel")}</span>
            <span className="rounded-lg border border-line bg-ivory px-3 py-2 text-[12.5px] font-medium text-ink">
              {editingSchedule.projectName}
            </span>
            {editingTerminalTask ? (
              <span
                className="rounded-lg border border-attention bg-attention-soft px-3 py-2 text-[11.5px] text-attention"
                role="status"
              >
                {t("terminalTaskWarning")}
              </span>
            ) : null}
            {renderOptionsStatus(busy)}
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            {projects.length > 0 ? (
              <SelectField
                disabled={busy}
                label={t("projectPickerLabel")}
                options={projects.map((project) => ({
                  label: project.name,
                  value: project.id,
                }))}
                testId="admin-schedule-project-select"
                value={selectedProjectId}
                onChange={setSelectedProjectId}
              />
            ) : (
              <div className="rounded-lg border border-line bg-ivory px-3 py-2 text-[12px] text-mute">
                {t("noProjectsAvailable")}
              </div>
            )}
            {renderOptionsStatus(busy)}
          </div>
        )
      }
      slug={resolvedSlug}
      tasks={tasks}
      tasksLoadFailed={
        optionsFailed || (!isEdit && selectedProjectId.length === 0)
      }
      onClose={onClose}
      onSaved={onSaved}
    />
  );
}
