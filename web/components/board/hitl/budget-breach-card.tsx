import type { HitlDecisionControlsLabels } from "@/components/board/hitl/hitl-decision-labels";
import type { BudgetBreachView } from "@/components/board/hitl/hitl-schema-views";
import type {
  BudgetBreachAvailableOption,
  BudgetBreachClaimStage,
  BudgetBreachParkMode,
  BudgetBreachProgressDto,
} from "@/lib/runs/budget-breach-fork";
import type { ReactElement } from "react";

import {
  ArchiveBoxIcon,
  ArrowPathIcon,
  ArrowUturnRightIcon,
  ExclamationTriangleIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";

import { fillStringTemplate } from "@/components/board/hitl/hitl-schema-views";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { TextField } from "@/components/ui/text-field";

function optionById(
  options: BudgetBreachAvailableOption[] | undefined,
  optionId: string,
): BudgetBreachAvailableOption | null {
  return options?.find((option) => option.optionId === optionId) ?? null;
}

function budgetObservationText(
  observation: { limit: number | null; spent: number | null },
  noDataLabel: string,
): string {
  if (observation.limit === null || observation.spent === null) {
    return noDataLabel;
  }

  return `${observation.spent} / ${observation.limit}`;
}

function BudgetProgressBlock({
  progress,
  labels,
}: {
  progress: BudgetBreachProgressDto;
  labels: HitlDecisionControlsLabels;
}): ReactElement {
  const noData = labels.budgetProgressNoData ?? "No data";

  return (
    <div
      className="grid gap-2 rounded-[8px] border border-line bg-paper px-3 py-2"
      data-testid="budget-progress"
    >
      <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
        {labels.budgetProgressLabel ?? "Progress"}
      </p>
      <div className="grid grid-cols-1 gap-2 text-[11.5px] text-ink-2 sm:grid-cols-2">
        <span className="font-mono">
          {labels.budgetProgressBudget ?? "Budget"}:{" "}
          {budgetObservationText(
            progress.budgetByDimension[progress.breach.dimension],
            noData,
          )}{" "}
          (+{progress.breach.overshootPct}%)
        </span>
        <span className="font-mono">
          {labels.budgetProgressNodes ?? "Nodes"}:{" "}
          {progress.nodes.completed === null || progress.nodes.total === null
            ? noData
            : `${progress.nodes.completed} / ${progress.nodes.total}`}
        </span>
        <span className="font-mono">
          {labels.budgetProgressDiff ?? "Diff"}:{" "}
          {progress.diff === null
            ? noData
            : `${progress.diff.filesChanged} files, +${progress.diff.insertions} / -${progress.diff.deletions}`}
        </span>
        <span className="font-mono">
          {labels.budgetProgressGates ?? "Gates"}:{" "}
          {`${progress.gates.satisfied} satisfied, ${progress.gates.failed} failed, ${progress.gates.open} open`}
        </span>
        <span className="font-mono">
          {labels.budgetProgressWallclock ?? "Wall-clock"}:{" "}
          {progress.wallclockMinutes === null
            ? noData
            : `${progress.wallclockMinutes}m`}
        </span>
        <span className="font-mono">
          {labels.budgetProgressResumes ?? "Resumes"}: {progress.resumeCount}
        </span>
      </div>
    </div>
  );
}

export function BudgetBreachCard({
  budgetBreach,
  claimStage,
  budgetProgress,
  availableOptions,
  budgetCeiling,
  budgetParkMode,
  budgetBranchName,
  budgetDropWorkspace,
  disabled,
  labels,
  onBudgetCeilingChange,
  onBudgetRaise,
  onBudgetRestart,
  onBudgetParkModeChange,
  onBudgetBranchNameChange,
  onBudgetPark,
  onBudgetDropWorkspaceChange,
  onBudgetAbandon,
  onOption,
}: {
  budgetBreach: BudgetBreachView;
  claimStage?: BudgetBreachClaimStage | null;
  budgetProgress?: BudgetBreachProgressDto | null;
  availableOptions?: BudgetBreachAvailableOption[];
  budgetCeiling?: string;
  budgetParkMode?: BudgetBreachParkMode;
  budgetBranchName?: string;
  budgetDropWorkspace?: boolean;
  disabled: boolean;
  labels: HitlDecisionControlsLabels;
  onBudgetCeilingChange?: (v: string) => void;
  onBudgetRaise?: () => void;
  onBudgetRestart?: () => void;
  onBudgetParkModeChange?: (v: BudgetBreachParkMode) => void;
  onBudgetBranchNameChange?: (v: string) => void;
  onBudgetPark?: () => void;
  onBudgetDropWorkspaceChange?: (v: boolean) => void;
  onBudgetAbandon?: () => void;
  onOption: (optionId: string) => void;
}): ReactElement {
  const budgetRaiseOption = optionById(availableOptions, "raise");
  const budgetRestartOption = optionById(availableOptions, "restart");
  const budgetParkOption = optionById(availableOptions, "park");
  const budgetAbandonOption = optionById(availableOptions, "abandon");
  const selectedParkMode = budgetParkMode ?? "snapshot";

  return (
    <div className="flex flex-col gap-3" data-testid="budget-breach-card">
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-amber">
          {labels.budgetBreachTitle ?? "Budget breach"}
        </p>
        {claimStage ? (
          <span
            className="rounded-full border border-line bg-ivory px-2 py-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.04em] text-mute"
            data-testid="budget-claim-stage"
          >
            {fillStringTemplate(labels.budgetClaimStage ?? "$stage", {
              $stage:
                labels[
                  `budgetClaimStage.${claimStage}` as keyof HitlDecisionControlsLabels
                ] ?? claimStage,
            })}
          </span>
        ) : null}
      </div>
      <p
        className="rounded-[8px] border border-amber-line bg-amber-soft px-3 py-2 text-[12.5px] leading-[1.5] text-ink-2"
        data-testid="budget-breach-summary"
      >
        {fillStringTemplate(
          labels.budgetBreachSummary ??
            "$scope $meter reached $current of $limit.",
          {
            $scope:
              labels[
                `budgetScope.${budgetBreach.scope}` as keyof HitlDecisionControlsLabels
              ] ?? budgetBreach.scope,
            $meter:
              labels[
                `budgetMeter.${budgetBreach.meter}` as keyof HitlDecisionControlsLabels
              ] ?? budgetBreach.meter,
            $current: String(budgetBreach.current),
            $limit: String(budgetBreach.limit),
          },
        )}
      </p>
      {budgetProgress ? (
        <BudgetProgressBlock labels={labels} progress={budgetProgress} />
      ) : null}
      {budgetRaiseOption ? (
        <div className="flex flex-col gap-1.5">
          <TextField
            className="w-40"
            disabled={disabled}
            id="hitl-budget-ceiling"
            inputMode="numeric"
            label={labels.budgetNewCeiling ?? "New ceiling"}
            testId="budget-breach-ceiling"
            type="text"
            value={budgetCeiling ?? ""}
            onChange={onBudgetCeilingChange}
          />
        </div>
      ) : null}
      {budgetParkOption ? (
        <div className="flex flex-col gap-2 rounded-[8px] border border-line bg-paper px-3 py-2">
          <div className="flex flex-wrap gap-1.5">
            {budgetParkOption.modes.includes("snapshot") ? (
              <Button
                aria-pressed={selectedParkMode === "snapshot"}
                data-testid="budget-park-mode-snapshot"
                disabled={disabled}
                size="sm"
                type="button"
                variant={
                  selectedParkMode === "snapshot" ? "primary" : "secondary"
                }
                onClick={() => onBudgetParkModeChange?.("snapshot")}
              >
                {labels.budgetParkModeSnapshot ?? "Snapshot"}
              </Button>
            ) : null}
            {budgetParkOption.modes.includes("export") ? (
              <Button
                aria-pressed={selectedParkMode === "export"}
                data-testid="budget-park-mode-export"
                disabled={disabled}
                size="sm"
                type="button"
                variant={
                  selectedParkMode === "export" ? "primary" : "secondary"
                }
                onClick={() => onBudgetParkModeChange?.("export")}
              >
                {labels.budgetParkModeExport ?? "Export branch"}
              </Button>
            ) : null}
          </div>
          {selectedParkMode === "export" ? (
            <TextField
              disabled={disabled}
              label={labels.budgetParkBranchName ?? "Branch name"}
              placeholder={
                labels.budgetParkBranchPlaceholder ?? "maister/budget-parked"
              }
              testId="budget-park-branch"
              type="text"
              value={budgetBranchName ?? ""}
              onChange={onBudgetBranchNameChange}
            />
          ) : null}
        </div>
      ) : null}
      {budgetAbandonOption?.dropAllowed ? (
        <CheckboxField
          disabled={disabled}
          isSelected={budgetDropWorkspace === true}
          testId="budget-drop-workspace"
          onChange={onBudgetDropWorkspaceChange}
        >
          {labels.budgetDropWorkspace ?? "Drop workspace now"}
        </CheckboxField>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {budgetRaiseOption ? (
          <Button
            data-testid="budget-breach-raise"
            disabled={disabled}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => onBudgetRaise?.()}
          >
            <ArrowUturnRightIcon className="h-3.5 w-3.5" />
            {labels.budgetRaiseResume ?? budgetRaiseOption.label}
          </Button>
        ) : null}
        {budgetRestartOption ? (
          <Button
            data-testid="budget-breach-restart"
            disabled={disabled}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => onBudgetRestart?.()}
          >
            <ArrowPathIcon className="h-3.5 w-3.5" />
            {labels.budgetRestart ?? budgetRestartOption.label}
          </Button>
        ) : null}
        {budgetParkOption ? (
          <Button
            data-testid="budget-breach-park"
            disabled={disabled}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => onBudgetPark?.()}
          >
            <ArchiveBoxIcon className="h-3.5 w-3.5" />
            {labels.budgetPark ?? budgetParkOption.label}
          </Button>
        ) : null}
        {budgetAbandonOption ? (
          <Button
            data-testid="budget-breach-abandon"
            disabled={disabled}
            size="sm"
            type="button"
            variant="danger-soft"
            onClick={() => {
              if (onBudgetAbandon) onBudgetAbandon();
              else onOption("abandon");
            }}
          >
            {budgetDropWorkspace ? (
              <TrashIcon className="h-3.5 w-3.5" />
            ) : (
              <ExclamationTriangleIcon className="h-3.5 w-3.5" />
            )}
            {labels.budgetAbandon ?? budgetAbandonOption.label}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
