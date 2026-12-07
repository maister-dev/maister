"use client";

import type { ScheduleDTO } from "@/lib/run-schedules/queries";
import type { SchedulerProjectOption } from "@/lib/queries/scheduler";
import type { SchedulerRunScheduleOverviewViewRow } from "@/types/scheduler";
import type { ReactElement } from "react";

import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";

import {
  AutomationScheduleModal,
  type ScheduleTaskOption,
} from "@/components/schedules/automation-schedule-modal";
import { SelectField } from "@/components/ui/select-field";

export interface AdminRunScheduleModalProps {
  projects: SchedulerProjectOption[];
  initialProjectId?: string;
  editingSchedule?: SchedulerRunScheduleOverviewViewRow | null;
  onClose: () => void;
  onSaved: () => void;
}

type ProjectOptionsState = {
  projectId: string;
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
    taskTitle: row.taskTitle,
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
    createdAt: row.nextFireAt,
    updatedAt: row.nextFireAt,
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

  const [optionsState, setOptionsState] = useState<ProjectOptionsState | null>(
    null,
  );

  useEffect(() => {
    if (!selectedProjectId) return;

    let cancelled = false;

    fetch(
      `/api/admin/run-schedules/options?projectId=${encodeURIComponent(selectedProjectId)}`,
    )
      .then(async (res) => {
        if (!res.ok) {
          return {
            projectId: selectedProjectId,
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
          projectId: selectedProjectId,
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
        if (!cancelled) {
          setOptionsState({
            projectId: selectedProjectId,
            slug: "",
            tasks: [],
            runners: [],
            failed: true,
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [selectedProjectId]);

  const loadedForSelected = optionsState?.projectId === selectedProjectId;
  const loadingOptions = selectedProjectId.length > 0 && !loadedForSelected;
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

  const runners = loadedForSelected ? (optionsState?.runners ?? []) : [];
  const resolvedSlug =
    editingSchedule?.projectSlug ??
    selectedProject?.slug ??
    optionsState?.slug ??
    "";

  const headerSlot = isEdit ? (
    <div className="flex flex-col gap-1">
      <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
        {t("projectPickerLabel")}
      </span>
      <span className="rounded-lg border border-line bg-ivory px-3 py-2 text-[12.5px] font-medium text-ink">
        {editingSchedule.projectName}
      </span>
    </div>
  ) : (
    <div className="flex flex-col gap-1.5">
      {projects.length > 0 ? (
        <SelectField
          label={t("projectPickerLabel")}
          options={[
            { label: t("projectPickerPlaceholder"), value: "" },
            ...projects.map((project) => ({
              label: project.name,
              value: project.id,
            })),
          ]}
          testId="admin-schedule-project-select"
          value={selectedProjectId}
          onChange={setSelectedProjectId}
        />
      ) : (
        <div className="rounded-lg border border-line bg-ivory px-3 py-2 text-[12px] text-mute">
          {t("noProjectsAvailable")}
        </div>
      )}
      {loadingOptions ? (
        <span className="text-[11.5px] text-mute">
          {t("loadingProjectOptions")}
        </span>
      ) : null}
      {optionsFailed ? (
        <span className="text-[11.5px] text-danger" role="alert">
          {t("projectOptionsFailed")}
        </span>
      ) : null}
    </div>
  );

  return (
    <AutomationScheduleModal
      lockRecurringMode
      adminRecurringTarget={{
        projectId: selectedProjectId,
        runners,
      }}
      canLaunchRun={false}
      editingRecurring={editingDto}
      headerSlot={headerSlot}
      initialMode="recurring"
      slug={resolvedSlug}
      tasks={tasks}
      onClose={onClose}
      onSaved={onSaved}
    />
  );
}
