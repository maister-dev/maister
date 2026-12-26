"use client";

import type { RunScheduleOverlapPolicy } from "@/lib/db/schema";
import type { ReactElement } from "react";

import { ChevronDownIcon, ChevronRightIcon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";

import { OVERLAP_POLICIES } from "@/components/schedules/automation-modal/automation-schedule-pure";
import { CronScheduleBuilder } from "@/components/schedules/cron-schedule-builder";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";

export function RecurringScheduleFields({
  name,
  onNameChange,
  cronExpr,
  onCronChange,
  timezone,
  onTimezoneChange,
  onDraftInvalidChange,
  advancedOpen,
  onToggleAdvanced,
  overlapPolicy,
  onOverlapPolicyChange,
  runnerId,
  onRunnerIdChange,
  runners,
  taskId,
  loadingLaunchOptions,
  loadingRunners,
  launchOptionsFetchFailed,
  onRetryLaunchOptions,
  enabled,
  onEnabledChange,
  busy,
}: {
  name: string;
  onNameChange: (value: string) => void;
  cronExpr: string;
  onCronChange: (value: string) => void;
  timezone: string;
  onTimezoneChange: (value: string) => void;
  onDraftInvalidChange: (invalid: boolean) => void;
  advancedOpen: boolean;
  onToggleAdvanced: () => void;
  overlapPolicy: RunScheduleOverlapPolicy;
  onOverlapPolicyChange: (policy: RunScheduleOverlapPolicy) => void;
  runnerId: string | null;
  onRunnerIdChange: (runnerId: string | null) => void;
  runners: Array<{ id: string; label: string }>;
  taskId: string;
  loadingLaunchOptions: boolean;
  loadingRunners: boolean;
  launchOptionsFetchFailed: boolean;
  onRetryLaunchOptions: () => void;
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
  busy: boolean;
}): ReactElement {
  const t = useTranslations("scheduleBuilder");
  const tSchedules = useTranslations("projectSchedules");

  return (
    <>
      <TextField
        description={t("modal.nameHint")}
        disabled={busy}
        label={t("modal.nameLabel")}
        maxLength={120}
        placeholder={t("modal.namePlaceholder")}
        spellCheck={false}
        testId="automation-name-input"
        value={name}
        onChange={onNameChange}
      />

      <CronScheduleBuilder
        showTimezone
        cronExpr={cronExpr}
        disabled={busy}
        timezone={timezone}
        variant="full"
        onCronChange={onCronChange}
        onDraftInvalidChange={onDraftInvalidChange}
        onTimezoneChange={onTimezoneChange}
      />

      <div className="rounded-[10px] border border-line bg-ivory/60">
        <Button
          fullWidth
          aria-expanded={advancedOpen}
          className="h-auto min-h-0 justify-between rounded-[10px] px-3 py-2 text-left text-[12px] font-medium text-ink-2 hover:text-ink"
          data-testid="automation-advanced-toggle"
          disabled={busy}
          size="sm"
          type="button"
          variant="ghost"
          onClick={onToggleAdvanced}
        >
          <span className="flex items-center gap-1.5">
            {advancedOpen ? (
              <ChevronDownIcon aria-hidden="true" className="h-3.5 w-3.5" />
            ) : (
              <ChevronRightIcon aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            {t("modal.advancedToggle")}
          </span>
        </Button>

        {advancedOpen ? (
          <div className="flex flex-col gap-3 border-t border-line px-3 py-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <SelectField
                  disabled={busy}
                  label={t("modal.overlapLabel")}
                  options={OVERLAP_POLICIES.map((policy) => ({
                    label: tSchedules(`overlap.${policy}`),
                    value: policy,
                  }))}
                  value={overlapPolicy}
                  onChange={(nextValue) =>
                    onOverlapPolicyChange(nextValue as RunScheduleOverlapPolicy)
                  }
                />
                <span className="font-mono text-[10px] text-mute">
                  {tSchedules(`modal.overlapHint.${overlapPolicy}`)}
                </span>
              </div>

              <div className="flex flex-col gap-1">
                <SelectField
                  disabled={busy}
                  label={t("modal.runnerLabel")}
                  options={[
                    { label: t("modal.runnerDefault"), value: "" },
                    ...runners.map((runner) => ({
                      label: runner.label,
                      value: runner.id,
                    })),
                  ]}
                  value={runnerId ?? ""}
                  onChange={(nextValue) => onRunnerIdChange(nextValue || null)}
                />
                {(taskId && loadingLaunchOptions) || loadingRunners ? (
                  <span
                    className="font-mono text-[10px] text-mute"
                    role="status"
                  >
                    {t("modal.loadingRunners")}
                  </span>
                ) : taskId && launchOptionsFetchFailed ? (
                  <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-attention">
                    <span>{t("modal.runnerOptionsLoadFailed")}</span>
                    <Button
                      size="sm"
                      type="button"
                      variant="ghost"
                      onClick={onRetryLaunchOptions}
                    >
                      {t("modal.retryLaunchOptions")}
                    </Button>
                  </div>
                ) : null}
              </div>
            </div>

            <CheckboxField
              disabled={busy}
              isSelected={enabled}
              onChange={onEnabledChange}
            >
              {t("modal.enabledLabel")}
            </CheckboxField>
          </div>
        ) : null}
      </div>
    </>
  );
}
