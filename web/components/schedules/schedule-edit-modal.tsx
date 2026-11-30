"use client";

import type { RunScheduleOverlapPolicy } from "@/lib/db/schema";
import type { ScheduleDTO } from "@/lib/run-schedules/queries";
import type { ReactElement } from "react";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import { readApiError } from "@/lib/api-error";
import {
  presetForCronExpr,
  RUN_SCHEDULE_PRESETS,
  type RunSchedulePresetId,
} from "@/lib/run-schedules/presets";
import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { ModalSurface } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";

const OVERLAP_POLICIES: RunScheduleOverlapPolicy[] = [
  "skip",
  "queue_one",
  "start_anyway",
];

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
  name?: string;
  cronExpr?: string;
  timezone?: string;
  overlapPolicy?: RunScheduleOverlapPolicy;
  runnerId?: string | null;
  enabled?: boolean;
};

export function buildSchedulePatch(
  original: Pick<
    ScheduleDTO,
    "name" | "cronExpr" | "timezone" | "overlapPolicy" | "runnerId" | "enabled"
  >,
  draft: ScheduleDraft,
): SchedulePatch {
  const patch: SchedulePatch = {};

  if (draft.name !== original.name) patch.name = draft.name;
  if (draft.cronExpr !== original.cronExpr) patch.cronExpr = draft.cronExpr;
  if (draft.timezone !== original.timezone) patch.timezone = draft.timezone;
  if (draft.overlapPolicy !== original.overlapPolicy) {
    patch.overlapPolicy = draft.overlapPolicy;
  }
  if (draft.runnerId !== original.runnerId) patch.runnerId = draft.runnerId;
  if (draft.enabled !== original.enabled) patch.enabled = draft.enabled;

  return patch;
}

interface RunnerOption {
  id: string;
  model: string;
}

export interface ScheduleEditModalProps {
  schedule: ScheduleDTO | null;
  slug: string;
  tasks: ScheduleTaskOption[];
  onClose: () => void;
  onSaved: () => void;
}

