"use client";

import type { RunHitlResponseProps } from "@/components/board/run-hitl-response";
import type { WorkspacePolicy } from "@/lib/config.schema";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { AssignedQuestionDispositionPicker } from "@/components/board/hitl/assigned-question-controls";
import { HitlConfirmationDialogs } from "@/components/board/hitl/hitl-confirmation-dialogs";
import {
  HitlResponseStatus,
  HitlStoredAnswerCard,
} from "@/components/board/hitl/hitl-stored-answer-card";
import { useHitlResponseController } from "@/components/board/hitl/use-hitl-response-controller";
import { HitlDecisionControls } from "@/components/board/hitl-decision-controls";
import { ReworkPolicyPickers } from "@/components/board/rework-policy-pickers";

export function LegacyRunHitlResponse(
  props: RunHitlResponseProps,
): ReactElement {
  const t = useTranslations("run");
  const ctrl = useHitlResponseController(props);
  const { reviewSchema, requestKey } = ctrl;

  const decisionControls = (
    <HitlDecisionControls
      availableOptions={props.availableOptions}
      budgetBranchName={ctrl.budgetBranchName}
      budgetCeiling={ctrl.budgetCeiling}
      budgetDropWorkspace={ctrl.budgetDropWorkspace}
      budgetParkMode={ctrl.budgetParkMode}
      budgetProgress={props.budgetProgress}
      canReadRepoFiles={props.canReadRepoFiles ?? false}
      claimStage={props.claimStage}
      comments={ctrl.comments}
      compact={props.compact}
      criticality={props.criticality}
      disabled={ctrl.disabled || ctrl.isStored}
      error={ctrl.isStored ? null : ctrl.error}
      formValues={ctrl.formValues}
      jsonValue={ctrl.json}
      kind={props.kind}
      labels={ctrl.labels}
      nodeInterrupt={props.nodeInterrupt}
      options={props.options}
      pendingPlanDecisionIds={props.pendingPlanDecisionIds}
      planDecisionPosition={props.planDecisionPosition}
      reviewCounts={props.reviewCounts}
      reviewSchema={reviewSchema}
      reworkControls={
        reviewSchema && (reviewSchema.workspacePolicies?.length ?? 0) > 1 ? (
          <ReworkPolicyPickers
            allowedWorkspacePolicies={
              reviewSchema.workspacePolicies as WorkspacePolicy[]
            }
            disabled={ctrl.disabled || ctrl.isStored}
            sessionPolicy="new_session"
            showSessionPicker={false}
            targetNodeId={
              (reviewSchema.reworkTargets?.length ?? 0) === 1
                ? (reviewSchema.reworkTargets?.[0] ?? "")
                : ""
            }
            workspacePolicy={
              ctrl.selectedWorkspacePolicyState?.requestKey === requestKey &&
              (reviewSchema.workspacePolicies as WorkspacePolicy[]).includes(
                ctrl.selectedWorkspacePolicyState.policy,
              )
                ? ctrl.selectedWorkspacePolicyState.policy
                : ((reviewSchema.workspacePolicies?.[0] ??
                    "keep") as WorkspacePolicy)
            }
            onWorkspacePolicyChange={(policy) =>
              ctrl.setSelectedWorkspacePolicyState({ requestKey, policy })
            }
          />
        ) : undefined
      }
      runId={props.runId}
      schema={props.schema}
      onBudgetAbandon={ctrl.handleBudgetAbandon}
      onBudgetBranchNameChange={ctrl.setBudgetBranchName}
      onBudgetCeilingChange={ctrl.setBudgetCeiling}
      onBudgetDropWorkspaceChange={ctrl.setBudgetDropWorkspace}
      onBudgetPark={ctrl.handleBudgetPark}
      onBudgetParkModeChange={ctrl.setBudgetParkMode}
      onBudgetRaise={ctrl.handleBudgetRaise}
      onBudgetRestart={() => void ctrl.handleBudgetRestart()}
      onCommentsChange={ctrl.setComments}
      onDecision={ctrl.handleDecision}
      onFormFieldChange={ctrl.handleFormFieldChange}
      onJsonChange={ctrl.setJson}
      onNodeInterrupt={(payload) => void ctrl.post(payload)}
      onOption={(optionId) => void ctrl.post({ optionId })}
      onSendBack={ctrl.handleSendBack}
      onSubmitForm={ctrl.submitForm}
      onSubmitJson={ctrl.submitJson}
    />
  );

  const operationStatus = ctrl.responseInProgress ? (
    <HitlResponseStatus
      detail={t("hitlResponseInProgressHint")}
      slow={ctrl.responseSlow}
      slowText={t("operationTakingLonger")}
      title={t("hitlResponseInProgress")}
    />
  ) : null;

  if (ctrl.isStored) {
    return (
      <HitlStoredAnswerCard
        additionalNote={props.additionalNote}
        answerAttribution={props.answerAttribution}
        answerState={props.answerState}
        busy={ctrl.busy}
        canAct={props.canAct}
        currentAnswer={ctrl.currentAnswer}
        decisionControls={decisionControls}
        diagnostic={ctrl.diagnostic}
        error={ctrl.error}
        kind={props.kind}
        labels={ctrl.labels}
        nodeQuestionAgent={ctrl.nodeQuestionAgent}
        operationStatus={operationStatus}
        options={props.options}
        pending={ctrl.pending}
        refusal={ctrl.refusal}
        requestKey={requestKey}
        responseInProgress={ctrl.responseInProgress}
        retryPayload={ctrl.retryPayload}
        sessionEnded={ctrl.sessionEnded}
        specialized={ctrl.specialized}
        storedActionRef={ctrl.storedActionRef}
        onRefreshAnswer={ctrl.refreshPage}
        onRetryDelivery={(payload) => void ctrl.post(payload)}
      />
    );
  }

  return (
    <>
      <span aria-live="polite" className="sr-only" />
      <div aria-busy={ctrl.responseInProgress} className="grid gap-3">
        {operationStatus}
        {props.assignedContinuation &&
        !props.assignedContinuation.recoverableCheckpoint ? (
          <AssignedQuestionDispositionPicker
            disabled={ctrl.disabled || ctrl.isStored}
            value={ctrl.chosenDisposition}
            view={props.assignedContinuation}
            onChange={ctrl.setChosenDisposition}
          />
        ) : null}
        {decisionControls}
        {ctrl.diagnostic ? (
          <p className="text-xs text-mute">
            {t("errorDiagnostic")}: <code>{ctrl.diagnostic}</code>
          </p>
        ) : null}
      </div>
      <HitlConfirmationDialogs
        budgetRestartPreview={ctrl.budgetRestartPreview}
        busy={ctrl.busy}
        confirmingBudgetAbandon={ctrl.confirmingBudgetAbandon}
        pendingReviewRework={ctrl.pendingReviewRework}
        previewError={ctrl.previewError}
        reviewSchema={reviewSchema}
        onCloseBudgetAbandon={() => ctrl.setConfirmingBudgetAbandon(false)}
        onCloseBudgetRestartPreview={() => ctrl.setBudgetRestartPreview(null)}
        onCloseReviewRework={() => {
          ctrl.setPreviewError(null);
          ctrl.setPendingReviewRework(null);
        }}
        onConfirmBudgetAbandon={ctrl.confirmBudgetAbandon}
        onConfirmBudgetRestart={(restartLaunch) =>
          void ctrl.post({ optionId: "restart", restartLaunch })
        }
        onConfirmReviewRework={ctrl.confirmReviewRework}
        onPreviewSessionChange={ctrl.handlePreviewSessionChange}
        onPreviewWorkspaceChange={ctrl.handlePreviewWorkspaceChange}
      />
    </>
  );
}
