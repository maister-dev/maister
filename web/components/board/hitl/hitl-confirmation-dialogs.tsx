"use client";

import type { ReviewSchema } from "@/components/board/hitl-decision-controls";
import type { PendingReviewRework } from "@/components/board/hitl/use-hitl-response-controller";
import type { SessionPolicy, WorkspacePolicy } from "@/lib/config.schema";
import type { BudgetRestartPreview } from "@/lib/tasks/launch-budget-restart-contract";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { ReworkPolicyPickers } from "@/components/board/rework-policy-pickers";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { Button } from "@/components/ui/button";

export function HitlConfirmationDialogs({
  busy,
  reviewSchema,
  budgetRestartPreview,
  onCloseBudgetRestartPreview,
  onConfirmBudgetRestart,
  pendingReviewRework,
  previewError,
  onCloseReviewRework,
  onPreviewWorkspaceChange,
  onPreviewSessionChange,
  onConfirmReviewRework,
  confirmingBudgetAbandon,
  onCloseBudgetAbandon,
  onConfirmBudgetAbandon,
}: {
  busy: boolean;
  reviewSchema: ReviewSchema | null;
  budgetRestartPreview: BudgetRestartPreview | null;
  onCloseBudgetRestartPreview: () => void;
  onConfirmBudgetRestart: (restartLaunch: BudgetRestartPreview["request"]) => void;
  pendingReviewRework: PendingReviewRework | null;
  previewError: string | null;
  onCloseReviewRework: () => void;
  onPreviewWorkspaceChange: (policy: WorkspacePolicy) => void;
  onPreviewSessionChange: (session: SessionPolicy) => void;
  onConfirmReviewRework: () => void;
  confirmingBudgetAbandon: boolean;
  onCloseBudgetAbandon: () => void;
  onConfirmBudgetAbandon: () => void;
}): ReactElement {
  const t = useTranslations("run");

  return (
    <>
      {budgetRestartPreview ? (
        <ConfirmDialog
          body={t("budgetRestartPreviewHint")}
          busy={busy}
          cancelLabel={t("reviewPreviewCancel")}
          testId="budget-restart-preview"
          title={t("budgetRestartPreviewTitle")}
          titleId="budget-restart-preview-title"
          onClose={onCloseBudgetRestartPreview}
        >
          <div className="grid gap-3">
            <p className="font-semibold">{budgetRestartPreview.title}</p>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
              <dt>{t("budgetRestartPreviewRevision")}</dt>
              <dd>{budgetRestartPreview.request.expectedTaskRevision}</dd>
              <dt>
                {t(
                  budgetRestartPreview.request.agentId
                    ? "budgetRestartPreviewAgent"
                    : "budgetRestartPreviewFlow",
                )}
              </dt>
              <dd>{budgetRestartPreview.flowName}</dd>
              <dt>{t("budgetRestartPreviewTargetRevision")}</dt>
              <dd>{budgetRestartPreview.targetRevision}</dd>
              <dt>{t("budgetRestartPreviewRunner")}</dt>
              <dd>{budgetRestartPreview.runnerLabel}</dd>
              <dt>{t("budgetRestartPreviewDelivery")}</dt>
              <dd>
                {t(
                  budgetRestartPreview.settings.deliveryPolicy.strategy ===
                    "pull_request"
                    ? "budgetRestartDeliveryPr"
                    : budgetRestartPreview.settings.deliveryPolicy.strategy ===
                        "merge"
                      ? "budgetRestartDeliveryMerge"
                      : "budgetRestartDeliveryNone",
                )}
              </dd>
              <dt>{t("budgetRestartPreviewPolicy")}</dt>
              <dd>
                {t(
                  `budgetRestartPreset.${budgetRestartPreview.settings.executionPolicy.preset}`,
                )}
              </dd>
              <dt>{t("budgetRestartPreviewPromotion")}</dt>
              <dd>
                {t(
                  budgetRestartPreview.settings.autoPromote
                    ? "budgetRestartYes"
                    : "budgetRestartNo",
                )}
              </dd>
              <dt>{t("budgetRestartPreviewBrain")}</dt>
              <dd>
                {t(
                  budgetRestartPreview.settings.brainContext === null
                    ? "budgetRestartInherit"
                    : budgetRestartPreview.settings.brainContext
                      ? "budgetRestartYes"
                      : "budgetRestartNo",
                )}
              </dd>
              {budgetRestartPreview.settings.workspace !== "none" ? (
                <>
                  <dt>{t("budgetRestartPreviewBranch")}</dt>
                  <dd>{budgetRestartPreview.settings.targetBranch}</dd>
                </>
              ) : null}
            </dl>
            <pre className="max-h-64 overflow-auto rounded-lg border border-line bg-ivory p-3 whitespace-pre-wrap text-sm">
              {budgetRestartPreview.prompt}
            </pre>
            <details>
              <summary>{t("budgetRestartPreviewOverrides")}</summary>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-xs">
                {JSON.stringify(
                  budgetRestartPreview.settings.executionPolicy.overrides,
                  null,
                  2,
                )}
              </pre>
            </details>
            <Button
              data-testid="budget-restart-preview-confirm"
              isDisabled={busy}
              onPress={() => {
                const restartLaunch = budgetRestartPreview.request;

                onCloseBudgetRestartPreview();
                onConfirmBudgetRestart(restartLaunch);
              }}
            >
              {t("budgetRestartPreviewConfirm")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}

      {pendingReviewRework ? (
        <ConfirmDialog
          body={t("reviewPreviewBody", {
            source: pendingReviewRework.preview.reviewSource.baseCommit,
            target: pendingReviewRework.preview.feedback.target.nodeId,
            threads: pendingReviewRework.preview.feedback.openThreadIds.length,
            resolved: pendingReviewRework.preview.feedback.resolvedThreadCount,
            chat: pendingReviewRework.preview.feedback.gateChatMessageCount,
          })}
          busy={busy}
          cancelLabel={t("reviewPreviewCancel")}
          testId="review-feedback-preview"
          title={t("reviewPreviewTitle")}
          titleId="review-feedback-preview-title"
          onClose={onCloseReviewRework}
        >
          <div className="grid gap-3">
            <pre className="max-h-64 overflow-auto rounded-lg border border-line bg-ivory p-3 whitespace-pre-wrap font-mono text-[11px] leading-[1.5] text-ink-2">
              {pendingReviewRework.preview.feedback.payload}
            </pre>
            {(() => {
              const target = pendingReviewRework.preview.reworkTargets?.find(
                (item) =>
                  item.targetNodeId ===
                  pendingReviewRework.preview.feedback.target.nodeId,
              );
              const allowed =
                target?.allowedWorkspacePolicies ??
                ((reviewSchema?.workspacePolicies ?? [
                  pendingReviewRework.workspacePolicy,
                ]) as WorkspacePolicy[]);

              return (
                <ReworkPolicyPickers
                  allowedWorkspacePolicies={allowed}
                  disabled={busy}
                  sessionPolicy={pendingReviewRework.sessionPolicy}
                  showSessionPicker={Boolean(target)}
                  targetNodeId={
                    pendingReviewRework.preview.feedback.target.nodeId
                  }
                  targetPreview={target}
                  workspacePolicy={pendingReviewRework.workspacePolicy}
                  onSessionPolicyChange={onPreviewSessionChange}
                  onWorkspacePolicyChange={onPreviewWorkspaceChange}
                />
              );
            })()}
            {previewError ? (
              <p
                className="text-xs text-danger"
                data-testid="review-feedback-preview-error"
                role="alert"
              >
                {previewError}
              </p>
            ) : null}
            <div className="flex items-center justify-end gap-2">
              <Button
                disabled={busy}
                size="sm"
                type="button"
                variant="secondary"
                onClick={onCloseReviewRework}
              >
                {t("reviewPreviewCancel")}
              </Button>
              <Button
                data-testid="review-feedback-preview-confirm"
                disabled={busy}
                size="sm"
                type="button"
                variant={
                  pendingReviewRework.workspacePolicy !== "keep"
                    ? "danger-soft"
                    : "primary"
                }
                onClick={onConfirmReviewRework}
              >
                {pendingReviewRework.workspacePolicy !== "keep"
                  ? t("reviewPreviewConfirmDestructive")
                  : t("reviewPreviewConfirm")}
              </Button>
            </div>
          </div>
        </ConfirmDialog>
      ) : null}

      {confirmingBudgetAbandon ? (
        <ConfirmDialog
          body={t("budgetDropConfirm")}
          busy={busy}
          cancelLabel={t("cancel")}
          testId="budget-drop-confirm"
          title={t("budgetDropConfirmTitle")}
          titleId="budget-drop-confirm-title"
          onClose={onCloseBudgetAbandon}
        >
          <div className="flex items-center justify-end gap-2">
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onCloseBudgetAbandon}
            >
              {t("cancel")}
            </Button>
            <Button
              data-testid="budget-drop-confirm-submit"
              disabled={busy}
              size="sm"
              type="button"
              variant="danger-soft"
              onClick={onConfirmBudgetAbandon}
            >
              {t("budgetAbandon")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </>
  );
}