export function ScheduleEditModal({
  schedule,
  slug,
  tasks,
  onClose,
  onSaved,
}: ScheduleEditModalProps): ReactElement {
  const t = useTranslations("projectSchedules");
  const tApiErrors = useTranslations("apiErrors");
  const isCreate = schedule === null;

  // Terminal tasks can never fire (the launch gate refuses target_terminal,
  // create refuses them with PRECONDITION) — keep them out of the picker.
  const schedulableTasks = tasks.filter(
    (task) => task.status !== "Done" && task.status !== "Abandoned",
  );

  const [name, setName] = useState(schedule?.name ?? "");
  const [taskId, setTaskId] = useState(schedule?.taskId ?? "");
  const [cronExpr, setCronExpr] = useState(schedule?.cronExpr ?? "");
  const [preset, setPreset] = useState<RunSchedulePresetId>(() =>
    presetForCronExpr(schedule?.cronExpr ?? ""),
  );
  const [timezone, setTimezone] = useState(
    () =>
      schedule?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const [overlapPolicy, setOverlapPolicy] = useState<RunScheduleOverlapPolicy>(
    schedule?.overlapPolicy ?? "skip",
  );
  const [runnerId, setRunnerId] = useState<string | null>(
    schedule?.runnerId ?? null,
  );
  const [enabled, setEnabled] = useState(schedule?.enabled ?? true);
  const [runners, setRunners] = useState<RunnerOption[]>([]);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  // No task, no runners to offer.
  if (!taskId && runners.length > 0) setRunners([]);

  useEffect(() => {
    if (!taskId) return;

    let cancelled = false;

    fetch(`/api/runs/launch-options?taskId=${encodeURIComponent(taskId)}`)
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          body: {
            runners?: { id: string; model: string; enabled: boolean }[];
          } | null,
        ) => {
          if (cancelled || !body?.runners) return;

          setRunners(
            body.runners
              .filter((runner) => runner.enabled)
              .map((runner) => ({ id: runner.id, model: runner.model })),
          );
        },
      )
      .catch(() => {
        if (!cancelled) setRunners([]);
      });

    return () => {
      cancelled = true;
    };
  }, [taskId]);

  const runnerOptions =
    runnerId !== null && !runners.some((runner) => runner.id === runnerId)
      ? [{ id: runnerId, model: "" }, ...runners]
      : runners;

  function applyPreset(nextPreset: RunSchedulePresetId): void {
    setPreset(nextPreset);

    const selected = RUN_SCHEDULE_PRESETS.find(
      (item) => item.id === nextPreset,
    );

    if (selected && selected.id !== "custom") {
      setCronExpr(selected.cronExpr);
    }
  }

  function updateCronExpr(nextCronExpr: string): void {
    setCronExpr(nextCronExpr);
    setPreset(presetForCronExpr(nextCronExpr));
  }

  async function save(): Promise<void> {
    setError(null);

    if (name.trim().length === 0) {
      setError(t("modal.nameRequired"));

      return;
    }
    if (isCreate && taskId.length === 0) {
      setError(t("modal.taskRequired"));

      return;
    }
    if (cronExpr.trim().length === 0) {
      setError(t("modal.cronRequired"));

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

    if (!isCreate) {
      const patch = buildSchedulePatch(schedule, draft);

      if (Object.keys(patch).length === 0) {
        onClose();

        return;
      }

      await submit(
        `/api/projects/${slug}/schedules/${schedule.id}`,
        "PATCH",
        patch,
      );

      return;
    }

    await submit(`/api/projects/${slug}/schedules`, "POST", {
      ...draft,
      taskId,
    });
  }

  async function submit(
    url: string,
    method: "POST" | "PATCH",
    body: Record<string, unknown>,
  ): Promise<void> {
    setBusy(true);

    try {
      const res = await fetch(url, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      onSaved();
      onClose();
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function remove(): Promise<void> {
    if (!schedule) return;

    setBusy(true);
    setDeleteError(null);

    try {
      const res = await fetch(
        `/api/projects/${slug}/schedules/${schedule.id}`,
        {
          method: "DELETE",
        },
      );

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

  return (
    <>
      <ModalSurface
        isOpen
        busy={busy}
        closeLabel={t("modal.cancel")}
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {!isCreate ? (
                <Button
                  disabled={busy}
                  type="button"
                  variant="danger-soft"
                  onClick={() => {
                    setDeleteError(null);
                    setConfirmingDelete(true);
                  }}
                >
                  {t("modal.delete")}
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button disabled={busy} type="button" onClick={onClose}>
                {t("modal.cancel")}
              </Button>
              <Button
                disabled={busy}
                type="button"
                variant="primary"
                onClick={() => void save()}
              >
                {busy ? t("modal.saving") : t("modal.save")}
              </Button>
            </div>
          </div>
        }
        size="lg"
        subtitle={isCreate ? undefined : schedule.name}
        title={isCreate ? t("modal.createTitle") : t("modal.editTitle")}
        onClose={onClose}
      >
        <div className="flex flex-col gap-4">
          <TextField
            disabled={busy}
            label={t("modal.nameLabel")}
            spellCheck={false}
            value={name}
            onChange={setName}
          />

          <div className="flex flex-col gap-1.5">
            {isCreate ? (
              <SelectField
                disabled={busy}
                label={t("modal.taskLabel")}
                options={[
                  { label: t("modal.taskPlaceholder"), value: "" },
                  ...schedulableTasks.map((task) => ({
                    label: `${task.title} (${task.status})`,
                    value: task.id,
                  })),
                ]}
                value={taskId}
                onChange={setTaskId}
              />
            ) : (
              <SelectField
                disabled
                label={t("modal.taskLabel")}
                options={[
                  {
                    label: schedule.taskTitle ?? schedule.taskId,
                    value: schedule.taskId,
                  },
                ]}
                value={schedule.taskId}
              />
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <SelectField
              disabled={busy}
              label={t("modal.presetLabel")}
              options={RUN_SCHEDULE_PRESETS.map((item) => ({
                label: t(`modal.presets.${item.id}`),
                value: item.id,
              }))}
              value={preset}
              onChange={(nextValue) =>
                applyPreset(nextValue as RunSchedulePresetId)
              }
            />

            <TextField
              disabled={busy}
              label={t("modal.cronLabel")}
              placeholder="0 9 * * 1-5"
              spellCheck={false}
              value={cronExpr}
              onChange={updateCronExpr}
            />

            <div className="col-span-2 font-mono text-[10px] text-mute">
              {t("modal.cronPreview")}: {cronExpr || "—"}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <SelectField
              disabled={busy}
              label={t("modal.timezoneLabel")}
              options={[
                "UTC",
                ...Intl.supportedValuesOf("timeZone").filter(
                  (zone) => zone !== "UTC",
                ),
              ].map((zone) => ({ label: zone, value: zone }))}
              value={timezone}
              onChange={setTimezone}
            />

            <SelectField
              disabled={busy}
              label={t("modal.runnerLabel")}
              options={[
                { label: t("modal.runnerDefault"), value: "" },
                ...runnerOptions.map((runner) => ({
                  label: runner.model
                    ? `${runner.id} · ${runner.model}`
                    : runner.id,
                  value: runner.id,
                })),
              ]}
              value={runnerId ?? ""}
              onChange={(nextValue) => setRunnerId(nextValue || null)}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <SelectField
              disabled={busy}
              label={t("modal.overlapLabel")}
              options={OVERLAP_POLICIES.map((policy) => ({
                label: t(`overlap.${policy}`),
                value: policy,
              }))}
              value={overlapPolicy}
              onChange={(nextValue) =>
                setOverlapPolicy(nextValue as RunScheduleOverlapPolicy)
              }
            />
            <span className="font-mono text-[10px] text-mute">
              {t(`modal.overlapHint.${overlapPolicy}`)}
            </span>
          </div>

          <CheckboxField
            disabled={busy}
            isSelected={enabled}
            onChange={setEnabled}
          >
            {t("modal.enabledLabel")}
          </CheckboxField>

          {error ? (
            <div
              aria-live="assertive"
              className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
              role="alert"
            >
              {error}
            </div>
          ) : null}
        </div>
      </ModalSurface>
      {confirmingDelete ? (
        <ConfirmDeleteDialog
          body={t("modal.deleteConfirm")}
          busy={busy}
          cancelLabel={t("modal.deleteConfirmNo")}
          confirmLabel={t("modal.deleteConfirmYes")}
          error={deleteError}
          testId="run-schedule-delete-confirm"
          title={t("modal.delete")}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={() => void remove()}
        />
      ) : null}
    </>
  );
}
