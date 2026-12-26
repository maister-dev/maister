"use client";

import type {
  AutomationScheduleMode,
  ScheduleTaskOption,
} from "@/components/schedules/automation-modal/automation-schedule-pure";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { Tabs } from "@/components/navigation/tabs";
import { KNOWN_TASK_STATUS_KEYS } from "@/components/schedules/cron-summary-text";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";

export function AutomationModalFooter({
  isEditRecurring,
  busy,
  formId,
  submitLabel,
  submitDisabled,
  onDeleteRequest,
  onClose,
}: {
  isEditRecurring: boolean;
  busy: boolean;
  formId: string;
  submitLabel: string;
  submitDisabled: boolean;
  onDeleteRequest: () => void;
  onClose: () => void;
}): ReactElement {
  const t = useTranslations("scheduleBuilder");
  const tSchedules = useTranslations("projectSchedules");

  return (
    <div className="flex w-full items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        {isEditRecurring ? (
          <Button
            data-testid="automation-delete-trigger"
            disabled={busy}
            type="button"
            variant="danger-soft"
            onClick={onDeleteRequest}
          >
            {t("modal.deleteAction")}
          </Button>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        <Button disabled={busy} type="button" onClick={onClose}>
          {tSchedules("modal.cancel")}
        </Button>
        <Button
          data-testid="automation-submit"
          disabled={submitDisabled}
          form={formId}
          type="submit"
          variant="primary"
        >
          {submitLabel}
        </Button>
      </div>
    </div>
  );
}

export function AutomationModalHeaderFields({
  isCreate,
  lockRecurringMode,
  mode,
  canLaunchRun,
  busy,
  onModeSwitch,
  renderHeaderSlot,
  schedulableTasks,
  loadingTasks,
  tasksLoadFailed,
  taskId,
  onSelectTask,
  lockedTaskOption,
}: {
  isCreate: boolean;
  lockRecurringMode: boolean;
  mode: AutomationScheduleMode;
  canLaunchRun: boolean;
  busy: boolean;
  onModeSwitch: (nextMode: AutomationScheduleMode) => void;
  renderHeaderSlot?: (ctx: { busy: boolean }) => ReactElement | null;
  schedulableTasks: ScheduleTaskOption[];
  loadingTasks: boolean;
  tasksLoadFailed: boolean;
  taskId: string;
  onSelectTask: (nextTaskId: string) => void;
  lockedTaskOption: { label: string; value: string } | null;
}): ReactElement {
  const t = useTranslations("scheduleBuilder");

  return (
    <>
      {isCreate && !lockRecurringMode ? (
        <div className="flex flex-col gap-1.5">
          <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
            {t("modal.modeLabel")}
          </span>
          <Tabs
            activeKey={mode}
            ariaLabel={t("modal.modeLabel")}
            disabled={busy}
            items={[
              {
                key: "one_time",
                label: t("modal.modeOneTime"),
                disabled: !canLaunchRun,
                testId: "automation-mode-one-time",
              },
              {
                key: "recurring",
                label: t("modal.modeRecurring"),
                testId: "automation-mode-recurring",
              },
            ]}
            layout="fill"
            mode="radio"
            size="sm"
            tone="sans"
            onSelect={(nextKey) =>
              onModeSwitch(nextKey as AutomationScheduleMode)
            }
          />
          {!canLaunchRun ? (
            <p
              className="text-[11.5px] text-mute"
              data-testid="one-time-disabled-reason"
            >
              {t("modal.oneTimeDisabledReason")}
            </p>
          ) : null}
        </div>
      ) : null}

      {renderHeaderSlot ? renderHeaderSlot({ busy }) : null}

      {isCreate &&
      schedulableTasks.length === 0 &&
      (loadingTasks || tasksLoadFailed) ? null : (
        <div className="flex flex-col gap-1.5">
          {isCreate ? (
            schedulableTasks.length > 0 ? (
              <SelectField
                disabled={busy}
                label={t("modal.taskLabel")}
                options={[
                  { label: t("modal.taskPlaceholder"), value: "" },
                  ...schedulableTasks.map((task) => {
                    const statusLabel = KNOWN_TASK_STATUS_KEYS.has(task.status)
                      ? t(`events.taskStatuses.${task.status}`)
                      : task.status;

                    return {
                      label: `${task.title} (${statusLabel})`,
                      value: task.id,
                    };
                  }),
                ]}
                value={taskId}
                onChange={onSelectTask}
              />
            ) : (
              <p className="rounded-lg border border-line bg-ivory px-3 py-2 text-[12px] text-mute">
                {t("modal.noTasksAvailable")}
              </p>
            )
          ) : lockedTaskOption ? (
            <SelectField
              disabled
              label={t("modal.taskLabel")}
              options={[lockedTaskOption]}
              value={lockedTaskOption.value}
            />
          ) : null}
        </div>
      )}
    </>
  );
}
