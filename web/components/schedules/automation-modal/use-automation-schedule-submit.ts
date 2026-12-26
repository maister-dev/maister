"use client";

import type {
  AdminRecurringScheduleTarget,
  AutomationScheduleMode,
  LaunchOptionsPayload,
  OneTimeLaunchEditSeed,
  ScheduleDraft,
  StaleRefreshOutcome,
} from "@/components/schedules/automation-modal/automation-schedule-pure";
import type { RunScheduleOverlapPolicy } from "@/lib/db/schema";
import type { ScheduleDTO } from "@/lib/run-schedules/queries";
import type {
  ScheduledLaunchDisambiguation,
  ScheduledLaunchRequest,
} from "@/lib/scheduled-launches/types";

import { useRef, useState } from "react";

import {
  buildSchedulePatch,
  formatQuotedEtag,
  resolveStaleConflictFeedback,
} from "@/components/schedules/automation-modal/automation-schedule-pure";
import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";
import { readApiError } from "@/lib/api-error";
import {
  buildScheduledLaunchBody,
  buildScheduledLaunchPatchBody,
  stableDraftIdempotencyKey,
} from "@/lib/scheduled-launches/draft";

export function useAutomationScheduleSubmit({
  slug,
  mode,
  isCreate,
  taskId,
  name,
  cronExpr,
  timezone,
  overlapPolicy,
  runnerId,
  enabled,
  scheduledLocalTime,
  disambiguation,
  isAmbiguous,
  oneTimeRevision,
  oneTimeEtag,
  oneTimeLaunchRequest,
  launchOptions,
  editingRecurring,
  editingOneTime,
  adminRecurringTarget,
  refreshStaleOneTime,
  translateBuilder,
  translateSchedules,
  translateApiError,
  onSaved,
  onClose,
}: {
  slug: string;
  mode: AutomationScheduleMode;
  isCreate: boolean;
  taskId: string;
  name: string;
  cronExpr: string;
  timezone: string;
  overlapPolicy: RunScheduleOverlapPolicy;
  runnerId: string | null;
  enabled: boolean;
  scheduledLocalTime: string;
  disambiguation: ScheduledLaunchDisambiguation;
  isAmbiguous: boolean;
  oneTimeRevision: number;
  oneTimeEtag: string | undefined;
  oneTimeLaunchRequest: ScheduledLaunchRequest;
  launchOptions: LaunchOptionsPayload | null;
  editingRecurring: ScheduleDTO | null;
  editingOneTime: OneTimeLaunchEditSeed | null;
  adminRecurringTarget?: AdminRecurringScheduleTarget;
  refreshStaleOneTime: (id: string) => Promise<StaleRefreshOutcome>;
  translateBuilder: (key: string, values?: Record<string, string>) => string;
  translateSchedules: (key: string) => string;
  translateApiError: (key: string) => string;
  onSaved: () => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const idempotencyCacheRef = useRef<Map<string, string>>(new Map());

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
        setError(await readApiError(res, translateApiError));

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
      setError(translateApiError("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function saveRecurring(): Promise<void> {
    if (isCreate && taskId.length === 0) {
      setError(translateSchedules("modal.taskRequired"));

      return;
    }
    if (cronExpr.trim().length === 0) {
      setError(translateSchedules("modal.cronRequired"));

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

    if (editingRecurring !== null) {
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

  async function saveOneTime(): Promise<void> {
    if (isCreate && taskId.length === 0) {
      setError(translateSchedules("modal.taskRequired"));

      return;
    }

    if (editingOneTime !== null) {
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
          const feedback = resolveStaleConflictFeedback(refreshed);

          if (feedback.key === "modal.staleConflictTerminal") {
            const localizedState = feedback.knownStateKey
              ? translateBuilder(`modal.oneTimeStates.${feedback.state}`)
              : feedback.state;

            setError(translateBuilder(feedback.key, { state: localizedState }));
          } else {
            setError(translateBuilder(feedback.key));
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
          setError(await readApiError(res, translateApiError));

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
        setError(translateApiError("requestFailed"));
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
        setDeleteError(await readApiError(res, translateApiError));

        return;
      }

      onSaved();
      onClose();
    } catch {
      setDeleteError(translateApiError("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  return {
    busy,
    error,
    setError,
    deleteError,
    setDeleteError,
    handleSave,
    removeRecurring,
  };
}
