import { getTranslations } from "next-intl/server";

export async function buildTaskReturnActionLabels() {
  const [t, tRun, tLaunch] = await Promise.all([
    getTranslations("taskDetail"),
    getTranslations("run"),
    getTranslations("launch"),
  ]);

  return {
    refreshPreview: t("returnAction.refreshPreview"),
    feedbackTooLong: t("returnAction.feedbackTooLong"),
    commentLimit: t("returnAction.commentLimit"),
    deliveryLabel: t("returnAction.deliveryLabel"),
    automatic: t("returnAction.automatic"),
    manual: t("returnAction.manual"),
    strategies: {
      merge: tLaunch("strategyMerge"),
      rebase_merge: tLaunch("strategyRebaseMerge"),
      ai_rebase_merge: tLaunch("strategyAiRebaseMerge"),
      publish_branch: tLaunch("strategyPublishBranch"),
      pull_request: tLaunch("strategyPullRequest"),
    },
    branchUnavailable: t("returnAction.branchUnavailable"),
    conflictingLaunch: t("returnAction.conflictingLaunch"),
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
