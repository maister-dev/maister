import { getTranslations } from "next-intl/server";

import { buildDeliveryStrategyLabels } from "@/components/runs/delivery-strategy-label";
import { ATTACHMENT_ELIGIBILITY_BLOCKERS } from "@/lib/tasks/execution-target-schema";

export async function buildTaskReturnActionLabels() {
  const [t, tRun, tLaunch, tAttach] = await Promise.all([
    getTranslations("taskDetail"),
    getTranslations("run"),
    getTranslations("launch"),
    getTranslations("agentsAttach"),
  ]);

  return {
    refreshPreview: t("returnAction.refreshPreview"),
    refreshRequired: t("returnAction.refreshRequired"),
    prAutomaticPush: tLaunch("prAutomaticPush"),
    prManualPush: tLaunch("prManualPush"),
    branchManualPush: t("returnAction.branchManualPush"),
    newBranch: t("returnAction.newBranch"),
    integrationTarget: t("returnAction.integrationTarget"),
    pushOnSuccess: t("returnAction.pushOnSuccess"),
    pushNever: t("returnAction.pushNever"),
    branchReasons: {
      predecessor_unavailable: t("returnAction.predecessorUnavailable"),
      repository_identity_mismatch: t("returnAction.repositoryMismatch"),
      prior_publication_unattributable: t("returnAction.publicationUnverified"),
      prior_head_changed: t("returnAction.headChanged"),
      target_ref_missing: t("returnAction.branchMissing"),
      pr_not_open: t("returnAction.prNotOpen"),
      pr_identity_mismatch: t("returnAction.prMismatch"),
      seed_unpreserved: t("returnAction.seedBlocked"),
    },
    feedbackTooLong: t("returnAction.feedbackTooLong"),
    authorKinds: {
      former_user: t("returnAction.formerUser"),
      system: t("returnAction.systemAuthor"),
      agent: t("returnAction.agentAuthor"),
    },
    refusalReasons: {
      ...Object.fromEntries(ATTACHMENT_ELIGIBILITY_BLOCKERS.map((reason) => [
        reason,
        tAttach("taskParticipationIneligible", {
          blockers: tAttach(`blockerReason_${reason}`),
        }),
      ])),
      retained_result_missing: t("returnAction.resultMissing"),
      delivered_commit_unattributable: t("returnAction.commitUnverified"),
      reopen_confirmation_required: t("returnAction.reopenConfirm"),
      return_preview_changed: t("returnAction.previewChanged"),
      feedback_source_unavailable: t("returnAction.feedbackUnavailable"),
      promotion_in_progress: t("returnAction.promotionInProgress"),
      competing_successor_active: t("returnAction.competingSuccessor"),
      seed_unpreserved: t("returnAction.seedBlocked"),
      unpreserved_workspace_changes: t("returnAction.seedBlocked"),
      branch_continuation_unavailable: t("returnAction.branchUnavailable"),
      assignment_changed: t("returnAction.assignmentChanged"),
      target_unassigned: t("returnAction.assignmentChanged"),
      target_ineligible: t("returnAction.assignmentChanged"),
      run_status_ineligible: t("returnAction.runIneligible"),
      not_latest_primary_run: t("returnAction.runIneligible"),
      EXECUTOR_UNAVAILABLE: t("returnAction.executorUnavailable"),
    },
    commentLimit: t("returnAction.commentLimit"),
    deliveryLabel: t("returnAction.deliveryLabel"),
    automatic: t("returnAction.automatic"),
    manual: t("returnAction.manual"),
    strategies: buildDeliveryStrategyLabels((key) => tLaunch(key)),
    branchUnavailable: t("returnAction.branchUnavailable"),
    button: t("returnAction.button"),
    dialogTitle: t("returnAction.dialogTitle"),
    loadingPreview: t("returnAction.loadingPreview"),
    responsibleAgent: t("returnAction.responsibleAgent"),
    seedLabel: t("returnAction.seedLabel"),
    seedKinds: {
      retained_result: t("returnAction.seedKinds.retained_result"),
      delivered_base: t("returnAction.seedKinds.delivered_base"),
      verified_head: t("returnAction.seedKinds.verified_head"),
      preserved_snapshot: t("returnAction.seedKinds.preserved_snapshot"),
    },
    seedBlocked: t("returnAction.seedBlocked"),
    feedbackHeading: t("returnAction.feedbackHeading"),
    feedbackEmpty: t("returnAction.feedbackEmpty"),
    instructionsLabel: t("returnAction.instructionsLabel"),
    instructionsPlaceholder: t("returnAction.instructionsPlaceholder"),
    reopenConfirm: t("returnAction.reopenConfirm"),
    continueExistingBranch: t("returnAction.continueExistingBranch", {
      branch: "{branch}",
    }),
    continueExistingBranchPr: t("returnAction.continueExistingBranchPr", {
      number: "{number}",
      baseBranch: "{baseBranch}",
    }),
    continueExistingBranchUnavailable: t(
      "returnAction.continueExistingBranchUnavailable",
      { reason: "{reason}" },
    ),
    cancel: tRun("cancel"),
    submit: t("returnAction.submit"),
    submitting: t("returnAction.submitting"),
    submittedQueued: t("returnAction.submittedQueued"),
    errorPreview: t("returnAction.errorPreview"),
    errorSubmit: t("returnAction.errorSubmit"),
  };
}
