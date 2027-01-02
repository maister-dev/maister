"use client";

import type {
  AttachedAgentRow,
  AutoApplyMode,
  OnBudgetBreachMode,
} from "@/components/board/panels/agents-attach-panel";
import type { AgentTaskParticipation } from "@/lib/tasks/execution-witness-types";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";
import { TextareaField, TextField } from "@/components/ui/text-field";
import {
  AGENT_ROUTE_WHEN_MAX_CHARS,
  resolveEffectiveRouteWhen,
} from "@/lib/agents/definition";

export function AttachTaskParticipationSection({
  row,
  runners,
  attachAgentId,
  busy,
  enabled,
  taskParticipation,
  routeWhenOverrideInput,
  routeWhenInvalid,
  flowBacked,
  reportOnly,
  maxConcurrentRunsInput,
  parsedMaxConcurrentRuns,
  runnerOverrideId,
  branchBase,
  autoApply,
  onBudgetBreach,
  onEnabledChange,
  onTaskParticipationChange,
  onRouteWhenChange,
  onMaxConcurrentRunsChange,
  onRunnerOverrideChange,
  onBranchBaseChange,
  onAutoApplyChange,
  onBudgetBreachChange,
}: {
  row: AttachedAgentRow;
  runners: Array<{ id: string; label: string }>;
  attachAgentId?: string;
  busy: boolean;
  enabled: boolean;
  taskParticipation: AgentTaskParticipation;
  routeWhenOverrideInput: string;
  routeWhenInvalid: boolean;
  flowBacked: boolean;
  reportOnly: boolean;
  maxConcurrentRunsInput: string;
  parsedMaxConcurrentRuns: number | null | "invalid";
  runnerOverrideId: string;
  branchBase: string;
  autoApply: "" | AutoApplyMode;
  onBudgetBreach: "" | OnBudgetBreachMode;
  onEnabledChange: (next: boolean) => void;
  onTaskParticipationChange: (next: AgentTaskParticipation) => void;
  onRouteWhenChange: (next: string) => void;
  onMaxConcurrentRunsChange: (next: string) => void;
  onRunnerOverrideChange: (next: string) => void;
  onBranchBaseChange: (next: string) => void;
  onAutoApplyChange: (next: "" | AutoApplyMode) => void;
  onBudgetBreachChange: (next: "" | OnBudgetBreachMode) => void;
}): ReactElement {
  const t = useTranslations("agentsAttach");
  const rec = row.agent.recommended;
  const trimmedRouteWhen = routeWhenOverrideInput.trim();
  const effectiveRoutePreview = resolveEffectiveRouteWhen({
    definitionRouteWhen: row.definitionRouteWhen ?? null,
    linkRouteWhenOverride:
      trimmedRouteWhen.length > 0 ? routeWhenOverrideInput : null,
  });
  const packagePinLabel = row.packageVersionLabel
    ? `${row.agent.packageName}@${row.packageVersionLabel}`
    : row.agent.packageName;
  const canParticipateInTasks = row.taskAssignment?.canParticipate ?? true;
  const participationBlockers = row.taskAssignment?.blockers ?? [];

  // The inherit option names what an unset field resolves to (the agent
  // `recommended`), so leaving it untouched is an informed choice.
  const recommendedRunner = rec?.runner
    ? (runners.find((runner) => runner.id === rec.runner)?.label ?? rec.runner)
    : null;
  const runnerInheritLabel = recommendedRunner
    ? t("runnerInherit", { runner: recommendedRunner })
    : t("runnerNone");
  const runnerOptions =
    runnerOverrideId !== "" &&
    !runners.some((runner) => runner.id === runnerOverrideId)
      ? [
          { value: "", label: runnerInheritLabel },
          ...runners.map((runner) => ({
            value: runner.id,
            label: runner.label,
          })),
          {
            value: runnerOverrideId,
            label: `${runnerOverrideId} · ${t("blockerReason_runner_unavailable")}`,
          },
        ]
      : [
          { value: "", label: runnerInheritLabel },
          ...runners.map((runner) => ({
            value: runner.id,
            label: runner.label,
          })),
        ];
  const autoApplyLabels: Record<AutoApplyMode, string> = {
    off: t("autoApplyOff"),
    permissions: t("autoApplyPermissions"),
    full: t("autoApplyFull"),
  };
  const budgetLabels: Record<OnBudgetBreachMode, string> = {
    escalate: t("budgetEscalate"),
    terminate: t("budgetTerminate"),
    terminate_restorable: t("budgetTerminateRestorable"),
  };
  const autoApplyInheritLabel = rec?.executionPolicy?.autoApply
    ? `${t("autoApplyInherit")} (${autoApplyLabels[rec.executionPolicy.autoApply]})`
    : t("autoApplyInherit");
  const budgetInheritLabel = rec?.executionPolicy?.onBudgetBreach
    ? `${t("budgetInherit")} (${budgetLabels[rec.executionPolicy.onBudgetBreach]})`
    : t("budgetInherit");

  return (
    <details
      open
      className="group/section rounded-lg border border-line-soft p-3"
    >
      <summary className="cursor-pointer text-sm font-semibold text-ink">
        {t("generalRouting")}
      </summary>
      <div className="mt-3 space-y-4">
        <CheckboxField
          disabled={busy}
          isSelected={enabled}
          onChange={onEnabledChange}
        >
          {t("linkEnabled")}
        </CheckboxField>
        {!attachAgentId ? (
          <div
            className="flex flex-col gap-1"
            data-testid="agent-task-participation-control"
          >
            <SelectField
              disabled={
                busy || (!canParticipateInTasks && taskParticipation === "off")
              }
              label={t("taskParticipationLabel")}
              options={[
                { value: "off", label: t("taskParticipationOff") },
                {
                  value: "manual",
                  label: t("taskParticipationManual"),
                  disabled: !canParticipateInTasks || !enabled,
                },
                {
                  value: "automatic",
                  label: t("taskParticipationAutomatic"),
                  disabled: !canParticipateInTasks || !enabled,
                },
              ]}
              size="sm"
              value={taskParticipation}
              onChange={(nextValue) =>
                onTaskParticipationChange(nextValue as AgentTaskParticipation)
              }
            />
            {taskParticipation === "automatic" ? (
              <p className="m-0 font-mono text-[11px] text-mute">
                {t("taskParticipationAutomaticHint")}
              </p>
            ) : null}
            {!enabled && canParticipateInTasks ? (
              <p
                className="m-0 font-mono text-[11px] text-attention"
                data-testid="agent-task-participation-inert"
              >
                {t("taskParticipationDisabledHint")}
              </p>
            ) : null}
            {!canParticipateInTasks && participationBlockers.length > 0 ? (
              <p className="m-0 font-mono text-[11px] text-mute">
                {t("taskParticipationIneligible", {
                  blockers: participationBlockers
                    .map((blocker) => t(`blockerReason_${blocker}`))
                    .join(", "),
                })}
              </p>
            ) : null}
          </div>
        ) : null}
        {!attachAgentId ? (
          <div
            className="flex flex-col gap-1.5"
            data-testid="agent-route-when-override-control"
          >
            <TextareaField
              disabled={busy}
              errorMessage={
                routeWhenInvalid ? t("routeWhenInvalid") : undefined
              }
              isInvalid={routeWhenInvalid}
              label={t("routeWhenLabel")}
              maxLength={AGENT_ROUTE_WHEN_MAX_CHARS}
              placeholder={row.definitionRouteWhen ?? t("routeWhenPlaceholder")}
              size="sm"
              testId="agent-route-when-override-input"
              value={routeWhenOverrideInput}
              onChange={onRouteWhenChange}
            />
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-mute">
              <span data-testid="agent-route-when-source">
                {effectiveRoutePreview.source === "project_override"
                  ? t("routeWhenSourceOverride", { pin: packagePinLabel })
                  : effectiveRoutePreview.source === "definition"
                    ? t("routeWhenSourceDefinition", { pin: packagePinLabel })
                    : t("routeWhenSourceNone", { pin: packagePinLabel })}
              </span>
              {routeWhenOverrideInput.length > 0 ? (
                <Button
                  data-testid="agent-route-when-restore-btn"
                  disabled={busy}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => onRouteWhenChange("")}
                >
                  {t("routeWhenRestore")}
                </Button>
              ) : null}
            </div>
            <p className="m-0 text-[11px] text-mute">{t("routeWhenHint")}</p>
          </div>
        ) : null}
        {flowBacked ? (
          <p className="m-0 text-xs text-mute">{t("flowPoolHint")}</p>
        ) : (
          <div
            className="flex flex-col gap-1"
            data-testid="agent-max-concurrent-runs-control"
          >
            <TextField
              disabled={busy}
              errorMessage={
                parsedMaxConcurrentRuns === "invalid"
                  ? t("maxConcurrentRunsInvalid")
                  : undefined
              }
              inputMode="numeric"
              isInvalid={parsedMaxConcurrentRuns === "invalid"}
              label={t("maxConcurrentRunsLabel")}
              placeholder={t("maxConcurrentRunsPlaceholder")}
              size="sm"
              value={maxConcurrentRunsInput}
              onChange={onMaxConcurrentRunsChange}
            />
            <p className="m-0 text-[11px] text-mute">
              {t("maxConcurrentRunsHint")}
            </p>
          </div>
        )}
        <SelectField
          disabled={busy}
          label={t("runnerOverride")}
          options={runnerOptions}
          size="sm"
          testId="agent-runner-override"
          value={runnerOverrideId}
          onChange={onRunnerOverrideChange}
        />
        {!reportOnly ||
        (row.agent.workspace === "repo_read" && !row.agent.workspaceRef) ? (
          <TextField
            disabled={busy}
            label={t("branchBase")}
            placeholder={rec?.branchBase ?? t("branchBaseInherit")}
            size="sm"
            testId="agent-branch-base"
            value={branchBase}
            onChange={onBranchBaseChange}
          />
        ) : null}
        <SelectField
          disabled={busy}
          label={t("autoApply")}
          options={[
            { value: "", label: autoApplyInheritLabel },
            { value: "off", label: t("autoApplyOff") },
            { value: "permissions", label: t("autoApplyPermissions") },
            { value: "full", label: t("autoApplyFull") },
          ]}
          size="sm"
          value={autoApply}
          onChange={(nextValue) =>
            onAutoApplyChange(nextValue as "" | AutoApplyMode)
          }
        />
        <SelectField
          disabled={busy}
          label={t("onBudgetBreach")}
          options={[
            { value: "", label: budgetInheritLabel },
            { value: "escalate", label: t("budgetEscalate") },
            { value: "terminate", label: t("budgetTerminate") },
            {
              value: "terminate_restorable",
              label: t("budgetTerminateRestorable"),
            },
          ]}
          size="sm"
          value={onBudgetBreach}
          onChange={(nextValue) =>
            onBudgetBreachChange(nextValue as "" | OnBudgetBreachMode)
          }
        />
      </div>
    </details>
  );
}
