"use client";

import type {
  LaunchDialogDerivedState,
  LaunchOptions,
  LaunchPopoverProps,
  SelectOption,
} from "@/components/board/launch/launch-pure";
import type { ReactElement, Ref } from "react";

import { ArrowPathIcon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";

import { LaunchPolicySection } from "@/components/board/launch/launch-policy-section";
import {
  deriveLaunchBranchOptions,
  deriveLaunchDialogState,
  deriveLaunchHostOptions,
  launchHostValue,
  launchRunnerResolutionWarnings,
  launchVerdictReasonMessage,
  prPushWarningKey,
} from "@/components/board/launch/launch-pure";
import { LaunchRunnerSection } from "@/components/board/launch/launch-runner-section";
import {
  LaunchConflictBanner,
  LaunchDialogFooter,
  LaunchQualificationAndAlerts,
  LaunchTrackingView,
} from "@/components/board/launch/launch-status-and-footer";
import { useLaunchOptions } from "@/components/board/launch/use-launch-options";
import { useLaunchPolicy } from "@/components/board/launch/use-launch-policy";
import { useLaunchSubmit } from "@/components/board/launch/use-launch-submit";
import { useRunnerBinding } from "@/components/board/launch/use-runner-binding";
import { LaunchOwnershipStatus } from "@/components/board/launch-ownership-status";
import { useLaunchReplacement } from "@/components/board/use-launch-replacement";
import { useTaskLaunchIntent } from "@/components/board/use-task-launch-intent";
import { isOneTimeScheduleInPast } from "@/components/schedules/one-time-schedule-fields";
import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";
import { useIsClient } from "@/lib/use-is-client";

export type LaunchTriggerProps = Pick<
  LaunchPopoverProps,
  "taskId" | "label" | "disabledLabel" | "disabledReason" | "trackingOnly" | "forceRelaunch"
> & {
  disabled: boolean;
  buttonRef: Ref<HTMLButtonElement>;
  error?: string | null;
  onOpen: () => void;
};

export function LaunchPopoverTrigger({
  taskId,
  label,
  disabledLabel,
  disabledReason,
  trackingOnly,
  forceRelaunch,
  disabled,
  buttonRef,
  error,
  onOpen,
}: LaunchTriggerProps): ReactElement {
  const t = useTranslations("launch");

  return (
    <span title={error ?? disabledReason}>
      <Button
        ref={buttonRef}
        data-testid={`task-launch-trigger-${taskId}`}
        isDisabled={disabled}
        size="sm"
        type="button"
        variant="secondary"
        onClick={onOpen}
      >
        {forceRelaunch ? (
          <ArrowPathIcon aria-hidden="true" className="h-3.5 w-3.5" />
        ) : null}
        {error ?? (trackingOnly ? t("admission.inspectExistingLaunch") : disabledReason ? disabledLabel : label)}
      </Button>
    </span>
  );
}

function focusLaunchDialog(dialogId: string): void {
  const dialog = document
    .getElementById(`${dialogId}-title`)
    ?.closest<HTMLElement>('[role="dialog"]');

  if (!dialog || dialog.contains(document.activeElement)) return;
  const target = dialog.querySelector<HTMLElement>(
    "button:not([disabled]),select:not([disabled]),input:not([disabled])",
  );

  (target ?? dialog).focus();
}

function useLaunchTrackingActions({
  intent,
  opts,
  setReplacement,
  preserveEdits,
  resetDraft,
}: {
  resetDraft: () => void;
  intent: ReturnType<typeof useTaskLaunchIntent>;
  opts: ReturnType<typeof useLaunchOptions>;
  setReplacement: ReturnType<typeof useLaunchReplacement>["setReplacement"];
  preserveEdits: boolean;
}) {
  function prepareReplacement(): void {
    if (preserveEdits) {
      opts.retryPreview();
      return;
    }
    resetDraft();
    opts.setOptions(null);
    opts.setOptionsError(false);
  }

  return {
    onReplaceLegacy: () => {
      if (!intent.receipt) return;
      setReplacement({
        intentId: intent.receipt.intentId,
        stateVersion: intent.receipt.stateVersion,
      });
      prepareReplacement();
    },
    onReplaceVersioned: (
      receipt: NonNullable<typeof intent.versionedReceipt>,
    ) => {
      setReplacement({
        intentId: receipt.requestId,
        stateVersion: receipt.stateVersion,
        versioned: true,
      });
      if (!preserveEdits && opts.trackedPlacement)
        opts.setExecutionHostId(launchHostValue(opts.trackedPlacement));
      prepareReplacement();
    },
    onResetTracking: () => {
      intent.clearCompleted();
      resetDraft();
      opts.setOptions(null);
      opts.setOptionsError(false);
    },
  };
}

export function LaunchPopoverContent({
  taskId,
  label,
  disabledLabel,
  disabledReason,
  trackingOnly,
  hasRuns = true,
  forceRelaunch = false,
  dismissBoardDialog,
}: LaunchPopoverProps & { dismissBoardDialog?: () => void }): ReactElement {
  const t = useTranslations("launch");
  const tApiErrors = useTranslations("apiErrors");
  const isClient = useIsClient();
  const [pending, startTransition] = useTransition();
  const [open, setOpen] = useState(Boolean(dismissBoardDialog));
  const [localBusy, setBusy] = useState(false);
  const [scheduleMode, setScheduleMode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authorizedPublication, setAuthorizedPublication] = useState<
    string | null
  >(null);
  const intent = useTaskLaunchIntent(
    taskId,
    forceRelaunch ? "concurrent" : "ordinary",
  );
  const busy = localBusy || intent.busy;
  const { replacement, setReplacement, preserveEdits, awaitingRefresh } = useLaunchReplacement(intent);
  const tracking =
    intent.uncertain ||
    Boolean(intent.attempt) ||
    (!replacement &&
      (intent.receipt !== null || Boolean(intent.versionedReceipt)));

  const packageMessages = useMemo(
    () => ({
      setupFailed: t("admission.setupFailed"),
      packageForbidden: t("admission.packageForbidden"),
      packageConflict: t("admission.packageConflict"),
      setupPartial: t("admission.setupPartial"),
      setupApplied: t("admission.setupApplied"),
      setupUnknown: t("admission.setupUnknown"),
    }),
    [t],
  );
  const opts = useLaunchOptions({
    taskId,
    open,
    tracking,
    forceRelaunch,
    scheduleMode,
    busy,
    intent,
    statusUnavailableMessage: t("admission.reason.statusUnavailable"),
    executionHostPageUnavailableMessage: t("executionHostPageUnavailable"),
    packageMessages,
    setBusy,
    setError,
  });
  const policy = useLaunchPolicy(opts.options);
  const invalidatePreview = useCallback(
    () => opts.setPreviewSelection(null),
    [opts.setPreviewSelection],
  );
  const bindings = useRunnerBinding({
    options: opts.options,
    busy,
    pending,
    previewPending: opts.previewPending,
    optionsError: opts.optionsError,
    invalidatePreview,
  });

  const publicationSelection = opts.options?.flowPublicationRequired
    ? JSON.stringify([
        opts.options.selectedFlowRevisionId,
        opts.options.settingsToken,
        policy.targetBranch,
      ])
    : null;
  const allowFlowPublication =
    publicationSelection !== null &&
    publicationSelection === authorizedPublication;

  const submit = useLaunchSubmit({
    taskId,
    forceRelaunch,
    setScheduleMode,
    options: opts.options,
    flowId: opts.flowId,
    runnerId: opts.runnerId,
    executionHostId: opts.executionHostId,
    flowRunnerDraft: opts.flowRunnerDraft,
    baseBranch: policy.baseBranch,
    targetBranch: policy.targetBranch,
    targetBranchEdited: policy.targetBranchEdited,
    currentPolicy: policy.currentPolicy,
    currentExecutionPolicy: policy.currentExecutionPolicy,
    executionPolicyEdited: policy.executionPolicyEdited,
    execCompletion: policy.execCompletion,
    packageVersions: opts.packageVersions,
    allowFlowPublication,
    previewBlocked: opts.previewBlocked,
    savingBinding: bindings.savingBinding,
    setSubmittedSettingsToken: opts.setSubmittedSettingsToken,
    replacement,
    intent,
    translateApiError: (code) => tApiErrors(code),
    scheduleErrorMessage: t("scheduleError"),
    setBusy,
    setError,
    startTransition,
    onScheduledSuccess: closeLaunch,
  });

  function closeLaunch(): void {
    setReplacement(null);
    policy.resetDraft();
    opts.resetOptionsState();
    bindings.resetBindings();
    submit.resetScheduleState();
    setError(null);
    setOpen(false);
    dismissBoardDialog?.();
  }

  const dialogId = useId();
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const disabled =
    !isClient || busy || pending || (Boolean(disabledReason) && !trackingOnly && !tracking);

  useEffect(() => {
    if (open) focusLaunchDialog(dialogId);
  }, [
    dialogId,
    open,
    tracking,
    opts.loadingOptions,
    opts.optionsError,
    intent.receipt?.state,
  ]);

  const { options } = opts;
  function replacementBlocker(): string | undefined {
    if (awaitingRefresh) return t("admission.reason.statusUnavailable");
    if (trackingOnly) return disabledReason ?? t("admission.reason.alreadyReserved");
    if (opts.optionsError) return t(opts.optionsErrorKey || "optionsError");
    if (opts.loadingOptions || opts.previewPending) return t("loading");
    if (options?.settingsToken === null && derived.launchVerdict && !derived.launchVerdict.launchable)
      return launchVerdictReasonMessage(derived.launchVerdict, (key) => t(key));

    return undefined;
  }
  const branchOptions = deriveLaunchBranchOptions(
    options,
    policy.baseBranch,
    policy.targetBranch,
  );
  const { automaticDefault, hostOptions } = deriveLaunchHostOptions({
    options,
    projectDefault: opts.projectDefault,
    enrolledChoices: opts.enrolledChoices,
    labels: {
      automatic: t("executionHostAutomatic"),
      defaultLabel: t("executionHostDefault"),
      defaultNamed: (name) => t("executionHostDefaultNamed", { name }),
    },
  });
  const derived = deriveLaunchDialogState({
    options,
    forceRelaunch,
    busy,
    pending,
    loadingOptions: opts.loadingOptions,
    previewBlocked: opts.previewBlocked,
    hasAttempt: Boolean(intent.attempt),
    storageUnavailable: intent.errorReason === "launch_storage_unavailable",
    allowFlowPublication,
    execCompletion: policy.execCompletion,
    savingBinding: bindings.savingBinding !== null,
    flowId: opts.flowId,
    runnerId: opts.runnerId,
    baseBranch: policy.baseBranch,
    targetBranch: policy.targetBranch,
    currentPolicy: policy.currentPolicy,
    hasPackageSetup: opts.hasPackageSetup,
    budgetInvalid: policy.budgetInvalid,
    schedulePreviewInvalidOrPast:
      submit.schedulePreview === null ||
      isOneTimeScheduleInPast(submit.schedulePreview),
    hasRunnerDraft: opts.flowRunnerDraft !== null,
    assignedHostId:
      intent.versionedReceipt?.kind === "bound"
        ? intent.versionedReceipt.actualExecutionHostId
        : null,
    enrolledChoices: opts.enrolledChoices,
  });

  const { onReplaceLegacy, onReplaceVersioned, onResetTracking } =
    useLaunchTrackingActions({ intent, opts, setReplacement, preserveEdits, resetDraft: policy.resetDraft });

  return (
    <>
      {dismissBoardDialog ? null : (
        <LaunchPopoverTrigger
          buttonRef={openerRef}
          disabled={disabled}
          disabledLabel={disabledLabel}
          disabledReason={disabledReason}
          trackingOnly={trackingOnly}
          error={error}
          forceRelaunch={forceRelaunch}
          label={label}
          taskId={taskId}
          onOpen={() => {
            if (!options) opts.setOptionsError(false);
            setOpen(true);
          }}
        />
      )}

      <ModalSurface
        autoFocusClose
        busy={busy || pending}
        closeLabel={t("close")}
        isOpen={open}
        size="xl"
        testId="task-launch-dialog"
        title={t(hasRuns ? "title" : "titleFirst")}
        titleId={`${dialogId}-title`}
        onClose={closeLaunch}
      >
        <div className="mb-4 space-y-1 text-xs text-mute">
          {!tracking && options &&
          (!options.assignedAgent ||
            options.assignedAgent.workspace === "worktree") ? (
            <p className="font-mono">
              {policy.publishesBranch
                ? t(policy.requireManualReview ? "manualBranchSummary" : "publishBranchSummary", { base: policy.baseBranch || "-" })
                : t("summary", {
                    branch: policy.targetBranch || "-",
                    base: policy.baseBranch || "-",
                  })}
              {policy.currentPolicy.strategy === "pull_request" ? (
                <strong className="mt-1 block text-ink">
                  {t(prPushWarningKey(
                    options.assignedAgent ? "agent" : "flow",
                    policy.currentPolicy,
                    policy.currentExecutionPolicy,
                  ))}
                </strong>
              ) : null}
              {policy.requireManualReview ? (
                <strong className="mt-1 block text-ink">{t("remoteAgentManualReview")}</strong>
              ) : null}
            </p>
          ) : null}
          {!forceRelaunch ? <p>{t("taskSettingsScope")}</p> : null}
        </div>
        {intent.pendingOwnership || (options?.competingLaunch && !forceRelaunch) ? null : (
          <LaunchConflictBanner busy={busy} intent={intent} />
        )}
        {intent.pendingOwnership ? (
          <LaunchOwnershipStatus intent={intent} />
        ) : tracking && (intent.attempt || forceRelaunch || (options && !options.competingLaunch)) ? (
          <LaunchTrackingView
            assignedName={derived.assignedName}
            busy={busy}
            intent={intent}
            open={open}
            replacementBlocker={replacementBlocker()}
            onReplaceLegacy={onReplaceLegacy}
            onReplaceVersioned={onReplaceVersioned}
            onReset={trackingOnly ? undefined : onResetTracking}
          />
        ) : opts.loadingOptions ? (
          <p className="font-mono text-[12px] text-mute">{t("loading")}</p>
        ) : opts.optionsError && !options ? (
          <div
            aria-live="polite"
            className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-danger bg-danger-soft px-3 py-2 font-mono text-[12px] text-danger"
            role="alert"
          >
            <p className="m-0">{t(opts.optionsErrorKey || "optionsError")}</p>
            <Button
              isDisabled={busy || pending}
              size="sm"
              type="button"
              variant="secondary"
              onClick={opts.retryPreview}
            >
              <ArrowPathIcon aria-hidden="true" className="size-4" />
              {t("retryOptions")}
            </Button>
          </div>
        ) : options?.competingLaunch && !forceRelaunch ? (
          <p role="status">{t("admission.reason.alreadyReserved")}</p>
        ) : trackingOnly ? (
          <p role="status">{disabledReason ?? t("admission.reason.statusUnavailable")}</p>
        ) : options ? (
          <LaunchDialogOptionsForm
            allowFlowPublication={allowFlowPublication}
            automaticDefault={automaticDefault}
            bindings={bindings}
            branchOptions={branchOptions}
            busy={busy}
            derived={derived}
            error={error}
            hostOptions={hostOptions}
            intent={intent}
            options={options}
            opts={opts}
            pending={pending}
            policy={policy}
            publicationSelection={publicationSelection}
            replacement={replacement}
            scheduleMode={scheduleMode && !options.assignedAgent}
            submit={submit}
            taskId={taskId}
            onAuthorizeFlowPublication={(nextValue) =>
              setAuthorizedPublication(nextValue ? publicationSelection : null)
            }
            onToggleScheduleMode={(nextMode) => {
              if (!nextMode) opts.setOptionsError(false);
              setScheduleMode(nextMode);
            }}
          />
        ) : null}
      </ModalSurface>
    </>
  );
}

function LaunchDialogOptionsForm({
  taskId,
  options,
  opts,
  policy,
  bindings,
  submit,
  intent,
  derived,
  branchOptions,
  hostOptions,
  automaticDefault,
  allowFlowPublication,
  publicationSelection,
  replacement,
  scheduleMode,
  busy,
  pending,
  error,
  onAuthorizeFlowPublication,
  onToggleScheduleMode,
}: {
  taskId: string;
  options: LaunchOptions;
  opts: ReturnType<typeof useLaunchOptions>;
  policy: ReturnType<typeof useLaunchPolicy>;
  bindings: ReturnType<typeof useRunnerBinding>;
  submit: ReturnType<typeof useLaunchSubmit>;
  intent: ReturnType<typeof useTaskLaunchIntent>;
  derived: LaunchDialogDerivedState;
  branchOptions: Array<SelectOption<string>>;
  hostOptions: Array<SelectOption<string>>;
  automaticDefault: boolean;
  allowFlowPublication: boolean;
  publicationSelection: string | null;
  replacement: {
    intentId: string;
    stateVersion: number;
    versioned?: boolean;
  } | null;
  scheduleMode: boolean;
  busy: boolean;
  pending: boolean;
  error: string | null;
  onAuthorizeFlowPublication: (nextValue: boolean) => void;
  onToggleScheduleMode: (nextMode: boolean) => void;
}): ReactElement {
  return (
    <fieldset
      className="flex min-w-0 flex-col gap-4"
      disabled={busy || Boolean(intent.attempt)}
    >
      <LaunchQualificationAndAlerts
        busy={busy}
        hasHostAlternatives={hostOptions.length > 1}
        intent={intent}
        launchVerdict={derived.launchVerdict}
        options={options}
        optionsErrorKey={opts.optionsErrorKey}
        pending={pending}
        previewPending={opts.previewPending}
        replacement={replacement}
        savingBinding={bindings.savingBinding}
        settingsStale={opts.settingsStale}
        unconfigured={
          (options.task.flowId === null && !options.assignedAgent) ||
          options.launchability.reason === "unconfigured"
        }
        waitForSource={derived.waitForSource}
        onRetryPreview={opts.retryPreview}
      />
      <LaunchRunnerSection
        automaticDefault={automaticDefault}
        bindingChoices={bindings.bindingChoices}
        bindingFeedback={bindings.bindingFeedback}
        busy={busy}
        executionHostId={opts.executionHostId}
        flowId={opts.flowId}
        flowOptions={derived.flowOptions}
        flowRunnerDraft={opts.flowRunnerDraft}
        hostOptions={hostOptions}
        loadingHosts={opts.loadingHosts}
        moreHostCursor={opts.moreHostCursor}
        options={options}
        optionsError={opts.optionsError}
        packageVersions={opts.packageVersions}
        pending={pending}
        previewPending={opts.previewPending}
        runnerId={opts.runnerId}
        runnerOptions={derived.runnerOptions}
        runnerSlots={options.runnerSlots ?? options.consensusRunnerSlots ?? []}
        runnerTargetPending={opts.runnerTargetPending}
        savingBinding={bindings.savingBinding}
        scheduleMode={scheduleMode}
        onBindingChoiceChange={bindings.setBindingChoice}
        onCheckRunnerBinding={(slot, choice) =>
          void bindings.checkRunnerBinding(slot, choice)
        }
        onChooseRunnerForLaunch={opts.chooseRunnerForLaunch}
        onClearRunnerDraft={() => {
          opts.setFlowRunnerDraft(null);
          opts.setOptionsError(false);
        }}
        onExecutionHostChange={(value) => {
          opts.setOptionsError(false);
          opts.setExecutionHostId(value === "default" ? undefined : value);
        }}
        onFlowChange={(value) => {
          opts.setOptionsError(false);
          opts.setFlowRunnerDraft(null);
          opts.setFlowId(value);
        }}
        onLoadMoreHosts={() => void opts.loadMoreHosts()}
        onSaveRunnerBinding={(slot, choice) =>
          void bindings.saveRunnerBinding(slot, choice)
        }
      />
      <LaunchPolicySection
        allowFlowPublication={allowFlowPublication}
        branchOptions={branchOptions}
        busy={busy}
        options={options}
        packageVersions={opts.packageVersions}
        packageVersionsOpen={opts.packageVersionsOpen}
        policy={policy}
        publicationSelection={publicationSelection}
        runnerResolutionWarnings={launchRunnerResolutionWarnings(
          options,
          opts.runnerId,
        )}
        setupNotice={opts.setupNotice}
        waitForSource={derived.waitForSource}
        onApplyPackageUpdate={(pkg) => void opts.applyPackageUpdate(pkg)}
        onAuthorizeFlowPublication={onAuthorizeFlowPublication}
        onSelectPackageVersion={(packageInstallId, value) => {
          opts.setOptionsError(false);
          opts.setFlowRunnerDraft(null);
          opts.setPackageVersions((prev) => ({
            ...prev,
            [packageInstallId]: value,
          }));
        }}
        onTogglePackageVersionsOpen={opts.setPackageVersionsOpen}
      />
      <LaunchDialogFooter
        busy={busy}
        createDisabled={derived.createDisabled}
        error={error}
        hasMultipleHosts={hostOptions.length > 1}
        hasRunnerDraft={opts.flowRunnerDraft !== null}
        isAmbiguous={submit.schedulePreview?.isAmbiguous ?? false}
        options={options}
        pending={pending}
        scheduleDisabled={derived.scheduleDisabled}
        scheduleDisambiguation={submit.scheduleDisambiguation}
        scheduleMode={scheduleMode}
        scheduleTimezone={submit.scheduleTimezone}
        scheduledLocalTime={submit.scheduledLocalTime}
        showOverride={derived.showOverride}
        taskId={taskId}
        onDisambiguationChange={submit.setScheduleDisambiguation}
        onLaunch={() => void submit.launch()}
        onLocalTimeChange={submit.setScheduledLocalTime}
        onScheduleLaunch={() => void submit.scheduleLaunch()}
        onTimezoneChange={submit.setScheduleTimezone}
        onToggleScheduleMode={onToggleScheduleMode}
      />
    </fieldset>
  );
}
