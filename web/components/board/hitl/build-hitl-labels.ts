import type { AssignedQuestionChosenDisposition } from "@/lib/hitl-assigned-question-view";
import type { HitlDecisionControlsLabels } from "@/components/board/hitl-decision-controls";

export type HitlRunTranslator = (
  key: string,
  values?: Record<string, string | number>,
) => string;

export function buildHitlDecisionLabels(
  t: HitlRunTranslator,
  opts: {
    kind: string;
    busy: boolean;
    nodeQuestionAgent: string | null;
    assignedDisposition?: AssignedQuestionChosenDisposition | null;
  },
): HitlDecisionControlsLabels {
  const { kind, busy, nodeQuestionAgent } = opts;

  return {
    criticalityLabel: t("criticalityLabel"),
    "criticality.low": t("criticality.low"),
    "criticality.medium": t("criticality.medium"),
    "criticality.high": t("criticality.high"),
    "criticality.critical": t("criticality.critical"),
    reviewComments: t("reviewComments"),
    decisionApprove: t("decisionApprove"),
    decisionRework: t("decisionRework"),
    permissionAllowOnce: t("permissionAllowOnce"),
    permissionAllowWithUpdates: t("permissionAllowWithUpdates"),
    permissionAllowAlways: t("permissionAllowAlways"),
    permissionReject: t("permissionReject"),
    sendBackWithComments: t("sendBackWithComments"),
    responseLabel: t("responseLabel"),
    responseHint: t("responseHint"),
    schemaLabel: t("schemaLabel"),
    submit:
      kind === "agent_question"
        ? busy
          ? t("answeringClarification")
          : t("answerClarification")
        : busy
          ? t("submitting")
          : t("submit"),
    reviewCommentsPlaceholder: t("reviewCommentsPlaceholder"),
    formInstructions: opts.assignedDisposition !== undefined
      ? t(`assignedQuestion.instructions.${opts.assignedDisposition ?? "choose"}`)
      : nodeQuestionAgent
        ? t("flowNodeQuestionInstructions", { agent: nodeQuestionAgent })
        : kind === "agent_question"
          ? t("agentQuestionInstructions")
          : t("formInstructions"),
    formCustomPlaceholder: t("formCustomPlaceholder"),
    jsonFieldParsed: t("jsonFieldParsed"),
    jsonFieldPlainText: t("jsonFieldPlainText"),
    reviewOpenCount: t("reviewOpenCount"),
    reviewOutdatedCount: t("reviewOutdatedCount"),
    reviewLoopChip: t("reviewLoopChip"),
    reviewApproveOpenWarn: t("reviewApproveOpenWarn"),
    reviewReworkExhausted: t("reviewReworkExhausted"),
    infraRecoveryRetry: t("infraRecoveryRetry"),
    infraRecoveryAbandon: t("infraRecoveryAbandon"),
    budgetBreachTitle: t("budgetBreachTitle"),
    budgetNewCeiling: t("budgetNewCeiling"),
    budgetRaiseResume: t("budgetRaiseResume"),
    budgetRestart: t("budgetRestart"),
    budgetPark: t("budgetPark"),
    budgetAbandon: t("budgetAbandon"),
    budgetDropWorkspace: t("budgetDropWorkspace"),
    budgetParkModeSnapshot: t("budgetParkModeSnapshot"),
    budgetParkModeExport: t("budgetParkModeExport"),
    budgetParkBranchName: t("budgetParkBranchName"),
    budgetParkBranchPlaceholder: t("budgetParkBranchPlaceholder"),
    budgetProgressLabel: t("budgetProgressLabel"),
    budgetProgressBudget: t("budgetProgressBudget"),
    budgetProgressNodes: t("budgetProgressNodes"),
    budgetProgressDiff: t("budgetProgressDiff"),
    budgetProgressGates: t("budgetProgressGates"),
    budgetProgressWallclock: t("budgetProgressWallclock"),
    budgetProgressResumes: t("budgetProgressResumes"),
    budgetProgressNoData: t("budgetProgressNoData"),
    budgetClaimStage: t("budgetClaimStage"),
    "budgetClaimStage.claimed": t("budgetClaimStageLabels.claimed"),
    "budgetClaimStage.preserving": t("budgetClaimStageLabels.preserving"),
    "budgetClaimStage.terminalized": t("budgetClaimStageLabels.terminalized"),
    "budgetClaimStage.failed": t("budgetClaimStageLabels.failed"),
    "budgetClaimStage.relaunch_failed": t(
      "budgetClaimStageLabels.relaunch_failed",
    ),
    budgetBreachSummary: t("budgetBreachSummary"),
    "budgetScope.run": t("budgetScope.run"),
    "budgetScope.task": t("budgetScope.task"),
    "budgetScope.tree": t("budgetScope.tree"),
    "budgetMeter.tokens": t("budgetMeter.tokens"),
    "budgetMeter.failures": t("budgetMeter.failures"),
    "budgetMeter.wallclock": t("budgetMeter.wallclock"),
    hookTripTitle: t("hookTripTitle"),
    hookTripSummary: t("hookTripSummary"),
    "hookTripRule.repetition": t("hookTripRule.repetition"),
    hookTripDiagnostics: t("hookTripDiagnostics"),
    hookTripDiagnosticDetails: t("hookTripDiagnosticDetails"),
    "hookTripRule.no_progress": t("hookTripRule.no_progress"),
    "hookTripRule.capability_guard": t("hookTripRule.capability_guard"),
    hookTripToolCall: t("hookTripToolCall"),
    hookTripResume: t("hookTripResume"),
    hookTripAbort: t("hookTripAbort"),
    consensusTitle: t("consensusTitle"),
    consensusRound: t("consensusRound"),
    consensusDrafts: t("consensusDrafts"),
    consensusDisagreements: t("consensusDisagreements"),
    consensusNoDisagreements: t("consensusNoDisagreements"),
    consensusDebateLog: t("consensusDebateLog"),
    consensusDraftFallback: t("consensusDraftFallback"),
    consensusPickDraft: t("consensusPickDraft"),
    consensusPartial: t("consensusPartial"),
    consensusTechnicalFailures: t("consensusTechnicalFailures"),
    consensusDownloadDraft: t("consensusDownloadDraft"),
    consensusDownloadDraftAria: t("consensusDownloadDraftAria"),
    consensusDownloadDebate: t("consensusDownloadDebate"),
    consensusUnavailable: t("consensusUnavailable"),
    consensusUnavailableReason: t("consensusUnavailableReason"),
    consensusExcerptOmitted: t("consensusExcerptOmitted"),
    consensusDraftExcerptAria: t("consensusDraftExcerptAria"),
    consensusDebateExcerptAria: t("consensusDebateExcerptAria"),
    consensusTechnicalFailureRow: t("consensusTechnicalFailureRow"),
    consensusTechnicalFailureTarget: t("consensusTechnicalFailureTarget"),
    consensusTechnicalDiagnostic: t("consensusTechnicalDiagnostic"),
    "consensusPartialCause.output_cap_exceeded": t(
      "consensusPartialCause.output_cap_exceeded",
    ),
    "consensusPartialCause.max_tokens": t("consensusPartialCause.max_tokens"),
    "consensusPartialCause.max_turn_requests": t(
      "consensusPartialCause.max_turn_requests",
    ),
    "consensusPartialCause.refusal": t("consensusPartialCause.refusal"),
    "consensusPartialCause.cancelled": t("consensusPartialCause.cancelled"),
    "consensusPartialCause.host_failure": t(
      "consensusPartialCause.host_failure",
    ),
    "consensusPartialCause.unknown": t("consensusPartialCause.unknown"),
    "consensusTechnicalCode.invalid_json": t(
      "consensusTechnicalCode.invalid_json",
    ),
    "consensusTechnicalCode.invalid_schema": t(
      "consensusTechnicalCode.invalid_schema",
    ),
    "consensusTechnicalCode.missing_axes": t(
      "consensusTechnicalCode.missing_axes",
    ),
    "consensusTechnicalCode.unknown_axes": t(
      "consensusTechnicalCode.unknown_axes",
    ),
    "consensusTechnicalCode.empty_disagreement": t(
      "consensusTechnicalCode.empty_disagreement",
    ),
    "consensusTechnicalCode.output_cap_exceeded": t(
      "consensusTechnicalCode.output_cap_exceeded",
    ),
    "consensusTechnicalCode.target_missing": t(
      "consensusTechnicalCode.target_missing",
    ),
    "consensusTechnicalCode.EXECUTOR_UNAVAILABLE": t(
      "consensusTechnicalCode.EXECUTOR_UNAVAILABLE",
    ),
    "consensusTechnicalCode.ACP_PROTOCOL": t(
      "consensusTechnicalCode.ACP_PROTOCOL",
    ),
    "consensusTechnicalCode.CRASH": t("consensusTechnicalCode.CRASH"),
    "consensusTechnicalCode.other": t("consensusTechnicalCode.other"),
    "consensusEscalation.technical_only": t(
      "consensusEscalation.technical_only",
    ),
    "consensusEscalation.rounds_exhausted": t(
      "consensusEscalation.rounds_exhausted",
    ),
    "consensusEscalation.single_pass": t("consensusEscalation.single_pass"),
    consensusResolutionLabel: t("consensusResolutionLabel"),
    consensusResolutionPlaceholder: t("consensusResolutionPlaceholder"),
    consensusProvideResolution: t("consensusProvideResolution"),
    consensusRerunRound: t("consensusRerunRound"),
    consensusAbort: t("consensusAbort"),
    planDecisionTitle: t("planDecisionTitle"),
    planDecisionRecommendation: t("planDecisionRecommendation"),
    planDecisionBlocking: t("planDecisionBlocking"),
    planDecisionPosition: t("planDecisionPosition"),
    planDecisionPros: t("planDecisionPros"),
    planDecisionCons: t("planDecisionCons"),
    planDecisionSubmit: busy ? t("submitting") : t("planDecisionSubmit"),
    planDecisionSelected: t("planDecisionSelected"),
    planDecisionChoose: t("planDecisionChoose"),
    planReviewAssumptions: t("planReviewAssumptions"),
    planReviewAssumptionsHint: t("planReviewAssumptionsHint"),
    planReviewAssumptionImpact: t("planReviewAssumptionImpact"),
    planReviewApprovalBlocked: t("planReviewApprovalBlocked"),
    planReviewNextStepTitle: t("planReviewNextStepTitle"),
    planReviewDecisionsProgress: t("planReviewDecisionsProgress"),
    planReviewDecisionsAfter: t("planReviewDecisionsAfter"),
    planReviewDecisionAnswered: t("planReviewDecisionAnswered"),
    planReviewDecisionCarried: t("planReviewDecisionCarried"),
    planReviewDecisionsResolvedTitle: t("planReviewDecisionsResolvedTitle"),
    planReviewDecisionsResolved: t("planReviewDecisionsResolved"),
    planReviewNoDecisions: t("planReviewNoDecisions"),
    planReviewDocumentTitle: t("planReviewDocumentTitle"),
    planReviewDocumentSections: t("planReviewDocumentSections"),
    planReviewDocumentExpand: t("planReviewDocumentExpand"),
    planReviewDocumentCollapse: t("planReviewDocumentCollapse"),
    planReviewDocumentDownload: t("planReviewDocumentDownload"),
    planReviewDocumentLoading: t("planReviewDocumentLoading"),
    planReviewDocumentRestricted: t("planReviewDocumentRestricted"),
    planReviewDocumentUnavailable: t("planReviewDocumentUnavailable"),
    planReviewDocumentClipped: t("planReviewDocumentClipped"),
  };
}
