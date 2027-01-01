"use client";

import type {
  LaunchOptions,
  LaunchVerdict,
} from "@/components/board/launch/launch-pure";
import type { useTaskLaunchIntent } from "@/components/board/use-task-launch-intent";
import type { ReactElement } from "react";

import { ArrowPathIcon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";

import { TaskQualificationSourceFailureNotice } from "@/components/agents/task-qualification-source-failure-notice";
import { launchVerdictReasonMessage } from "@/components/board/launch/launch-pure";
import { TaskEnforcementRefusalNotice } from "@/components/board/task-enforcement-refusal-notice";
import {
  TaskLaunchIntentStatus,
  taskLaunchReasonKey,
} from "@/components/board/task-launch-intent-status";
import { VersionedTaskLaunchStatus } from "@/components/board/versioned-task-launch-status";
import { OneTimeScheduleFields } from "@/components/schedules/one-time-schedule-fields";
import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";
import { LaunchIsolationPreview } from "@/components/shared/launch-isolation-preview";
import { Button } from "@/components/ui/button";

export function LaunchConflictBanner({
  intent,
  busy,
}: {
  intent: ReturnType<typeof useTaskLaunchIntent>;
  busy: boolean;
}): ReactElement | null {
  const t = useTranslations("launch");

  if (!intent.conflict) return null;

  return (
    <p
      className="mb-3 rounded-md border border-attention/40 bg-attention-soft p-3 text-sm text-attention"
      role="alert"
    >
      {t("admission.conflictNotAccepted")}{" "}
      {t(`admission.existingBasis.${intent.conflict.basis}`)}{" "}
      {intent.conflict.runId ? (
        <a
          className="underline"
          href={`/runs/${encodeURIComponent(intent.conflict.runId)}`}
        >
          {t("admission.openExistingRun")}
        </a>
      ) : intent.conflict.intentId ? (
        <Button
          disabled={busy}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => void intent.inspectConflict()}
        >
          {t("admission.inspectExistingLaunch")}
        </Button>
      ) : null}
    </p>
  );
}

export function LaunchTrackingView({
  open,
  busy,
  assignedName,
  intent,
  replacementBlocker,
  onReplaceVersioned,
  onReplaceLegacy,
  onReset,
}: {
  open: boolean;
  busy: boolean;
  assignedName?: string;
  replacementBlocker?: string;
  intent: ReturnType<typeof useTaskLaunchIntent>;
  onReplaceVersioned?: (
    receipt: NonNullable<
      ReturnType<typeof useTaskLaunchIntent>["versionedReceipt"]
    >,
  ) => void;
  onReplaceLegacy?: () => void;
  onReset?: () => void;
}): ReactElement {
  if (intent.versionedReceipt) {
    return (
      <VersionedTaskLaunchStatus
        assignedName={assignedName}
        busy={busy}
        intent={intent}
        open={open}
        receipt={intent.versionedReceipt}
        replacementBlocker={replacementBlocker}
        onReplace={onReplaceVersioned}
        onReset={onReset}
      />
    );
  }

  return (
    <TaskLaunchIntentStatus
      busy={intent.busy}
      errorReason={intent.errorReason}
      receipt={intent.receipt}
      uncertain={intent.uncertain}
      onCancel={async () => {
        if (!intent.receipt) return;
        await intent.submit(
          `/api/task-launch-intents/${encodeURIComponent(intent.receipt.intentId)}/cancel`,
          { expectedStateVersion: intent.receipt.stateVersion },
        );
      }}
      onNewLaunch={onReset}
      onRefresh={intent.refresh}
      onReplace={replacementBlocker ? undefined : onReplaceLegacy}
      onRetryRequest={intent.retryRequest}
    />
  );
}

