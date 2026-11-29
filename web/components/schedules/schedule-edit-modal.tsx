"use client";

import type { RunScheduleOverlapPolicy } from "@/lib/db/schema";
import type { ScheduleDTO } from "@/lib/run-schedules/queries";
import type { ReactElement } from "react";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import clsx from "clsx";

import { fieldRecipe } from "@/components/ui/primitives";
import { readApiError } from "@/lib/api-error";
import {
  presetForCronExpr,
  RUN_SCHEDULE_PRESETS,
  type RunSchedulePresetId,
} from "@/lib/run-schedules/presets";
import { useLatestRef } from "@/lib/use-latest-ref";

const inputClass = fieldRecipe({ size: "md" });

const fieldLabel =
  "font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute";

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

  const dialogRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useLatestRef(onClose);

  useEffect(() => {
    restoreFocusRef.current = document.activeElement as HTMLElement | null;

    const focusable = (): HTMLElement[] =>
      dialogRef.current
        ? Array.from(
            dialogRef.current.querySelectorAll<HTMLElement>(
              'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
            ),
          )
        : [];

    focusable()[0]?.focus();

    const previousOverflow = document.body.style.overflow;

    document.body.style.overflow = "hidden";

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();

        return;
      }

      if (event.key !== "Tab") return;

      const items = focusable();

      if (items.length === 0) return;

      const first = items[0];
      const last = items[items.length - 1];

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      restoreFocusRef.current?.focus();
    };
  }, []);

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
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove(): Promise<void> {
    if (!schedule) return;

    setBusy(true);
    setError(null);

    try {
      const res = await fetch(
        `/api/projects/${slug}/schedules/${schedule.id}`,
        {
          method: "DELETE",
        },
      );

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center p-4">
      <button
        aria-label={t("modal.cancel")}
        className="absolute inset-0 cursor-default bg-[rgba(22,20,15,0.45)] backdrop-blur-sm"
        tabIndex={-1}
        type="button"
        onClick={onClose}
      />
      <div
        ref={dialogRef}
        aria-labelledby="schedule-edit-title"
        aria-modal="true"
        className="relative flex max-h-[88vh] w-full max-w-[560px] flex-col overflow-hidden rounded-[14px] border border-line bg-paper shadow-[var(--shadow-lg)]"
        role="dialog"
      >
        <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div className="min-w-0">
            <h2
              className="m-0 font-sans text-base font-bold tracking-[-0.01em] text-ink"
              id="schedule-edit-title"
            >
              {isCreate ? t("modal.createTitle") : t("modal.editTitle")}
            </h2>
            {!isCreate ? (
              <div className="mt-1 truncate font-mono text-[11px] tracking-[0.03em] text-mute">
                {schedule.name}
              </div>
            ) : null}
          </div>
          <button
            aria-label={t("modal.cancel")}
            className="font-mono text-[14px] text-mute hover:text-ink"
            type="button"
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className="flex flex-col gap-4 overflow-y-auto overscroll-contain px-5 py-5">
          <label className="flex flex-col gap-1.5">
            <span className={fieldLabel}>{t("modal.nameLabel")}</span>
            <input
              className={inputClass}
              disabled={busy}
              spellCheck={false}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <label className="flex flex-col gap-1.5">
            <span className={fieldLabel}>{t("modal.taskLabel")}</span>
            {isCreate ? (
              <select
                className={inputClass}
                disabled={busy}
                value={taskId}
                onChange={(e) => setTaskId(e.target.value)}
              >
                <option value="">{t("modal.taskPlaceholder")}</option>
                {schedulableTasks.map((task) => (
                  <option key={task.id} value={task.id}>
                    {task.title} ({task.status})
                  </option>
                ))}
              </select>
            ) : (
              <select disabled className={inputClass} value={schedule.taskId}>
                <option value={schedule.taskId}>
                  {schedule.taskTitle ?? schedule.taskId}
                </option>
              </select>
            )}
          </label>

          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1.5">
              <span className={fieldLabel}>{t("modal.presetLabel")}</span>
              <select
                className={inputClass}
                disabled={busy}
                value={preset}
                onChange={(e) =>
                  applyPreset(e.target.value as RunSchedulePresetId)
                }
              >
                {RUN_SCHEDULE_PRESETS.map((item) => (
                  <option key={item.id} value={item.id}>
                    {t(`modal.presets.${item.id}`)}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1.5">
              <span className={fieldLabel}>{t("modal.cronLabel")}</span>
              <input
                className={inputClass}
                disabled={busy}
                placeholder="0 9 * * 1-5"
                spellCheck={false}
                value={cronExpr}
                onChange={(e) => updateCronExpr(e.target.value)}
              />
            </label>
            <div className="col-span-2 font-mono text-[10px] text-mute">
              {t("modal.cronPreview")}: {cronExpr || "—"}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1.5">
              <span className={fieldLabel}>{t("modal.timezoneLabel")}</span>
              <select
                className={inputClass}
                disabled={busy}
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
              >
                {Intl.supportedValuesOf("timeZone").map((zone) => (
                  <option key={zone} value={zone}>
                    {zone}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1.5">
              <span className={fieldLabel}>{t("modal.runnerLabel")}</span>
              <select
                className={inputClass}
                disabled={busy}
                value={runnerId ?? ""}
                onChange={(e) => setRunnerId(e.target.value || null)}
              >
                <option value="">{t("modal.runnerDefault")}</option>
                {runnerOptions.map((runner) => (
                  <option key={runner.id} value={runner.id}>
                    {runner.model
                      ? `${runner.id} · ${runner.model}`
                      : runner.id}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="flex flex-col gap-1.5">
            <span className={fieldLabel}>{t("modal.overlapLabel")}</span>
            <select
              className={inputClass}
              disabled={busy}
              value={overlapPolicy}
              onChange={(e) =>
                setOverlapPolicy(e.target.value as RunScheduleOverlapPolicy)
              }
            >
              {OVERLAP_POLICIES.map((policy) => (
                <option key={policy} value={policy}>
                  {t(`overlap.${policy}`)}
                </option>
              ))}
            </select>
            <span className="font-mono text-[10px] text-mute">
              {t(`modal.overlapHint.${overlapPolicy}`)}
            </span>
          </label>

          <label className="flex items-center gap-2 text-[12px] text-mute">
            <input
              checked={enabled}
              disabled={busy}
              type="checkbox"
              onChange={(e) => setEnabled(e.target.checked)}
            />
            {t("modal.enabledLabel")}
          </label>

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

        <div className="flex items-center justify-between gap-2 border-t border-line px-5 py-4">
          <div className="flex items-center gap-2">
            {!isCreate && !confirmingDelete ? (
              <button
                className="touch-manipulation rounded-lg border border-line bg-paper px-3.5 py-2 font-mono text-[11px] font-semibold tracking-[0.02em] text-danger hover:border-danger"
                disabled={busy}
                type="button"
                onClick={() => setConfirmingDelete(true)}
              >
                {t("modal.delete")}
              </button>
            ) : null}
            {!isCreate && confirmingDelete ? (
              <>
                <span className="font-mono text-[11px] font-semibold text-danger">
                  {t("modal.deleteConfirm")}
                </span>
                <button
                  className="touch-manipulation rounded-lg border border-danger bg-paper px-3 py-2 font-mono text-[11px] font-semibold tracking-[0.02em] text-danger hover:bg-danger-soft"
                  disabled={busy}
                  type="button"
                  onClick={() => void remove()}
                >
                  {t("modal.deleteConfirmYes")}
                </button>
                <button
                  className="touch-manipulation rounded-lg border border-line bg-paper px-3 py-2 font-mono text-[11px] font-semibold tracking-[0.02em] text-mute hover:border-mute hover:text-ink-2"
                  disabled={busy}
                  type="button"
                  onClick={() => setConfirmingDelete(false)}
                >
                  {t("modal.deleteConfirmNo")}
                </button>
              </>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <button
              className="touch-manipulation rounded-lg border border-line bg-paper px-3.5 py-2 font-mono text-[11px] font-semibold tracking-[0.02em] text-mute hover:border-mute hover:text-ink-2"
              disabled={busy}
              type="button"
              onClick={onClose}
            >
              {t("modal.cancel")}
            </button>
            <button
              className={clsx(
                "touch-manipulation rounded-lg border border-amber bg-amber px-3.5 py-2 font-mono text-[11px] font-semibold tracking-[0.02em] text-white hover:bg-amber-2",
                busy && "opacity-60",
              )}
              disabled={busy}
              type="button"
              onClick={() => void save()}
            >
              {busy ? t("modal.saving") : t("modal.save")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
