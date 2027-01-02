import type { FlowGraphViewLabels } from "@/components/board/flow-graph-view";
import type { TaskDetailHeaderLabels } from "@/components/tasks/task-detail-header";
import type { TaskHeaderActionsLabels } from "@/components/tasks/task-header-actions";
import type { TaskLaunchConfigItem } from "@/components/tasks/task-launch-config-section";
import type { TaskRunsHistoryLabels } from "@/components/tasks/task-runs-history-section";
import type { TaskActivityEventKind } from "@/lib/db/schema";
import type {
  CheckStrictness,
  ExecutionPreset,
  HumanGateAutonomy,
  PromotionTrigger,
} from "@/lib/runs/execution-policy";
import type { resolveTaskLaunchConfig } from "@/lib/runs/task-launch-config";
import type { TaskDetailData } from "@/lib/queries/task-detail";
import type { loadTaskDetailPageData } from "@/lib/queries/task-detail-page";

import { getLocale, getTranslations } from "next-intl/server";

import {
  buildDeliveryStrategyLabels,
  deliveryStrategyMessageKey,
} from "@/components/runs/delivery-strategy-label";
import { buildTaskReturnActionLabels } from "@/components/tasks/task-return-labels";
import { ASSIGNED_QUESTION_BLOCKER_REASONS } from "@/lib/hitl-assigned-question-view";
import { formatTokenCount } from "@/lib/runs/cost-summary-facts";
import { expandExecutionPolicy } from "@/lib/runs/execution-policy";

type TaskDetail = Pick<TaskDetailData, "totals" | "completionRefusal"> & {
  task: Pick<TaskDetailData["task"], "status" | "source" | "triageConfidence"> &
    Partial<Pick<TaskDetailData["task"], "assignedAgent" | "flowId" | "flowRef" | "assignedAgentLinkId">>;
};
type TaskLaunchConfig = Awaited<ReturnType<typeof resolveTaskLaunchConfig>>;

const EXECUTION_PRESET_LABEL: Record<ExecutionPreset, string> = {
  supervised: "execPresetSupervised",
  assisted: "execPresetAssisted",
  unattended: "execPresetUnattended",
};

const EXECUTION_CHECKS_LABEL: Record<CheckStrictness, string> = {
  strict: "execChecksStrict",
  advisory: "execChecksAdvisory",
  skip: "execChecksSkip",
};

const EXECUTION_HUMAN_GATE_LABEL: Record<HumanGateAutonomy, string> = {
  stop: "execHumanGateStop",
  auto_pass: "execHumanGateAutoPass",
};

const EXECUTION_PROMOTION_LABEL: Record<PromotionTrigger, string> = {
  manual: "execPromotionManual",
  auto_on_ready: "execPromotionAuto",
};