export function LaunchQualificationAndAlerts({
  options,
  replacement,
  intent,
  busy,
  pending,
  savingBinding,
  previewPending,
  optionsErrorKey,
  settingsStale,
  hasHostAlternatives,
  waitForSource,
  unconfigured,
  launchVerdict,
  onRetryPreview,
}: {
  options: LaunchOptions;
  replacement: {
    intentId: string;
    stateVersion: number;
    versioned?: boolean;
  } | null;
  intent: ReturnType<typeof useTaskLaunchIntent>;
  busy: boolean;
  pending: boolean;
  savingBinding: string | null;
  previewPending: boolean;
  optionsErrorKey: string | false;
  settingsStale: boolean;
  hasHostAlternatives: boolean;
  waitForSource: boolean;
  unconfigured: boolean;
  launchVerdict: LaunchVerdict | null;
  onRetryPreview: () => void;
}): ReactElement {
  const t = useTranslations("launch");
  const optionsError = Boolean(optionsErrorKey);
  const isolation =
    previewPending || optionsError || settingsStale ? null : options.isolation;
  const launchUnavailableReason =
    launchVerdict && !launchVerdict.launchable
      ? launchVerdictReasonMessage(launchVerdict, (key) => t(key))
      : "";

  return (
    <>
      {options.launchStatus ? (
        <p
          className="rounded-md border border-line bg-ivory px-3 py-1.5 font-mono text-xs font-semibold text-ink-2"
          data-testid="launch-dialog-status-badge"
          role="status"
        >
          {t(`launchStatus.${options.launchStatus}`)}
        </p>
      ) : null}
      <p
        className="rounded-md border border-line-soft bg-ivory/50 px-3 py-2 text-sm text-ink-2"
        role="note"
      >
        {t(
          options.qualification?.freshness === "current" &&
            options.qualification.decision === "ready"
            ? "admission.triageAccepted"
            : options.qualification?.freshness === "stale"
              ? "admission.triageStale"
              : options.qualification?.decision &&
                  options.qualification.decision !== "ready"
                ? "admission.triageNegative"
                : options.qualification?.sourceFailure ||
                    options.qualification?.candidate?.publicationReason ===
                      "qualification_source_failed"
                  ? "admission.triageFailed"
                  : "admission.triageMissing",
        )}
      </p>
      {options.qualification?.sourceFailure ? (
        <TaskQualificationSourceFailureNotice
          failure={options.qualification.sourceFailure}
        />
      ) : null}
      {replacement ? (
        <p role="note">
          {t("admission.replaceHint")}{" "}
          {t("admission.replacementRevision", {
            previous: intent.receipt?.taskRevision ?? options.task.revision,
            current: options.task.revision,
          })}
        </p>
      ) : null}
      {options.enforcementRefusal ? (
        <TaskEnforcementRefusalNotice refusal={options.enforcementRefusal} />
      ) : intent.errorReason === "flow_settings_enforcement_refused" &&
        intent.enforcementRefusal ? (
        <TaskEnforcementRefusalNotice refusal={intent.enforcementRefusal} />
      ) : intent.errorReason &&
        (intent.errorReason !== "launch_settings_changed" || settingsStale) ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] text-danger">
          <p className="m-0" role="alert">
            {t(taskLaunchReasonKey(intent.errorReason))}
          </p>
          {settingsStale ? (
            <Button
              isDisabled={busy || pending}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onRetryPreview}
            >
              <ArrowPathIcon aria-hidden="true" className="size-4" />
              {t("refreshPreview")}
            </Button>
          ) : null}
        </div>
      ) : null}
      <LaunchIsolationPreview
        isolation={isolation}
        slotsMeta={options.runnerSlots ?? options.consensusRunnerSlots}
      />
      {!hasHostAlternatives &&
      isolation?.slots.some(
        (slot) => !slot.eligible && slot.action === "choose_host",
      ) ? (
        <p className="text-xs text-mute" role="note">
          {t("executionHostUnavailableHint")}
        </p>
      ) : null}
      {previewPending && !optionsError ? (
        <p role="status">{t("loading")}</p>
      ) : null}
      {optionsError || (options.branchesUnavailable && options.assignedAgent?.workspace !== "none") ? (
        <div
          className={
            optionsError
              ? "flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] text-danger"
              : "flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-attention/40 bg-attention-soft px-3 py-2 text-[12px] text-ink"
          }
          role={!optionsError && waitForSource ? "status" : "alert"}
        >
          <p className="m-0">
            {t(
              optionsErrorKey ||
                (waitForSource ? "waitForSource" : "branchesUnavailable"),
            )}
          </p>
          <Button
            isDisabled={busy || pending || savingBinding !== null}
            size="sm"
            type="button"
            variant="secondary"
            onClick={onRetryPreview}
          >
            <ArrowPathIcon aria-hidden="true" className="size-4" />
            {t(optionsError ? "retryOptions" : "retryBranches")}
          </Button>
        </div>
      ) : null}
      {!launchVerdict?.launchable ? (
        <p className="rounded-[8px] border border-attention/40 bg-attention-soft px-3 py-2 font-mono text-[11px] text-attention">
          {unconfigured
            ? t("unconfiguredHint")
            : t("disabledReason", { reason: launchUnavailableReason })}
        </p>
      ) : null}
    </>
  );
}

