"use client";

import type {
  AdminRecurringScheduleTarget,
  AutomationScheduleMode,
  LaunchOptionsPayload,
  OneTimePreflightResult,
  StaleRefreshOutcome,
} from "@/components/schedules/automation-modal/automation-schedule-pure";
import type {
  ScheduledLaunchDisambiguation,
  ScheduledLaunchRequest,
} from "@/lib/scheduled-launches/types";

import { useEffect, useMemo, useState } from "react";

import {
  evaluateOneTimeLaunchOptions,
  TERMINAL_ONE_TIME_STATES,
} from "@/components/schedules/automation-modal/automation-schedule-pure";
import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";

export function useOneTimeSchedulePreflight({
  slug,
  taskId,
  mode,
  isCreate,
  isEditOneTime,
  runnerId,
  adminRecurringTarget,
  onStaleRefreshState,
}: {
  slug: string;
  taskId: string;
  mode: AutomationScheduleMode;
  isCreate: boolean;
  isEditOneTime: boolean;
  runnerId: string | null;
  adminRecurringTarget?: AdminRecurringScheduleTarget;
  onStaleRefreshState: (patch: {
    revision?: number;
    etag?: string;
    scheduledLocalTime?: string;
    timezone?: string;
    disambiguation: ScheduledLaunchDisambiguation;
    launchRequest?: ScheduledLaunchRequest;
    terminal?: boolean;
  }) => void;
}) {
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

  async function refreshStaleOneTime(id: string): Promise<StaleRefreshOutcome> {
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
      const isTerminal =
        typeof body.intent.state === "string" &&
        TERMINAL_ONE_TIME_STATES.has(body.intent.state);

      onStaleRefreshState({
        revision:
          typeof body.intent.revision === "number"
            ? body.intent.revision
            : undefined,
        etag: freshEtag,
        scheduledLocalTime: body.intent.scheduledLocalTime,
        timezone: body.intent.timezone,
        disambiguation: body.intent.disambiguation ?? "earlier",
        launchRequest: body.intent.launchRequest,
        terminal: isTerminal,
      });

      if (isTerminal && typeof body.intent.state === "string") {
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

  return {
    loadingLaunchOptions,
    launchOptions,
    launchOptionsFetchFailed,
    launchOptionsReadyForTask,
    runners,
    oneTimePreflight,
    retryLaunchOptions: () =>
      setLaunchOptionsRetryNonce((current) => current + 1),
    refreshStaleOneTime,
  };
}
