"use client";

import type { AutomationScheduleModalProps } from "@/components/schedules/automation-modal/automation-schedule-pure";
import type { ReactElement } from "react";

import { useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";

import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import {
  AutomationModalFooter,
  AutomationModalHeaderFields,
} from "@/components/schedules/automation-modal/automation-modal-fields";
import { OneTimeScheduleSection } from "@/components/schedules/automation-modal/one-time-schedule-section";
import { RecurringScheduleFields } from "@/components/schedules/automation-modal/recurring-schedule-fields";
import { useAutomationScheduleDraft } from "@/components/schedules/automation-modal/use-automation-schedule-draft";
import { useAutomationScheduleSubmit } from "@/components/schedules/automation-modal/use-automation-schedule-submit";
import { useOneTimeSchedulePreflight } from "@/components/schedules/automation-modal/use-one-time-schedule-preflight";
import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";
import { ModalSurface } from "@/components/ui/modal";

export {
  buildSchedulePatch,
  evaluateOneTimeLaunchOptions,
  type AdminRecurringScheduleTarget,
  type AutomationScheduleMode,
  type AutomationScheduleModalProps,
  type OneTimeLaunchEditSeed,
  type OneTimePreflightResult,
  type ScheduleDraft,
  type SchedulePatch,
  type ScheduleTaskOption,
} from "@/components/schedules/automation-modal/automation-schedule-pure";

export function AutomationScheduleModal({
  slug,
  tasks,
  initialMode = "recurring",
  canLaunchRun = true,
  editingRecurring = null,
  editingOneTime = null,
  lockRecurringMode = false,
  adminRecurringTarget,
  loadingTasks = false,
  loadingRunners = false,
  tasksLoadFailed = false,
  renderHeaderSlot,
  onClose,
  onSaved,
}: AutomationScheduleModalProps): ReactElement {
  const t = useTranslations("scheduleBuilder");
  const tSchedules = useTranslations("projectSchedules");
  const tApiErrors = useTranslations("apiErrors");
  const formId = useId();
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const draft = useAutomationScheduleDraft({
    tasks,
    initialMode,
    canLaunchRun,
    editingRecurring,
    editingOneTime,
    lockRecurringMode,
    adminRecurringTarget,
  });

  const preflight = useOneTimeSchedulePreflight({
    slug,
    taskId: draft.taskId,
    mode: draft.mode,
    isCreate: draft.isCreate,
    isEditOneTime: draft.isEditOneTime,
    runnerId: draft.runnerId,
    adminRecurringTarget,
    onStaleRefreshState: draft.applyStaleRefreshState,
  });

  const submit = useAutomationScheduleSubmit({
    slug,
    mode: draft.mode,
    isCreate: draft.isCreate,
    taskId: draft.taskId,
    name: draft.name,
    cronExpr: draft.cronExpr,
    timezone: draft.timezone,
    overlapPolicy: draft.overlapPolicy,
    runnerId: draft.runnerId,
    enabled: draft.enabled,
    scheduledLocalTime: draft.scheduledLocalTime,
    disambiguation: draft.disambiguation,
    isAmbiguous: draft.isAmbiguous,
    oneTimeRevision: draft.oneTimeRevision,
    oneTimeEtag: draft.oneTimeEtag,
    oneTimeLaunchRequest: draft.oneTimeLaunchRequest,
    launchOptions: preflight.launchOptions,
    editingRecurring,
    editingOneTime,
    adminRecurringTarget,
    refreshStaleOneTime: preflight.refreshStaleOneTime,
    translateBuilder: (key, values) => t(key, values),
    translateSchedules: (key) => tSchedules(key),
    translateApiError: (key) => tApiErrors(key),
    onSaved,
    onClose,
  });

  useEffect(() => {
    scheduleUiDebug("automation-modal", "open", {
      mode: draft.resolvedInitialMode,
      isCreate: draft.isCreate,
      slug,
      entityId: editingRecurring?.id ?? editingOneTime?.id,
    });
  }, [
    draft.isCreate,
    draft.resolvedInitialMode,
    editingOneTime?.id,
    editingRecurring?.id,
    slug,
  ]);

  const adminProjectId = adminRecurringTarget?.projectId;
  const [prevAdminProjectId, setPrevAdminProjectId] = useState(adminProjectId);

  if (draft.isCreate && adminProjectId !== prevAdminProjectId) {
    setPrevAdminProjectId(adminProjectId);
    if (adminProjectId !== undefined) submit.setError(null);
  }

  const submitBlockedByValidation = draft.isSubmitBlocked(
    submit.busy,
    preflight.launchOptionsReadyForTask,
    preflight.oneTimePreflight === null || preflight.oneTimePreflight.ready,
  );
  const handleClose = (): void => {
    if (draft.staleRefreshOccurred) onSaved();
    onClose();
  };
  const title = draft.isEditRecurring
    ? t("modal.editRecurringTitle")
    : draft.isEditOneTime
      ? t("modal.editOneTimeTitle")
      : t("modal.createTitle");
  const subtitle = editingRecurring
    ? editingRecurring.name
    : editingOneTime
      ? editingOneTime.taskLabel
      : undefined;
  const submitLabel = submit.busy
    ? t("modal.submitting")
    : !draft.isCreate
      ? t("modal.submitSave")
      : draft.mode === "one_time"
        ? t("modal.submitCreateOneTime")
        : t("modal.submitCreateRecurring");

  return (
    <>
      <ModalSurface
        isOpen
        busy={submit.busy}
        closeLabel={t("modal.closeLabel")}
        footer={
          <AutomationModalFooter
            busy={submit.busy}
            formId={formId}
            isEditRecurring={draft.isEditRecurring}
            submitDisabled={submitBlockedByValidation}
            submitLabel={submitLabel}
            onClose={handleClose}
            onDeleteRequest={() => {
              submit.setDeleteError(null);
              setConfirmingDelete(true);
            }}
          />
        }
        size="lg"
        subtitle={subtitle}
        title={title}
        onClose={handleClose}
      >
        <form
          noValidate
          className="flex flex-col gap-4"
          id={formId}
          onSubmit={(e) => {
            e.preventDefault();
            if (!submitBlockedByValidation) void submit.handleSave();
          }}
        >
          <AutomationModalHeaderFields
            busy={submit.busy}
            canLaunchRun={canLaunchRun}
            isCreate={draft.isCreate}
            loadingTasks={loadingTasks}
            lockRecurringMode={lockRecurringMode}
            lockedTaskOption={draft.lockedTaskOption}
            mode={draft.mode}
            renderHeaderSlot={renderHeaderSlot}
            schedulableTasks={draft.schedulableTasks}
            taskId={draft.taskId}
            tasksLoadFailed={tasksLoadFailed}
            onModeSwitch={(nextMode) => {
              if (submit.busy || !draft.isCreate || lockRecurringMode) return;
              if (nextMode === "one_time" && !canLaunchRun) return;
              submit.setError(null);
              draft.setCronDraftInvalid(false);
              draft.setMode(nextMode);
              scheduleUiDebug("automation-modal", "modeSwitch", {
                mode: nextMode,
                isCreate: draft.isCreate,
                slug,
                taskId: draft.taskId,
              });
            }}
            onSelectTask={(nextTaskId) => {
              draft.setTaskId(nextTaskId);
              draft.setRunnerId(null);
              submit.setError(null);
            }}
          />

          {draft.mode === "recurring" ? (
            <RecurringScheduleFields
              advancedOpen={draft.advancedOpen}
              busy={submit.busy}
              cronExpr={draft.cronExpr}
              enabled={draft.enabled}
              launchOptionsFetchFailed={preflight.launchOptionsFetchFailed}
              loadingLaunchOptions={preflight.loadingLaunchOptions}
              loadingRunners={loadingRunners}
              name={draft.name}
              overlapPolicy={draft.overlapPolicy}
              runnerId={draft.runnerId}
              runners={preflight.runners}
              taskId={draft.taskId}
              timezone={draft.timezone}
              onCronChange={draft.setCronExpr}
              onDraftInvalidChange={draft.setCronDraftInvalid}
              onEnabledChange={draft.setEnabled}
              onNameChange={draft.setName}
              onOverlapPolicyChange={draft.setOverlapPolicy}
              onRetryLaunchOptions={preflight.retryLaunchOptions}
              onRunnerIdChange={draft.setRunnerId}
              onTimezoneChange={draft.setTimezone}
              onToggleAdvanced={() => draft.setAdvancedOpen((open) => !open)}
            />
          ) : (
            <OneTimeScheduleSection
              busy={submit.busy}
              disambiguation={draft.disambiguation}
              isCreate={draft.isCreate}
              loadingLaunchOptions={preflight.loadingLaunchOptions}
              oneTimePreflight={preflight.oneTimePreflight}
              oneTimeTerminal={draft.oneTimeTerminal}
              scheduledLocalTime={draft.scheduledLocalTime}
              taskId={draft.taskId}
              timezone={draft.timezone}
              onDisambiguationChange={draft.setDisambiguation}
              onLocalTimeChange={draft.setScheduledLocalTime}
              onRetryLaunchOptions={preflight.retryLaunchOptions}
              onTimezoneChange={draft.setTimezone}
            />
          )}

          {submit.error ? (
            <div
              aria-live="assertive"
              className="rounded-lg border border-danger bg-danger-soft px-3 py-2 font-mono text-[11px] font-semibold text-danger"
              role="alert"
            >
              {submit.error}
            </div>
          ) : null}
        </form>
      </ModalSurface>

      {confirmingDelete && draft.isEditRecurring ? (
        <ConfirmDeleteDialog
          body={tSchedules("modal.deleteConfirm")}
          busy={submit.busy}
          cancelLabel={tSchedules("modal.deleteConfirmNo")}
          confirmLabel={tSchedules("modal.deleteConfirmYes")}
          error={submit.deleteError}
          testId="run-schedule-delete-confirm"
          title={tSchedules("modal.delete")}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={() => void submit.removeRecurring()}
        />
      ) : null}
    </>
  );
}
