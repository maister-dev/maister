"use client";

import type { DeliveryPolicy } from "@/lib/runs/delivery-policy";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { FlowRunnerDraft } from "@/lib/tasks/launch-schema";
import type {
  LaunchOptions,
  VersionChoice,
} from "@/components/board/launch/launch-pure";
import type { useTaskLaunchIntent } from "@/components/board/use-task-launch-intent";

import { useRouter } from "next/navigation";
import { useCallback, useMemo, useRef, useState } from "react";

import {
  buildLaunchBody,
  buildScheduledLaunchBody,
  effectiveLaunchVerdict,
  policyChanged,
} from "@/components/board/launch/launch-pure";
import { KNOWN_API_ERROR_CODES } from "@/components/schedules/cron-summary-text";
import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";
import { getBrowserTimezone } from "@/lib/run-schedules/timezones";
import { launchAutoPromote } from "@/lib/runs/delivery-trigger";
import { stableDraftIdempotencyKey } from "@/lib/scheduled-launches/draft";
import { describeScheduledLaunchTime } from "@/lib/scheduled-launches/time";
import { TASK_LAUNCH_V2_MEDIA_TYPE } from "@/lib/tasks/launch-v2-receipt";

export function useLaunchSubmit({
  taskId,
  forceRelaunch,
  setScheduleMode,
  options,
  flowId,
  runnerId,
  executionHostId,
  flowRunnerDraft,
  baseBranch,
  targetBranch,
  targetBranchEdited,
  currentPolicy,
  currentExecutionPolicy,
  executionPolicyEdited,
  execCompletion,
  packageVersions,
  allowFlowPublication,
  previewBlocked,
  savingBinding,
  setSubmittedSettingsToken,
  replacement,
  intent,
  translateApiError,
  scheduleErrorMessage,
  setBusy,
  setError,
  startTransition,
  onScheduledSuccess,
}: {
  taskId: string;
  forceRelaunch: boolean;
  setScheduleMode: (value: boolean) => void;
  options: LaunchOptions | null;
  flowId: string;
  runnerId: string;
  executionHostId?: string;
  flowRunnerDraft: FlowRunnerDraft | null;
  baseBranch: string;
  targetBranch: string;
  targetBranchEdited: boolean;
  currentPolicy: DeliveryPolicy;
  currentExecutionPolicy: ExecutionPolicy;
  executionPolicyEdited: boolean;
  execCompletion: boolean;
  packageVersions: Record<string, VersionChoice>;
  allowFlowPublication: boolean;
  previewBlocked: boolean;
  savingBinding: string | null;
  setSubmittedSettingsToken: (token: string) => void;
  replacement: {
    intentId: string;
    stateVersion: number;
    versioned?: boolean;
  } | null;
  intent: ReturnType<typeof useTaskLaunchIntent>;
  translateApiError: (code: string) => string;
  scheduleErrorMessage: string;
  setBusy: (value: boolean) => void;
  setError: (value: string | null) => void;
  startTransition: (cb: () => void) => void;
  onScheduledSuccess: () => void;
}) {
  const router = useRouter();
  const [scheduledLocalTime, setScheduledLocalTime] = useState("");
  const [scheduleTimezone, setScheduleTimezone] = useState(() =>
    getBrowserTimezone(),
  );
  const [scheduleDisambiguation, setScheduleDisambiguation] = useState<
    "earlier" | "later"
  >("earlier");
  const scheduleIdempotencyCache = useRef<Map<string, string>>(new Map());

  const schedulePreview = useMemo(() => {
    if (!scheduledLocalTime || !scheduleTimezone) return null;
    try {
      return describeScheduledLaunchTime({
        scheduledLocalTime,
        timezone: scheduleTimezone,
        disambiguation: scheduleDisambiguation,
      });
    } catch {
      return null;
    }
  }, [scheduledLocalTime, scheduleDisambiguation, scheduleTimezone]);

  const resetScheduleState = useCallback((): void => {
    setScheduleMode(false);
    setScheduledLocalTime("");
    setScheduleTimezone(getBrowserTimezone());
    setScheduleDisambiguation("earlier");
    scheduleIdempotencyCache.current.clear();
  }, [setScheduleMode]);

  const launch = useCallback(async (): Promise<void> => {
    if (
      !options?.settingsToken ||
      !effectiveLaunchVerdict(options, forceRelaunch).launchable ||
      previewBlocked ||
      (options.flowPublicationRequired && !allowFlowPublication) ||
      (execCompletion && !options.autonomousCompletionAvailable) ||
      savingBinding !== null
    )
      return;
    if (
      Object.values(packageVersions).some(
        (choice) => choice === "adopt" || choice === "cut_and_adopt",
      )
    )
      return;
    const assignedAgent = options.assignedAgent
      ? {
          agentId: options.assignedAgent.agentId,
          targetRevision: options.task.targetRevision ?? 1,
          workspace: options.assignedAgent.workspace ?? "worktree",
        }
      : null;
    // Send a selected target independently. An inherited target must retain
    // its origin even when the operator edits the delivery strategy.
    const deliveryPolicyOverride = assignedAgent
      ? policyChanged(currentPolicy, { ...options.deliveryPolicyDefault, targetBranch })
        ? { ...currentPolicy, targetBranch: null }
        : undefined
      : currentPolicy;
    const selection = buildLaunchBody({
      taskId,
      flowId,
      assignedAgent,
      runnerId: assignedAgent ? runnerId : "",
      initialRunnerId: assignedAgent ? options.selectedRunnerId : null,
      baseBranch: assignedAgent && baseBranch === options.defaultBaseBranch ? "" : baseBranch,
      targetBranch: assignedAgent && !targetBranchEdited ? "" : targetBranch,
      deliveryPolicy: deliveryPolicyOverride,
      executionPolicy: assignedAgent && !executionPolicyEdited ? undefined : currentExecutionPolicy,
      packageVersions,
    });
    const endpoint = replacement
      ? `/api/task-launch-intents/${encodeURIComponent(replacement.intentId)}/replace`
      : forceRelaunch
        ? "/api/task-launch-intents/concurrent"
        : "/api/task-launch-intents";

    const placement = options.placementV2;

    setSubmittedSettingsToken(options.settingsToken);
    await intent.submit(
      endpoint,
      {
        ...selection,
        ...(placement
          ? { placement }
          : executionHostId
            ? { executionHostId }
            : {}),
        ...(flowRunnerDraft ? { flowRunnerDraft } : {}),
        ...(allowFlowPublication ? { allowFlowPublication } : {}),
        expectedTaskRevision: options.task.revision,
        expectedSettingsToken: options.settingsToken,
        autoPromote: launchAutoPromote(currentPolicy),
        ...(replacement
          ? { expectedStateVersion: replacement.stateVersion }
          : {}),
      },
      placement ? TASK_LAUNCH_V2_MEDIA_TYPE : undefined,
    );
  }, [
    allowFlowPublication,
    baseBranch,
    currentExecutionPolicy,
    executionPolicyEdited,
    currentPolicy,
    execCompletion,
    executionHostId,
    flowId,
    flowRunnerDraft,
    forceRelaunch,
    intent,
    options,
    packageVersions,
    previewBlocked,
    replacement,
    runnerId,
    savingBinding,
    setSubmittedSettingsToken,
    targetBranch,
    targetBranchEdited,
    taskId,
  ]);

  const scheduleLaunch = useCallback(async (): Promise<void> => {
    if (
      !options ||
      !scheduledLocalTime ||
      !schedulePreview ||
      flowRunnerDraft ||
      options.flowPublicationRequired
    )
      return;
    if (
      !effectiveLaunchVerdict(options, forceRelaunch).launchable ||
      previewBlocked ||
      savingBinding !== null
    ) {
      return;
    }

    setBusy(true);
    setError(null);

    try {
      const scheduledLaunchBody = buildScheduledLaunchBody({
        taskId,
        flowId,
        runnerId,
        initialRunnerId: options.selectedRunnerId,
        baseBranch,
        targetBranch,
        deliveryPolicy: currentPolicy,
        executionPolicy: currentExecutionPolicy,
        packageVersions,
        scheduledLocalTime,
        timezone: scheduleTimezone,
        disambiguation: scheduleDisambiguation,
        isAmbiguous: schedulePreview.isAmbiguous,
      });
      const idempotencyKey = stableDraftIdempotencyKey(
        scheduledLaunchBody,
        scheduleIdempotencyCache.current,
      );
      const response = await fetch(
        `/api/projects/${encodeURIComponent(options.task.projectSlug)}/scheduled-launches`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(scheduledLaunchBody),
        },
      );

      scheduleUiDebug("launch-popover", "scheduleSubmit", {
        taskId,
        timezone: scheduleTimezone,
        isAmbiguous: schedulePreview.isAmbiguous,
        status: response.status,
      });

      if (!response.ok) {
        let code: string | null = null;

        try {
          const payload = (await response.json()) as {
            error?: { code?: unknown };
          };

          if (typeof payload?.error?.code === "string") {
            code = payload.error.code;
          }
        } catch {
          code = null;
        }
        setError(
          code && KNOWN_API_ERROR_CODES.has(code)
            ? translateApiError(code)
            : scheduleErrorMessage,
        );

        return;
      }

      onScheduledSuccess();
      startTransition(() => router.refresh());
    } catch {
      setError(scheduleErrorMessage);
    } finally {
      setBusy(false);
    }
  }, [
    baseBranch,
    currentExecutionPolicy,
    currentPolicy,
    flowId,
    flowRunnerDraft,
    forceRelaunch,
    onScheduledSuccess,
    options,
    packageVersions,
    previewBlocked,
    router,
    runnerId,
    savingBinding,
    scheduleDisambiguation,
    scheduleErrorMessage,
    schedulePreview,
    scheduleTimezone,
    scheduledLocalTime,
    setBusy,
    setError,
    startTransition,
    targetBranch,
    taskId,
    translateApiError,
  ]);

  return {
    scheduledLocalTime,
    setScheduledLocalTime,
    scheduleTimezone,
    setScheduleTimezone,
    scheduleDisambiguation,
    setScheduleDisambiguation,
    schedulePreview,
    launch,
    scheduleLaunch,
    resetScheduleState,
  };
}