export function LaunchDialogFooter({
  taskId,
  options,
  busy,
  pending,
  scheduleMode,
  hasMultipleHosts,
  hasRunnerDraft,
  createDisabled,
  scheduleDisabled,
  showOverride,
  error,
  scheduledLocalTime,
  scheduleTimezone,
  scheduleDisambiguation,
  isAmbiguous,
  onLocalTimeChange,
  onTimezoneChange,
  onDisambiguationChange,
  onToggleScheduleMode,
  onLaunch,
  onScheduleLaunch,
}: {
  taskId: string;
  options: LaunchOptions;
  busy: boolean;
  pending: boolean;
  scheduleMode: boolean;
  hasMultipleHosts: boolean;
  hasRunnerDraft: boolean;
  createDisabled: boolean;
  scheduleDisabled: boolean;
  showOverride: boolean;
  error: string | null;
  scheduledLocalTime: string;
  scheduleTimezone: string;
  scheduleDisambiguation: "earlier" | "later";
  isAmbiguous: boolean;
  onLocalTimeChange: (value: string) => void;
  onTimezoneChange: (value: string) => void;
  onDisambiguationChange: (value: "earlier" | "later") => void;
  onToggleScheduleMode: (nextMode: boolean) => void;
  onLaunch: () => void;
  onScheduleLaunch: () => void;
}): ReactElement {
  const t = useTranslations("launch");

  return (
    <>
      {showOverride ? (
        <p className="font-mono text-[10.5px] text-amber">
          {t("overrideHint")}
        </p>
      ) : null}

      {error ? (
        <p
          aria-live="polite"
          className="rounded-[8px] border border-danger bg-danger-soft px-3 py-2 font-mono text-[12px] text-danger"
          role="alert"
        >
          {error}
        </p>
      ) : null}

      {scheduleMode ? (
        <div className="flex flex-col gap-2.5 rounded-[10px] border border-line bg-ivory/60 p-3">
          {hasMultipleHosts ? (
            <p className="font-mono text-[11px] text-ink-2">
              {t("scheduleDefaultHost")}
            </p>
          ) : null}
          <OneTimeScheduleFields
            compact
            disabled={busy}
            disambiguation={scheduleDisambiguation}
            scheduledLocalTime={scheduledLocalTime}
            timezone={scheduleTimezone}
            onDisambiguationChange={onDisambiguationChange}
            onLocalTimeChange={onLocalTimeChange}
            onTimezoneChange={onTimezoneChange}
          />
        </div>
      ) : null}

      <div className="flex justify-end gap-2 border-t border-line-soft pt-3">
        {scheduleMode ? (
          <>
            <Button
              isDisabled={busy || pending}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => {
                onToggleScheduleMode(false);
                scheduleUiDebug("launch-popover", "scheduleModeToggle", {
                  taskId,
                  timezone: scheduleTimezone,
                  isAmbiguous,
                  open: false,
                });
              }}
            >
              {t("returnToLaunch")}
            </Button>
            <Button
              data-testid="launch-confirm-schedule"
              isDisabled={
                busy ||
                pending ||
                hasRunnerDraft ||
                options.flowPublicationRequired ||
                scheduleDisabled
              }
              size="sm"
              type="button"
              variant="primary"
              onClick={onScheduleLaunch}
            >
              {busy ? t("scheduling") : t("confirmSchedule")}
            </Button>
          </>
        ) : (
          <>
            {!options.assignedAgent ? (
              <Button
                isDisabled={
                  busy ||
                  pending ||
                  hasRunnerDraft ||
                  options.flowPublicationRequired ||
                  createDisabled
                }
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => {
                  onToggleScheduleMode(true);
                  scheduleUiDebug("launch-popover", "scheduleModeToggle", {
                    taskId,
                    timezone: scheduleTimezone,
                    isAmbiguous,
                    open: true,
                  });
                }}
              >
                {t("scheduleRun")}
              </Button>
            ) : null}
            <Button
              isDisabled={createDisabled}
              size="sm"
              type="button"
              variant="primary"
              onClick={onLaunch}
            >
              {busy || pending ? t("creating") : t("createRun")}
            </Button>
          </>
        )}
      </div>
    </>
  );
}