export async function buildTaskDetailTranslations({
  detail,
  launchConfig,
  latestPrNumber,
  qualification,
}: {
  detail: TaskDetail;
  launchConfig: TaskLaunchConfig;
  latestPrNumber: number | null | undefined;
  qualification: NonNullable<
    Awaited<ReturnType<typeof loadTaskDetailPageData>>
  >["qualification"];
}) {
  const [
    tProduct,
    t,
    tLaunch,
    tQualification,
    tBoard,
    tTiming,
    tRun,
    tRunStatus,
    tStructuredAsk,
    tWorkbench,
    locale,
  ] = await Promise.all([
    getTranslations("productWorkspace"),
    getTranslations("taskDetail"),
    getTranslations("launch"),
    getTranslations("taskQualification"),
    getTranslations("board"),
    getTranslations("runTiming"),
    getTranslations("run"),
    getTranslations("run.runStatus"),
    getTranslations("structuredAsk"),
    getTranslations("workbench"),
    getLocale(),
  ]);

  const graphLabels: FlowGraphViewLabels = {
    title: tWorkbench("graph.title"),
    empty: tWorkbench("graph.empty"),
    currentNode: tWorkbench("graph.currentNode"),
    declaredGateSummary: tWorkbench("graph.declaredGateSummary"),
    gateSummary: tWorkbench("graph.gateSummary"),
    blockingGateSummary: tWorkbench("graph.blockingGateSummary"),
    node: {
      Pending: tWorkbench("graph.node.Pending"),
      Running: tWorkbench("graph.node.Running"),
      Succeeded: tWorkbench("graph.node.Succeeded"),
      Failed: tWorkbench("graph.node.Failed"),
      NeedsInput: tWorkbench("graph.node.NeedsInput"),
      Reworked: tWorkbench("graph.node.Reworked"),
      Stale: tWorkbench("graph.node.Stale"),
    },
    role: {
      agent: tWorkbench("graph.role.agent"),
      command: tWorkbench("graph.role.command"),
      check: tWorkbench("graph.role.check"),
      judge: tWorkbench("graph.role.judge"),
      human: tWorkbench("graph.role.human"),
      form: tWorkbench("graph.role.form"),
      terminal: tWorkbench("graph.role.terminal"),
      other: tWorkbench("graph.role.other"),
    },
    edge: {
      success: tWorkbench("graph.edge.success"),
      default: tWorkbench("graph.edge.default"),
      rework: tWorkbench("graph.edge.rework"),
      reject: tWorkbench("graph.edge.reject"),
      takeover: tWorkbench("graph.edge.takeover"),
      approve: tWorkbench("graph.edge.approve"),
      other: tWorkbench("graph.edge.other"),
    },
  };

  const diffLabels = {
    title: tWorkbench("diff.title"),
    empty: tWorkbench("diff.empty"),
    error: tWorkbench("diff.error"),
    changedFiles: tWorkbench("diff.changedFiles"),
    bodyUnavailable: tWorkbench("diff.bodyUnavailable"),
    added: tWorkbench("diff.added"),
    removed: tWorkbench("diff.removed"),
    displayMode: tWorkbench("diff.displayMode"),
    rich: tWorkbench("diff.rich"),
    raw: tWorkbench("diff.raw"),
    filterFiles: tWorkbench("diff.filterFiles"),
    filterFilesPlaceholder: tWorkbench("diff.filterFilesPlaceholder"),
    filterNoMatches: tWorkbench("diff.filterNoMatches"),
    showFiles: tWorkbench("diff.showFiles"),
    hideFiles: tWorkbench("diff.hideFiles"),
    refresh: tWorkbench("diff.refresh"),
    viewMode: tWorkbench("diff.viewMode"),
    split: tWorkbench("diff.split"),
    unified: tWorkbench("diff.unified"),
    truncated: tWorkbench("diff.truncated"),
  };

  const timelineLabels = {
    empty: t("timelineEmpty"),
    formerUser: t("formerUser"),
    system: t("systemActor"),
    mentionNotSummonable: t("mentionNotSummonable"),
    viaLibrarian: t("viaLibrarian"),
    event: {
      task_created: t("event.taskCreated"),
      comment_added: t("event.commentAdded"),
      task_mentioned: t("event.taskMentioned"),
      relation_added: t("event.relationAdded"),
      relation_removed: t("event.relationRemoved"),
      run_launched: t("event.runLaunched"),
      triage_set: t("event.triageSet"),
      triage_requeued: t("event.triageRequeued"),
      agent_quarantined: t("event.agentQuarantined"),
      experiment_concluded: t("event.experimentConcluded"),
      run_pr_merged: t("event.runPrMerged"),
      evaluation_decided: t("event.evaluationDecided"),
      agent_summon_suppressed: t("event.agentSummonSuppressed"),
      statement_accepted: t("event.statementAccepted"),
      clarification_requested: t("event.clarificationRequested"),
      clarification_answered: t("event.clarificationAnswered"),
      clarification_cancelled: t("event.clarificationCancelled"),
      task_completed: t("event.taskCompleted"),
      delivery_completion_not_applied: t("event.deliveryCompletionNotApplied"),
      backlog_admitted: t("event.backlogAdmitted"),
      source_detached: t("event.sourceDetached"),
      execution_target_changed: t("event.executionTargetChanged"),
    } satisfies Record<TaskActivityEventKind, string>,
  };

  const artifactLabels = {
    report: {
      report: tRun("reportDelivery.report"),
      review: tRun("reportDelivery.review"),
      accepted: tRun("reportDelivery.accepted"),
    },
    notDelivered: t("notDelivered"),
    merged: t("mergedLocally"),
    pr: {
      open: tRun("prOpen"),
      merged: tRun("prMerged"),
      closed: tRun("prClosed"),
      conflicts: tRun("prConflicts"),
      reopen: tRun("prReopen"),
    },
  };

  const showGitDelivery = !launchConfig?.assignedAgent ||
    (launchConfig.assignedAgent.eligible && launchConfig.assignedAgent.workspace === "worktree");
  const launchExecutionPolicy = launchConfig && (!launchConfig.assignedAgent || launchConfig.assignedAgent.eligible)
    ? expandExecutionPolicy(launchConfig.executionPolicy)
    : null;
  const launchConfigItems: TaskLaunchConfigItem[] = launchConfig
    ? [
        {
          label: launchConfig.assignedAgent
            ? tBoard("executionTarget")
            : t("lcFlow"),
          value: launchConfig.assignedAgent
            ? `${tBoard("agentTarget")} · ${launchConfig.assignedAgent.name}`
            : (launchConfig.flow?.refId ?? "—"),
          help: launchConfig.assignedAgent
            ? tBoard("editTargetExclusiveHint")
            : t("lcHelpFlow"),
        },
        {
          label: t("lcRunner"),
          value: launchConfig.runner
            ? `${launchConfig.runner.id} · ${launchConfig.runner.model}`
            : "—",
          help: t("lcHelpRunner"),
        },
        {
          label: t("lcBaseBranch"),
          value: launchConfig.assignedAgent?.workspace === "none" || launchConfig.assignedAgent?.eligible === false
            ? "—" : launchConfig.baseBranch,
          help: t("lcHelpBaseBranch"),
        },
        {
          label: t("lcTargetBranch"),
          value: showGitDelivery ? launchConfig.targetBranch : "—",
          help: t("lcHelpTargetBranch"),
        },
        {
          label: t("lcDeliveryStrategy"),
          value: showGitDelivery
            ? tLaunch(
                deliveryStrategyMessageKey(launchConfig.deliveryPolicy.strategy),
              )
            : "—",
          help: t("lcHelpDeliveryStrategy"),
        },
        {
          label: t("lcExecutionPreset"),
          value: launchExecutionPolicy
            ? tLaunch(EXECUTION_PRESET_LABEL[launchExecutionPolicy.preset])
            : "—",
          help: t("lcHelpExecutionPreset"),
        },
        {
          label: t("lcChecks"),
          value: launchExecutionPolicy
            ? tLaunch(EXECUTION_CHECKS_LABEL[launchExecutionPolicy.checks])
            : "—",
          help: t("lcHelpChecks"),
        },
        {
          label: t("lcHumanGate"),
          value: launchExecutionPolicy
            ? tLaunch(
                EXECUTION_HUMAN_GATE_LABEL[launchExecutionPolicy.humanGate],
              )
            : "—",
          help: t("lcHelpHumanGate"),
        },
        {
          label: t("lcPromotionTrigger"),
          value: !showGitDelivery
            ? "—"
            : launchConfig.assignedAgent
              ? tLaunch(launchConfig.deliveryPolicy.trigger === "auto_on_ready" ? "triggerAutoOnReady" : "triggerManual")
              : launchExecutionPolicy
                ? tLaunch(EXECUTION_PROMOTION_LABEL[launchExecutionPolicy.promotion])
                : "—",
          help: t("lcHelpPromotionTrigger"),
        },
      ]
    : [];

  const headerActionLabels: TaskHeaderActionsLabels = {
    runAgainUnavailable: t("runAgainUnavailable"),
    launchFirst: detail.task.assignedAgentLinkId ? tBoard("launchFirst") : t("launchFirst"),
    launchBlocked: t("launchBlocked"),
    openRun: t("action.openRun"),
    respond: t("action.respond"),
    openReview: t("action.openReview"),
    openPr: t("action.openPr", { number: latestPrNumber ?? "?" }),
    completeTask: t("completeTask"),
    completingTask: t("completingTask"),
    completeTaskFailed: t("completeTaskFailed"),
    acceptResult: t("acceptResult"),
    acceptingResult: t("acceptingResult"),
    runAgain: t("runAgain"),
    startNewAttempt: t("startNewAttempt"),
    startNewAttemptHint: t("startNewAttemptHint"),
    viewResult: t("action.viewResult"),
    statusAbandoned: t("status.Abandoned"),
    priorityLow: tBoard("priorityLow"),
    priorityNormal: tBoard("priorityNormal"),
    priorityHigh: tBoard("priorityHigh"),
    priorityUrgent: tBoard("priorityUrgent"),
    queuePause: tBoard("queuePause"),
    queueResume: tBoard("queueResume"),
    queuePaused: tBoard("queuePaused"),
    editErrorGeneric: tBoard("editErrorGeneric"),
    runAgent: t("runAgent"),
    sendToTriage: t("sendToTriage"),
    allowTriageReassignment: t("allowTriageReassignment"),
    allowTriageReassignmentHint: t("allowTriageReassignmentHint", {
      target: detail.task.assignedAgent?.name ?? detail.task.flowRef ?? (detail.task.flowId ? tLaunch("flow") : "—"),
    }),
    agentActionBusy: t("agentActionBusy"),
    agentPickerLabel: t("agentPickerLabel"),
    agentActionFailed: t("agentActionFailed"),
    backlogAdmitted: tQualification("backlogAdmitted"),
    moreActions: t("moreActions"),
    follow: t("follow"),
    unfollow: t("unfollow"),
    followBusy: t("followBusy"),
  };

  const runsHistoryLabels: TaskRunsHistoryLabels = {
    title: t("runsTitle"),
    countBadge: t("runsCount", { count: detail.totals.runCount }),
    tokensLine: t("runsTokensLine", {
      total: formatTokenCount(locale, detail.totals.tokenTotal),
      input: formatTokenCount(locale, detail.totals.inputTokens),
      output: formatTokenCount(locale, detail.totals.outputTokens),
      cache: formatTokenCount(
        locale,
        detail.totals.cacheReadTokens + detail.totals.cacheCreationTokens,
      ),
    }),
    empty: t("runsEmpty"),
    attempt: t("runsAttempt"),
    legacyAttempt: t("runsLegacyAttempt"),
    agent: t("runsAgent"),
    flow: tBoard("executionTarget"),
    agentTarget: tBoard("agentTarget"),
    runnerModel: t("runsRunnerModel"),
    status: t("runsStatus"),
    delivery: t("runsDelivery"),
    duration: tTiming("duration"),
    execution: tTiming("execution"),
    tokenTotal: t("runsTokenTotal"),
    started: t("runsStarted"),
    ended: t("runsEnded"),
    links: t("runsLinks"),
    open: t("runsOpen"),
    resolvingBadge: t("resolvingBadge"),
    returnedFrom: t("returnedFrom"),
    strategies: buildDeliveryStrategyLabels((key) => tLaunch(key)),
    durationUnits: {
      h: tTiming("units.h"),
      min: tTiming("units.min"),
      s: tTiming("units.s"),
    },
    artifactLabels,
  };

  const userClarificationLabels = {
    title: t("clarificationsTitle"),
    blocking: t("clarificationBlocking"),
    nonBlocking: t("clarificationNonBlocking"),
    requestedBy: t("clarificationRequestedBy"),
    recipient: t("clarificationRecipient"),
    reason: t("clarificationReason"),
    open: t("clarificationOpen"),
    answered: t("clarificationAnswered"),
    cancelled: t("clarificationCancelled"),
    superseded: t("clarificationSuperseded"),
    answer: t("clarificationAnswer"),
    submit: t("clarificationSubmit"),
    cancel: t("clarificationCancel"),
    recipientUnavailable: t("clarificationRecipientUnavailable"),
    chooseBoolean: t("clarificationChooseBoolean"),
    yes: t("clarificationYes"),
    note: tStructuredAsk("note"),
    viaToken: tStructuredAsk("viaToken"),
    no: t("clarificationNo"),
  };

  const relationsLabels = {
    title: t("relationsTitle"),
    openForm: t("relationsOpenForm"),
    empty: t("relationsEmpty"),
    add: t("relationsAdd"),
    adding: t("relationsAdding"),
    numberPlaceholder: t("relationsNumberPlaceholder"),
    searchPlaceholder: t("relationsSearchPlaceholder"),
    searchNoResults: t("relationsSearchNoResults"),
    remove: t("relationsRemove"),
    kindOut: {
      blocks: t("relationKind.blocks"),
      depends_on: t("relationKind.dependsOn"),
      parent_of: t("relationKind.parentOf"),
      requires: t("relationKind.requires"),
    },
    kindIn: {
      blocks: t("relationKindInverse.blocks"),
      depends_on: t("relationKindInverse.dependsOn"),
      parent_of: t("relationKindInverse.parentOf"),
      requires: t("relationKindInverse.requires"),
    },
    errorConfig: t("relationsErrorConfig"),
    errorNotFound: t("relationsErrorNotFound"),
    errorForbidden: t("errorForbidden"),
    errorGeneric: t("errorGeneric"),
  };

  const composerLabels = {
    placeholder: t("composerPlaceholder"),
    submit: t("composerSubmit"),
    submitting: t("composerSubmitting"),
    hint: t("composerHint"),
    errorConfig: t("composerErrorConfig"),
    errorForbidden: t("errorForbidden"),
    errorTimeout: t("composerErrorTimeout"),
    errorGeneric: t("errorGeneric"),
    mentionListLabel: t("composerMentionListLabel"),
    mentionMatchCount: t("composerMentionMatchCount"),
  };

  const headerLabels: TaskDetailHeaderLabels = {
    statusBadge:
      qualification?.backlogAdmission === "available"
        ? tQualification("incomingTask")
        : t(`status.${detail.task.status}`),
    sourceKindLabel: detail.task.source
      ? t.has(`sourceKind.${detail.task.source.kind}`)
        ? t(`sourceKind.${detail.task.source.kind}`)
        : detail.task.source.kind
      : "",
    sourceDetach: {
      detach: t("sourceDetach"),
      title: t("sourceDetachTitle"),
      body: t("sourceDetachBody"),
      cancel: tRun("cancel"),
      confirm: t("sourceDetachConfirm"),
      detaching: t("sourceDetaching"),
      error: t("sourceDetachFailed"),
    },
    triaged: t("triaged"),
    flagged: t("flagged"),
    confidence:
      detail.task.triageConfidence != null
        ? t("confidence", {
            value: Math.round(detail.task.triageConfidence * 100),
          })
        : null,
    headerActions: headerActionLabels,
    artifactLabels,
    resultCard: {
      title: t("resultTitle"),
      recordedExecutor: t("recordedExecutor"),
      currentAssignee: t("currentAssignee"),
      resolvingRun: t("resolvingRun"),
      resolvingUnknown: t("resolvingUnknown"),
      openChanges: t("openChanges"),
      openRun: t("action.openRun"),
      reportTitle: t("reportReviewTitle"),
      reportAcceptedBadge: t("reportAcceptedBadge"),
      reportPendingAcceptance: t("reportPendingAcceptance"),
      reportEvidenceRestricted: t("reportEvidenceRestricted"),
      reportOutcomeIncomplete: t("reportOutcomeIncomplete"),
      reportRevision: t("reportRevision"),
      evidenceArtifactsLabel: t("evidenceArtifactsLabel"),
      verificationChecksLabel: t("verificationChecksLabel"),
      verificationStatus: {
        passed: t("verificationStatus.passed"),
        failed: t("verificationStatus.failed"),
        skipped: t("verificationStatus.skipped"),
        not_run: t("verificationStatus.not_run"),
      },
      verificationSources: {
        observed: t("verificationObserved"),
        reported: t("verificationReported"),
      },
      acceptResult: t("acceptResult"),
      acceptingResult: t("acceptingResult"),
      acceptFailed: t("completeTaskFailed"),
    },
    returnAction: await buildTaskReturnActionLabels(),
    completionRefused: detail.completionRefusal
      ? t("completionRefused", {
          reason: t(`refusalReason.${detail.completionRefusal.reason}`),
        })
      : null,
    statementShowFull: t("statementShowFull"),
    clarificationHistory: {
      openRun: t("action.openRun"),
      openSuccessorRun: t("openSuccessorRun"),
      reasonLabels: Object.fromEntries(
        ASSIGNED_QUESTION_BLOCKER_REASONS.map((reason) => [
          reason, tRun(`assignedQuestion.blockers.${reason}`),
        ]),
      ),
      dispositionLabels: {
        resume: tRun("assignedQuestion.dispositions.resume.label"),
        new_attempt: tRun("assignedQuestion.dispositions.new_attempt.label"),
        record_only: tRun("assignedQuestion.dispositions.record_only.label"),
      },
      outcomeLabels: {
        pending: t("continuationOutcome.pending"),
        queued: t("continuationOutcome.queued"),
        continued: t("continuationOutcome.continued"),
        refused: t("continuationOutcome.refused"),
        skipped: t("continuationOutcome.skipped"),
        terminal: t("continuationOutcome.terminal"),
      },
      answer: t("clarificationAnswer"),
      awaiting: t("awaitingClarification"),
      question: t("clarificationQuestion"),
      viaToken: tStructuredAsk("viaToken"),
      title: t("clarificationsTitle"),
    },
    userClarifications: userClarificationLabels,
    relations: relationsLabels,
  };

  return {
    t,
    tProduct,
    tQualification,
    tRunStatus,
    locale,
    graphLabels,
    diffLabels,
    timelineLabels,
    launchConfigItems,
    headerLabels,
    runsHistoryLabels,
    composerLabels,
  };
}
