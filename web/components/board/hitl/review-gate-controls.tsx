import type {
  HitlDecisionControlsLabels,
  ReviewSchema,
  ReviewThreadCountsView,
} from "@/components/board/hitl/hitl-decision-labels";
import type { ReactElement, ReactNode } from "react";

import {
  fillTemplate,
  isPlanReviewApprovalBlocked,
  reviewLoopInfo,
} from "@/components/board/hitl/hitl-schema-views";
import {
  PlanReviewAssumptions,
  PlanReviewDocument,
  PlanReviewOverview,
} from "@/components/board/plan-review-panels";
import { Button } from "@/components/ui/button";
import { TextareaField } from "@/components/ui/text-field";
import { planReviewParentFromSchema } from "@/lib/flows/plan-review-view";

export function ReviewGateControls({
  reviewSchema,
  reviewCounts,
  reworkControls,
  comments,
  disabled,
  compact,
  canReadRepoFiles,
  runId,
  pendingPlanDecisionIds,
  labels,
  onCommentsChange,
  onDecision,
  onSendBack,
}: {
  reviewSchema: ReviewSchema;
  reviewCounts?: ReviewThreadCountsView | null;
  reworkControls?: ReactNode;
  comments: string;
  disabled: boolean;
  compact?: boolean;
  canReadRepoFiles: boolean;
  runId?: string;
  pendingPlanDecisionIds?: readonly string[] | null;
  labels: HitlDecisionControlsLabels;
  onCommentsChange: (v: string) => void;
  onDecision: (decision: string) => void;
  onSendBack: () => void;
}): ReactElement {
  const decisionLabel = (d: string): string => {
    if (d === "approve") return labels.decisionApprove;
    if (d === "rework") return labels.decisionRework;

    return d;
  };

  const isReworkDecision = (d: string): boolean => {
    const transitions = reviewSchema.transitions ?? {};
    const reworkTargets = reviewSchema.reworkTargets ?? [];

    return (
      Object.hasOwn(transitions, d) && reworkTargets.includes(transitions[d])
    );
  };

  // ADR-071 D5 gate panel: loop chip + exhaustion boundary from the
  // server-stamped schema fields; open/outdated badges + approve soft-warn
  // from the server-computed counts. Approve is NEVER blocked.
  const loopInfo = reviewLoopInfo(reviewSchema);
  const planReviewParent = planReviewParentFromSchema(reviewSchema);
  const planBlocked = isPlanReviewApprovalBlocked(
    planReviewParent?.decisionCount,
    pendingPlanDecisionIds,
  );
  const reworkExhausted = loopInfo?.exhausted ?? false;
  const openCount = reviewCounts?.openCount ?? 0;
  const outdatedCount = reviewCounts?.outdatedCount ?? 0;
  const exhaustedText =
    loopInfo?.exhausted && labels.reviewReworkExhausted
      ? fillTemplate(labels.reviewReworkExhausted, {
          $m: loopInfo.totalVisits,
        })
      : null;
  const reworkLocked = (d: string): boolean =>
    reworkExhausted && isReworkDecision(d);

  return (
    <>
      {planReviewParent ? (
        <div className="flex flex-col gap-3" data-testid="plan-review-panel">
          <PlanReviewOverview
            labels={labels}
            parent={planReviewParent}
            pendingDecisionIds={pendingPlanDecisionIds}
          />
          {runId && planReviewParent.documentArtifactId ? (
            <PlanReviewDocument
              artifactId={planReviewParent.documentArtifactId}
              canRead={canReadRepoFiles}
              labels={labels}
              runId={runId}
            />
          ) : null}
          <PlanReviewAssumptions
            assumptions={planReviewParent.assumptions}
            labels={labels}
          />
        </div>
      ) : null}
      {loopInfo !== null || openCount > 0 || outdatedCount > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {loopInfo && labels.reviewLoopChip ? (
            <span
              className="rounded-full border border-line bg-ivory px-2 py-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.04em] text-ink-2"
              data-testid="review-loop-chip"
            >
              {fillTemplate(labels.reviewLoopChip, {
                $n: loopInfo.gateAttempt,
                $m: loopInfo.totalVisits,
              })}
            </span>
          ) : null}
          {openCount > 0 && labels.reviewOpenCount ? (
            <span
              className="rounded-full border border-amber-line bg-amber-soft px-2 py-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.04em] text-amber"
              data-testid="review-open-count"
            >
              {fillTemplate(labels.reviewOpenCount, { $count: openCount })}
            </span>
          ) : null}
          {outdatedCount > 0 && labels.reviewOutdatedCount ? (
            <span
              className="rounded-full border border-line bg-ivory px-2 py-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.04em] text-mute"
              data-testid="review-outdated-count"
            >
              {fillTemplate(labels.reviewOutdatedCount, {
                $count: outdatedCount,
              })}
            </span>
          ) : null}
        </div>
      ) : null}
      <TextareaField
        disabled={disabled}
        id="hitl-review-comments"
        inputClassName={compact ? "min-h-[60px]" : "min-h-[90px]"}
        label={labels.reviewComments}
        placeholder={labels.reviewCommentsPlaceholder}
        value={comments}
        onChange={onCommentsChange}
      />
      {openCount > 0 && labels.reviewApproveOpenWarn ? (
        <p
          className="font-mono text-[11px] leading-[1.5] text-amber"
          data-testid="review-approve-open-warn"
        >
          {fillTemplate(labels.reviewApproveOpenWarn, {
            $count: openCount,
          })}
        </p>
      ) : null}
      {!reworkExhausted && reworkControls ? reworkControls : null}
      <div className="flex flex-wrap gap-2">
        {(reviewSchema.allowedDecisions ?? []).map((d) => (
          <Button
            key={d}
            disabled={
              disabled || reworkLocked(d) || (d === "approve" && planBlocked)
            }
            size="sm"
            title={
              reworkLocked(d)
                ? (exhaustedText ?? undefined)
                : d === "approve" && planBlocked
                  ? (labels.planReviewApprovalBlocked ??
                    "Answer blocking plan decisions before approval.")
                  : undefined
            }
            type="button"
            variant={isReworkDecision(d) ? "secondary" : "primary"}
            onClick={() => onDecision(d)}
          >
            {decisionLabel(d)}
          </Button>
        ))}
        <Button
          disabled={disabled || reworkExhausted}
          size="sm"
          title={reworkExhausted ? (exhaustedText ?? undefined) : undefined}
          type="button"
          variant="secondary"
          onClick={onSendBack}
        >
          {labels.sendBackWithComments}
        </Button>
      </div>
      {exhaustedText ? (
        <p
          className="font-mono text-[11px] leading-[1.5] text-mute"
          data-testid="review-rework-exhausted"
        >
          {exhaustedText}
        </p>
      ) : null}
    </>
  );
}
