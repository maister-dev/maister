"use client";

import type { RelationCandidate } from "@/components/social/relations-editor";
import type {
  CheckStrictness,
  HumanGateAutonomy,
  PromotionTrigger,
} from "@/lib/runs/execution-policy";
import type { TaskRelationView } from "@/lib/social/relations";
import type { TaskPriority } from "@/lib/tasks/criticality";
import type { ReactElement } from "react";
import type {
  ExecutionPresetChoice,
  LaunchOptions,
  PromotionMode,
} from "./task-card-editing-helpers";

import { useTranslations } from "next-intl";
import { useId } from "react";

import { TaskExecutionTargetField } from "@/components/board/task-execution-target-field";
import { deliveryStrategyMessageKey } from "@/components/runs/delivery-strategy-label";
import { RelationsEditor } from "@/components/social/relations-editor";
import { Button } from "@/components/ui/button";
import { SelectField as SharedSelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { blindShipLockedOptions } from "@/lib/runs/execution-policy";

import {
  EXECUTION_PRESET_LABEL,
  expandFlowOptions,
  expandRunnerOptions,
  flowOptionLabel,
  relationLabels,
  runnerLabel,
} from "./task-card-editing-helpers";

function SelectField<T extends string>(props: {
  label: string;
  value: T;
  disabled?: boolean;
  options: Array<{ value: T; label: string; disabled?: boolean }>;
  onChange: (value: T) => void;
}): ReactElement {
  return (
    <SharedSelectField
      disabled={props.disabled}
      label={props.label}
      options={props.options}
      value={props.value}
      onChange={(value) => {
        const option = props.options.find(
          (candidate) => candidate.value === value,
        );

        if (option && !option.disabled) props.onChange(option.value);
      }}
    />
  );
}

export function TaskCardEditExecutionSection({
  slug,
  taskNumber,
  options,
  loadingOptions,
  optionsError,
  disabled,
  fieldsDisabled,
  agentSelected,
  previewAgent,
  editBase,
  editTarget,
  flowId,
  assignedAgentLinkId,
  runnerId,
  baseBranch,
  targetBranch,
  promotionMode,
  priority,
  execPreset,
  execChecks,
  execHumanGate,
  execPromotion,
  relations,
  relationCandidates,
  onReloadOptions,
  onExecutionTargetChange,
  onRunnerIdChange,
  onBaseBranchChange,
  onTargetBranchChange,
  onPromotionModeChange,
  onPriorityChange,
  onExecPresetChange,
  onExecChecksChange,
  onExecHumanGateChange,
  onExecPromotionChange,
}: {
  slug: string;
  taskNumber: number;
  options: LaunchOptions | null;
  loadingOptions: boolean;
  optionsError: boolean;
  disabled: boolean;
  fieldsDisabled: boolean;
  agentSelected: boolean;
  previewAgent: NonNullable<LaunchOptions["assignedAgent"]> | null;
  editBase: boolean;
  editTarget: boolean;
  flowId: string;
  assignedAgentLinkId: string;
  runnerId: string;
  baseBranch: string;
  targetBranch: string;
  promotionMode: PromotionMode;
  priority: TaskPriority;
  execPreset: ExecutionPresetChoice;
  execChecks: CheckStrictness;
  execHumanGate: HumanGateAutonomy;
  execPromotion: PromotionTrigger;
  relations: TaskRelationView[];
  relationCandidates: RelationCandidate[];
  onReloadOptions: () => void;
  onExecutionTargetChange: (flow: string, agent: string) => void;
  onRunnerIdChange: (value: string) => void;
  onBaseBranchChange: (value: string) => void;
  onTargetBranchChange: (value: string) => void;
  onPromotionModeChange: (value: PromotionMode) => void;
  onPriorityChange: (value: TaskPriority) => void;
  onExecPresetChange: (value: ExecutionPresetChoice) => void;
  onExecChecksChange: (value: CheckStrictness) => void;
  onExecHumanGateChange: (value: HumanGateAutonomy) => void;
  onExecPromotionChange: (value: PromotionTrigger) => void;
}): ReactElement {
  const tBoard = useTranslations("board");
  const tAgent = useTranslations("agentsAttach");
  const tLaunch = useTranslations("launch");
  const tRun = useTranslations("run");
  const tTaskDetail = useTranslations("taskDetail");
  const branchListId = useId();

  const flowOptions = expandFlowOptions(flowId, options);
  const hasLaunchableFlowOptions = flowOptions.some((flow) => flow.enabled);
  const runnerOptions = expandRunnerOptions(runnerId, options);
  const execDisabled = fieldsDisabled || execPreset === "";
  const defaultRunner =
    options?.selectedRunnerId && options.selectedRunnerId.length > 0
      ? (runnerOptions.find(
          (runner) => runner.id === options.selectedRunnerId,
        ) ?? null)
      : null;
  const defaultRunnerLabel = defaultRunner
    ? runnerLabel(defaultRunner)
    : (options?.selectedRunnerId ?? null);
  const runnerDefaultOptionLabel = defaultRunnerLabel
    ? tBoard("editDefaultValue", { value: defaultRunnerLabel })
    : tLaunch("runnerDefault");
  const baseBranchDefaultValue = options?.defaultBaseBranch ?? null;
  const baseBranchDefaultLabel = baseBranchDefaultValue
    ? tBoard("editDefaultValue", { value: baseBranchDefaultValue })
    : tBoard("editBaseBranchPlaceholder");
  const effectiveBaseBranch =
    (editBase && baseBranch.trim()) || baseBranchDefaultValue;
  const effectiveTargetBranch =
    previewAgent && previewAgent.targetBranchOrigin !== "base_derived"
      ? options?.defaultTargetBranch
      : effectiveBaseBranch;
  const targetBranchDefaultLabel = effectiveTargetBranch
    ? tBoard("editDefaultValue", { value: effectiveTargetBranch })
    : tBoard("editTargetBranchPlaceholder");
  const deliveryStrategyDefaultLabel = options?.deliveryPolicyDefault
    ? tBoard("editDefaultValue", {
        value: tLaunch(
          deliveryStrategyMessageKey(options.deliveryPolicyDefault.strategy),
        ),
      })
    : tBoard("editPromotionDefault");
  const executionPresetDefaultLabel = options?.executionPolicyDefault
    ? tBoard("editDefaultValue", {
        value: tLaunch(
          EXECUTION_PRESET_LABEL[options.executionPolicyDefault.preset],
        ),
      })
    : tBoard("editExecutionPolicyDefault");
  const execLocks = blindShipLockedOptions({
    checks: execChecks,
    humanGate: execHumanGate,
    promotion: execPromotion,
  });
  const selectedTaskAgent = assignedAgentLinkId
    ? (options?.taskAgents?.find(
        (agent) => agent.linkId === assignedAgentLinkId,
      ) ?? null)
    : null;
  const unavailableBlockers =
    agentSelected && options
      ? selectedTaskAgent && !selectedTaskAgent.eligible
        ? (selectedTaskAgent.blockers ?? [])
        : options.assignedAgent?.linkId === assignedAgentLinkId &&
            !options.assignedAgent.eligible
          ? (options.assignedAgent.blockers ?? [])
          : !selectedTaskAgent && !previewAgent
            ? []
            : null
      : null;
  const unavailableAgentReason =
    unavailableBlockers === null
      ? null
      : unavailableBlockers.length > 0
        ? tAgent("taskParticipationIneligible", {
            blockers: unavailableBlockers
              .map((reason) => tAgent(`blockerReason_${reason}`))
              .join(", "),
          })
        : tBoard("editSavedAgentUnavailable");

  return (
    <aside className="min-h-0 overflow-hidden border-t border-line bg-ivory lg:border-l lg:border-t-0">
      <div className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto px-4 py-4 max-lg:overflow-y-visible">
        <div className="flex items-center justify-between gap-2">
          <h3 className="m-0 text-sm font-semibold text-ink">
            {tBoard("editProperties")}
          </h3>
          {loadingOptions ? (
            <span className="font-mono text-[10px] text-mute">
              {tBoard("editOptionsLoading")}
            </span>
          ) : null}
        </div>
        {options?.branchesUnavailable &&
        options.assignedAgent?.workspace !== "none" ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[color-mix(in_oklab,var(--attention)_45%,var(--line))] bg-[color-mix(in_oklab,var(--attention)_14%,var(--paper))] px-2 py-1.5 text-[11px] font-medium text-attention"
            role="status"
          >
            <span>{tLaunch("branchesUnavailable")}</span>
            <Button
              disabled={loadingOptions}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onReloadOptions}
            >
              {tLaunch("retryBranches")}
            </Button>
          </div>
        ) : null}
        {optionsError ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[color-mix(in_oklab,var(--attention)_45%,var(--line))] bg-[color-mix(in_oklab,var(--attention)_14%,var(--paper))] px-2 py-1.5 text-[11px] font-medium text-attention"
            role="alert"
          >
            <span>{tBoard("editOptionsUnavailable")}</span>
            <Button
              disabled={loadingOptions}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onReloadOptions}
            >
              {tLaunch("retryOptions")}
            </Button>
          </div>
        ) : null}
        <div className="grid gap-3">
          <TaskExecutionTargetField
            agentLinkId={assignedAgentLinkId}
            agents={(options?.taskAgents ?? []).map((agent) => {
              const blockers = (agent.blockers ?? [])
                .map((reason) => tAgent(`blockerReason_${reason}`))
                .join(", ");

              return {
                value: agent.linkId,
                label: agent.eligible
                  ? agent.name + " (" + agent.packageName + ")"
                  : blockers
                    ? `${agent.name} · ${tBoard("editAgentUnavailable")} (${blockers})`
                    : `${agent.name} · ${tBoard("editAgentUnavailable")}`,
                disabled: !agent.eligible,
              };
            })}
            disabled={disabled || loadingOptions || optionsError}
            flowId={flowId}
            flowLabel={tLaunch("flow")}
            flowNone={tBoard("editNoFlow")}
            flows={flowOptions.map((flow) => ({
              value: flow.id,
              label: flowOptionLabel(flow, tBoard),
              disabled: !flow.enabled,
            }))}
            manageAgentsHref={`/projects/${encodeURIComponent(slug)}?tab=agents`}
            manageAgentsLabel={tLaunch("manageAgents")}
            unavailableReason={unavailableAgentReason}
            onChange={onExecutionTargetChange}
          />
          {agentSelected ? (
            <div
              className="grid gap-1 text-xs text-mute"
              data-testid="task-edit-agent-settings"
            >
              {previewAgent && options ? (
                <>
                  <strong className="text-ink">
                    {tLaunch(
                      EXECUTION_PRESET_LABEL[
                        options.executionPolicyDefault.preset
                      ],
                    )}
                    {defaultRunner ? ` · ${runnerLabel(defaultRunner)}` : ""}
                  </strong>
                  <span>
                    {previewAgent.workspace === "worktree"
                      ? [
                          tLaunch(
                            deliveryStrategyMessageKey(
                              options.deliveryPolicyDefault.strategy,
                            ),
                          ),
                          tLaunch(
                            options.deliveryPolicyDefault.trigger ===
                              "auto_on_ready"
                              ? "triggerAutoOnReady"
                              : "triggerManual",
                          ),
                        ].join(" · ")
                      : tLaunch("nonCodeReport")}
                  </span>
                  {previewAgent.baseOverrideOrigin ? (
                    <span>
                      {tRun("baseBranch")} · {options.defaultBaseBranch} ·{" "}
                      {tBoard(
                        previewAgent.baseOverrideOrigin === "workspace_ref"
                          ? "editAgentBaseWorkspace"
                          : previewAgent.baseOverrideOrigin === "link_override"
                            ? "editAgentBaseLink"
                            : "editAgentBaseRecommended",
                      )}
                    </span>
                  ) : null}
                </>
              ) : null}
              {runnerId !== "" ? (
                <p
                  className="m-0 text-attention"
                  data-testid="task-edit-flow-runner-clear-notice"
                  role="status"
                >
                  {tBoard("editAgentClearsFlowRunner")}
                </p>
              ) : null}
              <p>{tBoard("editAgentSettingsHint")}</p>
            </div>
          ) : null}
          {!agentSelected &&
          flowOptions.length > 0 &&
          !hasLaunchableFlowOptions ? (
            <p className="m-0 font-mono text-[10px] leading-snug text-mute">
              {tBoard("editNoLaunchableFlows")}
            </p>
          ) : null}
          {!agentSelected ? (
            <SelectField
              disabled={fieldsDisabled || loadingOptions || optionsError}
              label={tLaunch("runner")}
              options={[
                { value: "", label: runnerDefaultOptionLabel },
                ...runnerOptions.map((runner) => ({
                  value: runner.id,
                  label: runnerLabel(runner),
                  disabled:
                    !runner.enabled || runner.readinessStatus !== "Ready",
                })),
              ]}
              value={runnerId}
              onChange={onRunnerIdChange}
            />
          ) : null}
          {editBase ? (
            <TextField
              disabled={fieldsDisabled}
              label={tRun("baseBranch")}
              list={branchListId}
              placeholder={baseBranchDefaultLabel}
              size="sm"
              value={baseBranch}
              onChange={onBaseBranchChange}
            />
          ) : null}
          {editTarget ? (
            <TextField
              disabled={fieldsDisabled}
              label={tRun("targetBranch")}
              list={branchListId}
              placeholder={targetBranchDefaultLabel}
              value={targetBranch}
              onChange={onTargetBranchChange}
            />
          ) : null}
          <datalist id={branchListId}>
            {(options?.branches ?? []).map((branch) => (
              <option key={branch} value={branch} />
            ))}
          </datalist>
          {!agentSelected ? (
            <SelectField<PromotionMode>
              disabled={fieldsDisabled}
              label={tBoard("editDeliveryStrategyLabel")}
              options={[
                { value: "", label: deliveryStrategyDefaultLabel },
                {
                  value: "local_merge",
                  label: tBoard("editPromotionLocalMerge"),
                },
                {
                  value: "pull_request",
                  label: tLaunch("promotionPullRequest"),
                },
              ]}
              value={promotionMode}
              onChange={onPromotionModeChange}
            />
          ) : null}
          <SelectField<TaskPriority>
            disabled={fieldsDisabled}
            label={tBoard("editPriorityLabel")}
            options={[
              { value: "low", label: tBoard("priorityLow") },
              { value: "normal", label: tBoard("priorityNormal") },
              { value: "high", label: tBoard("priorityHigh") },
              { value: "urgent", label: tBoard("priorityUrgent") },
            ]}
            value={priority}
            onChange={onPriorityChange}
          />
        </div>

        {!agentSelected ? (
          <div className="border-t border-line-soft pt-3">
            <div className="grid gap-3">
              <SelectField<ExecutionPresetChoice>
                disabled={fieldsDisabled}
                label={tLaunch("execPreset")}
                options={[
                  {
                    value: "",
                    label: executionPresetDefaultLabel,
                  },
                  {
                    value: "supervised",
                    label: tLaunch("execPresetSupervised"),
                  },
                  {
                    value: "assisted",
                    label: tLaunch("execPresetAssisted"),
                  },
                  {
                    value: "unattended",
                    label: tLaunch("execPresetUnattended"),
                  },
                ]}
                value={execPreset}
                onChange={onExecPresetChange}
              />
              <SelectField<CheckStrictness>
                disabled={execDisabled}
                label={tLaunch("execChecks")}
                options={[
                  { value: "strict", label: tLaunch("execChecksStrict") },
                  {
                    value: "advisory",
                    label: tLaunch("execChecksAdvisory"),
                    disabled: execLocks.relaxedChecksDisabled,
                  },
                  {
                    value: "skip",
                    label: tLaunch("execChecksSkip"),
                    disabled: execLocks.relaxedChecksDisabled,
                  },
                ]}
                value={execChecks}
                onChange={onExecChecksChange}
              />
              <SelectField<HumanGateAutonomy>
                disabled={execDisabled}
                label={tLaunch("execHumanGate")}
                options={[
                  {
                    value: "stop",
                    label: tLaunch("execHumanGateStop"),
                  },
                  {
                    value: "auto_pass",
                    label: tLaunch("execHumanGateAutoPass"),
                    disabled: execLocks.autoPassDisabled,
                  },
                ]}
                value={execHumanGate}
                onChange={onExecHumanGateChange}
              />
              <SelectField<PromotionTrigger>
                disabled={execDisabled}
                label={tBoard("editExecutionPromotionLabel")}
                options={[
                  {
                    value: "manual",
                    label: tLaunch("execPromotionManual"),
                  },
                  {
                    value: "auto_on_ready",
                    label: tLaunch("execPromotionAuto"),
                    disabled: execLocks.autoPromoteDisabled,
                  },
                ]}
                value={execPromotion}
                onChange={onExecPromotionChange}
              />
            </div>
          </div>
        ) : null}

        <div className="border-t border-line-soft pt-3">
          <RelationsEditor
            canEdit={!fieldsDisabled}
            labels={relationLabels(tTaskDetail)}
            relationCandidates={relationCandidates}
            relations={relations}
            slug={slug}
            taskNumber={taskNumber}
          />
        </div>
      </div>
    </aside>
  );
}
