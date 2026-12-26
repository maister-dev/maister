import type {
  HitlDecisionControlsLabels,
  HitlDecisionControlsProps,
} from "@/components/board/hitl/hitl-decision-labels";
import type { ReactElement } from "react";

import clsx from "clsx";

import { BudgetBreachCard } from "@/components/board/hitl/budget-breach-card";
import { ConsensusHitlCard } from "@/components/board/hitl/consensus-hitl-card";
import {
  HitlFormFieldsCard,
  HitlRawJsonCard,
} from "@/components/board/hitl/form-field-control";
import {
  budgetBreachFromSchema,
  consensusHitlFromSchema,
  formFieldsFromSchema,
  hookTripFromSchema,
  isRejectPermissionOption,
  permissionOptionLabel,
} from "@/components/board/hitl/hitl-schema-views";
import { HookTripCard } from "@/components/board/hitl/hook-trip-card";
import { ReviewGateControls } from "@/components/board/hitl/review-gate-controls";
import { PlanDecisionCard } from "@/components/board/plan-review-panels";
import { NodeInterruptControls } from "@/components/runs/node-interrupt-controls";
import { Button } from "@/components/ui/button";
import { planReviewDecisionFromSchema } from "@/lib/flows/plan-review-view";

export {
  planReviewDecisionFromSchema,
  type PlanReviewDecisionView,
} from "@/lib/flows/plan-review-view";

export {
  CONSENSUS_TECHNICAL_CODES,
  type ConsensusTechnicalCode,
  type HitlDecisionControlsLabels,
  type HitlDecisionControlsProps,
  type NodeInterruptOptionMatrixView,
  type ReviewSchema,
  type ReviewThreadCountsView,
} from "@/components/board/hitl/hitl-decision-labels";

export {
  budgetBreachFromSchema,
  coerceFormFieldValue,
  consensusHitlFromSchema,
  formFieldsFromSchema,
  hookTripFromSchema,
  isJsonText,
  permissionOptionLabel,
  reviewLoopInfo,
  type BudgetBreachView,
  type ConsensusHitlView,
  type HitlFormFieldView,
  type HookTripView,
  type ReviewLoopInfo,
} from "@/components/board/hitl/hitl-schema-views";

export { FormFieldControl } from "@/components/board/hitl/form-field-control";

const CRITICALITY_PILL: Record<"low" | "medium" | "high" | "critical", string> =
  {
    low: "border-line text-mute bg-ivory",
    medium: "border-amber-line bg-amber-soft text-amber",
    high: "border-[color-mix(in_oklab,var(--attention)_50%,var(--danger))] bg-attention-soft text-attention",
    critical: "border-danger/40 bg-danger-soft text-danger",
  };

function CriticalityBadge({
  criticality,
  labels,
}: {
  criticality: "low" | "medium" | "high" | "critical";
  labels: HitlDecisionControlsLabels;
}): ReactElement {
  const levelLabel =
    labels[`criticality.${criticality}` as keyof HitlDecisionControlsLabels];

  return (
    <div className="flex items-center gap-1.5">
      <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
        {labels.criticalityLabel}
      </span>
      <span
        className={clsx(
          "rounded-full border px-2 py-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.04em]",
          CRITICALITY_PILL[criticality],
        )}
      >
        {levelLabel}
      </span>
    </div>
  );
}

export function HitlDecisionControls(
  props: HitlDecisionControlsProps,
): ReactElement {
  const {
    kind,
    reviewSchema,
    options,
    schema,
    criticality,
    disabled,
    compact,
    canReadRepoFiles = false,
    error,
    labels,
  } = props;
  const formFields =
    kind === "form" || kind === "agent_question"
      ? formFieldsFromSchema(schema)
      : null;
  const budgetBreach =
    kind === "budget_breach" ? budgetBreachFromSchema(schema) : null;
  const hookTrip = kind === "hook_trip" ? hookTripFromSchema(schema) : null;
  const planReviewDecision =
    kind === "decision_request" ? planReviewDecisionFromSchema(schema) : null;
  const consensusHitl =
    kind === "human" ? consensusHitlFromSchema(schema) : null;

  return (
    <div className={clsx("flex flex-col", compact ? "gap-2" : "gap-3")}>
      {criticality ? (
        <CriticalityBadge criticality={criticality} labels={labels} />
      ) : null}

      {reviewSchema ? (
        <ReviewGateControls
          canReadRepoFiles={canReadRepoFiles}
          comments={props.comments}
          compact={compact}
          disabled={disabled}
          labels={labels}
          pendingPlanDecisionIds={props.pendingPlanDecisionIds}
          reviewCounts={props.reviewCounts}
          reviewSchema={reviewSchema}
          reworkControls={props.reworkControls}
          runId={props.runId}
          onCommentsChange={props.onCommentsChange}
          onDecision={props.onDecision}
          onSendBack={props.onSendBack}
        />
      ) : consensusHitl ? (
        <ConsensusHitlCard
          canReadRepoFiles={canReadRepoFiles}
          comments={props.comments}
          compact={compact}
          disabled={disabled}
          labels={labels}
          view={consensusHitl}
          onCommentsChange={props.onCommentsChange}
          onDecision={props.onDecision}
        />
      ) : kind === "decision_request" && planReviewDecision ? (
        <PlanDecisionCard
          compact={compact}
          disabled={disabled}
          labels={labels}
          position={props.planDecisionPosition}
          view={planReviewDecision}
          onSubmit={props.onOption}
        />
      ) : kind === "permission" ? (
        <div className="flex flex-wrap gap-2">
          {options.map((opt) => (
            <Button
              key={opt.optionId}
              disabled={disabled}
              size="sm"
              type="button"
              variant={isRejectPermissionOption(opt) ? "secondary" : "primary"}
              onClick={() => props.onOption(opt.optionId)}
            >
              {permissionOptionLabel(opt, labels)}
            </Button>
          ))}
        </div>
      ) : kind === "infra_recovery" ? (
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={disabled}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => props.onOption("retry")}
          >
            {labels.infraRecoveryRetry ?? "Retry"}
          </Button>
          <Button
            disabled={disabled}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => props.onOption("abandon")}
          >
            {labels.infraRecoveryAbandon ?? "Abandon"}
          </Button>
        </div>
      ) : kind === "budget_breach" && budgetBreach ? (
        <BudgetBreachCard
          availableOptions={props.availableOptions}
          budgetBranchName={props.budgetBranchName}
          budgetBreach={budgetBreach}
          budgetCeiling={props.budgetCeiling}
          budgetDropWorkspace={props.budgetDropWorkspace}
          budgetParkMode={props.budgetParkMode}
          budgetProgress={props.budgetProgress}
          claimStage={props.claimStage}
          disabled={disabled}
          labels={labels}
          onBudgetAbandon={props.onBudgetAbandon}
          onBudgetBranchNameChange={props.onBudgetBranchNameChange}
          onBudgetCeilingChange={props.onBudgetCeilingChange}
          onBudgetDropWorkspaceChange={props.onBudgetDropWorkspaceChange}
          onBudgetPark={props.onBudgetPark}
          onBudgetParkModeChange={props.onBudgetParkModeChange}
          onBudgetRaise={props.onBudgetRaise}
          onBudgetRestart={props.onBudgetRestart}
          onOption={props.onOption}
        />
      ) : kind === "node_interrupt" &&
        props.nodeInterrupt &&
        props.onNodeInterrupt ? (
        <NodeInterruptControls
          busy={disabled}
          canAct={!disabled}
          cause={props.nodeInterrupt.cause}
          defaultOptionId={props.nodeInterrupt.defaultOptionId}
          interruptedNodeId={props.nodeInterrupt.interruptedNodeId}
          options={props.nodeInterrupt.options}
          restartTargets={props.nodeInterrupt.restartTargets}
          onRespond={props.onNodeInterrupt}
        />
      ) : kind === "hook_trip" && hookTrip ? (
        <HookTripCard
          disabled={disabled}
          hookTrip={hookTrip}
          labels={labels}
          onOption={props.onOption}
        />
      ) : formFields ? (
        <HitlFormFieldsCard
          compact={compact}
          disabled={disabled}
          formFields={formFields}
          formValues={props.formValues}
          kind={kind}
          labels={labels}
          onFormFieldChange={props.onFormFieldChange}
          onSubmitForm={props.onSubmitForm}
        />
      ) : (
        <HitlRawJsonCard
          compact={compact}
          disabled={disabled}
          jsonValue={props.jsonValue}
          labels={labels}
          schema={schema}
          onJsonChange={props.onJsonChange}
          onSubmitJson={props.onSubmitJson}
        />
      )}

      {error ? (
        <p
          aria-live="assertive"
          className="font-mono text-[12px] text-danger"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
