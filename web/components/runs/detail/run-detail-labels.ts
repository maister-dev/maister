import type { EvidenceGraphLabels } from "@/components/board/evidence-graph";
import type { FlowGraphViewLabels } from "@/components/board/flow-graph-view";
import type { CapabilityProfilePanelLabels } from "@/components/board/panels/capability-profile-panel";
import type { FlowSettingsPanelLabels } from "@/components/board/panels/flow-settings-panel";
import type { TimelineLabels } from "@/components/board/run-timeline";
import type { AgentRunCenterLabels } from "@/components/runs/agent-run-center";
import type { FlowRunCenterLabels } from "@/components/runs/flow-run-center";
import type { ReviewPanelLabels } from "@/components/runs/review-panel";
import type {
  RunInspectorChangeSummary,
  RunInspectorChildRunsLabels,
  RunInspectorLabels,
} from "@/components/runs/run-inspector";
import type { RunPublicResultLabels } from "@/components/runs/run-public-result-panel";
import type { RunShellLabels } from "@/components/runs/run-shell";
import type { TerminalCauseLabels } from "@/components/runs/terminal-cause-notice";
import type { FileTreeLabels } from "@/components/workbench/file-tree";
import type {
  RunDiffLabels,
  RunDiffReviewContext,
  RunDiffScopeLabels,
} from "@/components/workbench/run-diff";
import type { WorkbenchTabsLabels } from "@/components/workbench/workbench-tabs";
import type { EnforcementSnapshotEntry } from "@/lib/db/schema";
import type { loadRunDetailLayoutData } from "@/lib/queries/run-detail/run-detail-loader";
import type { ResultStatus } from "@/lib/run-results/types";
import type { InspectorActionId } from "@/lib/runs/inspector-actions";
import type { RunStatusKey } from "@/lib/runs/run-status-tone";
import type { WorkbenchRunStatus } from "@/lib/workbench-lifecycle/policy";

import { getLocale, getTranslations } from "next-intl/server";

import {
  CRASH_RECOVER_DECISION,
  CRASHED_REWORK_CLAIM_DECISION,
  FAILED_REWORK_CLAIM_DECISION,
  OPERATOR_INTERRUPT_DECISION,
  REVIEW_REWORK_CLAIM_DECISION,
  TURN_LOST_DECISION,
} from "@/lib/flows/graph/attempt-decisions";
import { buildDeliveryStrategyLabels } from "@/components/runs/delivery-strategy-label";
import { buildTaskReturnActionLabels } from "@/components/tasks/task-return-labels";
import { RUN_STATUS_KEYS } from "@/lib/runs/run-status-tone";

type LoadedRunDetailOk = Extract<
  Awaited<ReturnType<typeof loadRunDetailLayoutData>>,
  { kind: "ok" }
>;

export function offersTakeover(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") return false;
  const s = schema as { review?: boolean; allowedDecisions?: string[] };

  return Boolean(s.review) && (s.allowedDecisions ?? []).includes("takeover");
}

export function staleSummaryText(
  summary: Record<string, unknown> | null,
): string | null {
  if (summary === null) return null;
  const count = summary.count;

  if (typeof count === "number" && count > 0) {
    return String(count);
  }

  return "!";
}

export function formatTokens(locale: string, value: number): string {
  return new Intl.NumberFormat(locale).format(value);
}

export function workbenchRunStatus(status: string): WorkbenchRunStatus {
  const statuses: readonly WorkbenchRunStatus[] = [
    "Pending",
    "Running",
    "NeedsInput",
    "NeedsInputIdle",
    "HumanWorking",
    "Review",
    "Crashed",
    "Done",
    "Abandoned",
    "Failed",
  ];

  return statuses.includes(status as WorkbenchRunStatus)
    ? (status as WorkbenchRunStatus)
    : "Failed";
}

export function unavailableChangeSummary(
  reason: string,
): RunInspectorChangeSummary {
  return {
    fileCount: 0,
    additions: 0,
    deletions: 0,
    unavailable: true,
    unavailableReason: reason,
    files: [],
  };
}

export async function buildRunDetailTranslations(loaded: LoadedRunDetailOk) {
  const { detail, productPresentation, initialChildPage, syncPanel } = loaded;

  const [
    t,
    locale,
    tAsk,
    productText,
    tRunStatus,
    tActivity,
    tOperational,
    tEvidence,
    tReadiness,
    tWorkbench,
    tLifecycle,
    tCommon,
    tTiming,
    tLaunch,
  ] = await Promise.all([
    getTranslations("run"),
    getLocale(),
    getTranslations("structuredAsk"),
    productPresentation ? getTranslations("productWorkspace") : null,
    getTranslations("run.runStatus"),
    getTranslations("agentActivity"),
    getTranslations("operationalAgents"),
    getTranslations("evidence"),
    getTranslations("readiness"),
    getTranslations("workbench"),
    getTranslations("workbenchLifecycle"),
    getTranslations("common"),
    getTranslations("runTiming"),
    getTranslations("launch"),
  ]);

  const runStatusLabels = Object.fromEntries(
    RUN_STATUS_KEYS.map((key) => [key, tRunStatus(key)]),
  ) as Record<RunStatusKey, string>;

  const runKindLabels: Record<"flow" | "agent" | "scratch", string> = {
    flow: t("runKindLabels.flow"),
    agent: t("runKindLabels.agent"),
    scratch: t("runKindLabels.scratch"),
  };

  const deliveryStrategyLabels = buildDeliveryStrategyLabels((key) =>
    tLaunch(key),
  );
  const deliveryPushLabels = {
    never: tLaunch("pushNever"),
    on_success: tLaunch("pushOnSuccess"),
  } as const;
  const deliveryTriggerLabels = {
    manual: tLaunch("triggerManual"),
    auto_on_ready: tLaunch("triggerAutoOnReady"),
  } as const;
  const executionPresetLabels = {
    supervised: t("execPolicySupervised"),
    assisted: t("execPolicyAssisted"),
    unattended: t("execPolicyUnattended"),
    custom: t("execPolicyCustom"),
  } as const;

  const resultStatusLabels: Record<ResultStatus, string> = {
    pending: t("publicResultStatusPending"),
    valid: t("publicResultStatusValid"),
    absent: t("publicResultStatusAbsent"),
    missing: t("publicResultStatusMissing"),
    stale: t("publicResultStatusStale"),
    invalid: t("publicResultStatusInvalid"),
    unavailable: t("publicResultStatusUnavailable"),
  };

  const publicResultLabels: RunPublicResultLabels = {
    title: t("publicResultTitle"),
    schemaRef: t("publicResultSchemaRef"),
    revision: t("publicResultRevision"),
    superseded: t("publicResultSuperseded"),
    collected: t("publicResultCollected"),
    notCollected: t("publicResultNotCollected"),
    value: t("publicResultValue"),
    noValue: t("publicResultNoValue"),
    completedWithoutPromotion: t("publicResultNoPromotion"),
    failureReason: t("publicResultFailureReason"),
    status: resultStatusLabels,
  };

  const inspectorChildRunsLabels: RunInspectorChildRunsLabels = {
    title: t("spawnedRunsTitle", { count: initialChildPage.totalCount }),
    asRun: t("subtreeAsRun"),
    status: runStatusLabels,
    resultStatus: resultStatusLabels,
  };

  const evidenceLabels: EvidenceGraphLabels = {
    title: tEvidence("title"),
    empty: tEvidence("empty"),
    noMatches: tEvidence("noMatches"),
    clearFilters: tEvidence("clearFilters"),
    openPayload: tEvidence("openPayload"),
    close: tEvidence("close"),
    filterNode: tEvidence("filterNode"),
    filterKind: tEvidence("filterKind"),
    filterState: tEvidence("filterState"),
    filterAny: tEvidence("filterAny"),
    filterItem: tEvidence("filterItem"),
    stateCurrent: tEvidence("stateCurrent"),
    stateStale: tEvidence("stateStale"),
    stateSuperseded: tEvidence("stateSuperseded"),
    stateFailed: tEvidence("stateFailed"),
    stateSkipped: tEvidence("stateSkipped"),
    kindTaskInput: tEvidence("kindTaskInput"),
    kindNodeAttempt: tEvidence("kindNodeAttempt"),
    kindArtifact: tEvidence("kindArtifact"),
    kindGate: tEvidence("kindGate"),
    kindDecision: tEvidence("kindDecision"),
    artifactKindMutationReport: tEvidence("artifactKindMutationReport"),
    artifactKindPlan: tEvidence("artifactKindPlan"),
  };

  const workbenchTabLabels: WorkbenchTabsLabels = {
    files: tWorkbench("tab.files"),
    diff: tWorkbench("tab.diff"),
    evidence: tWorkbench("tab.evidence"),
    timeline: tWorkbench("tab.timeline"),
  };

  const workbenchFilesLabels: FileTreeLabels = {
    empty: tWorkbench("files.empty"),
    loadError: tWorkbench("files.loadError"),
    treeLabel: tWorkbench("files.treeLabel"),
    retry: tCommon("retry"),
  };

  const workbenchDiffLabels: RunDiffLabels = {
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

  const workbenchDiffScopeLabels: RunDiffScopeLabels = {
    label: tWorkbench("diff.scope.label"),
    run: tWorkbench("diff.scope.run"),
    review: tWorkbench("diff.scope.review"),
    sinceLastReview: tWorkbench("diff.scope.sinceLastReview"),
    lastNode: tWorkbench("diff.scope.lastNode"),
    uncommitted: tWorkbench("diff.scope.uncommitted"),
  };

  const flowGraphLabels: FlowGraphViewLabels = {
    title: tWorkbench("graph.title"),
    empty: tWorkbench("graph.empty"),
    currentNode: tWorkbench("graph.currentNode"),
    declaredGateSummary: tWorkbench("graph.declaredGateSummary"),
    gateSummary: tWorkbench("graph.gateSummary"),
    blockingGateSummary: tWorkbench("graph.blockingGateSummary"),
    node: {
      Pending: tWorkbench("graph.node.Pending"),
      Running: tWorkbench("graph.node.Running"),
      Waiting: t("nodeStatus.Waiting"),
      Succeeded: tWorkbench("graph.node.Succeeded"),
      Failed: tWorkbench("graph.node.Failed"),
      NeedsInput: tWorkbench("graph.node.NeedsInput"),
      Reworked: tWorkbench("graph.node.Reworked"),
      Stale: tWorkbench("graph.node.Stale"),
    },
    restricted: tWorkbench("graph.restricted"),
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

  const settingsClassLabel: Record<EnforcementSnapshotEntry["class"], string> =
    {
      mcps: t("settingsClassMcps"),
      tools: t("settingsClassTools"),
      skills: t("settingsClassSkills"),
      restrictions: t("settingsClassRestrictions"),
      permissionMode: t("settingsClassPermissionMode"),
      workspaceAccess: t("settingsClassWorkspaceAccess"),
      hooks: t("settingsClassHooks"),
    };

  const settingsLabels: FlowSettingsPanelLabels = {
    title: t("settingsTitle"),
    declaredIntentNote: t("settingsDeclaredIntentNote"),
    verdictEnforced: t("settingsVerdictEnforced"),
    verdictInstructed: t("settingsVerdictInstructed"),
    verdictRefused: t("settingsVerdictRefused"),
    noConstraints: t("settingsNoConstraints"),
    refusalReason: t("settingsRefusalReason"),
    classLabel: (cls) => settingsClassLabel[cls],
  };

  const capabilityLabels: CapabilityProfilePanelLabels = {
    title: t("capabilityTitle"),
    subtitle: t("capabilitySubtitle"),
    digestLabel: t("capabilityDigest"),
    revisionLabel: t("capabilityRevision"),
    enforcedLabel: t("capabilityEnforced"),
    instructedLabel: t("capabilityInstructed"),
    refusedLabel: t("capabilityRefused"),
    cleanupFailedLabel: t("capabilityCleanupFailed"),
    trustThirdParty: t("capabilityThirdParty"),
    noProfiles: t("capabilityNoProfiles"),
    classLabel: (c) => c,
  };

  const resolvedSetLabels = {
    title: t("resolvedSet.title"),
    flowRevision: t("resolvedSet.flowRevision"),
    flowOrigin: t("resolvedSet.flowOrigin"),
    capabilities: t("resolvedSet.capabilities"),
    mcps: t("resolvedSet.mcps"),
    empty: t("resolvedSet.empty"),
    origin: {
      authored: t("resolvedSet.origin.authored"),
      git: t("resolvedSet.origin.git"),
    },
    withheld: t("resolvedSet.withheld"),
    provenance: {
      binding: t("resolvedSet.provenance.binding"),
      precedence: t("resolvedSet.provenance.precedence"),
    },
    withheldReason: {
      "platform-untrusted": t("resolvedSet.withheldReason.platformUntrusted"),
      "exec-untrusted-stdio": t(
        "resolvedSet.withheldReason.execUntrustedStdio",
      ),
      "agent-unsupported-transport": t(
        "resolvedSet.withheldReason.agentUnsupportedTransport",
      ),
    },
  };

  const gateDiffReviewLabels: RunDiffReviewContext["labels"] = {
    composerPlaceholder: tWorkbench("diff.review.composerPlaceholder"),
    composerSubmit: tWorkbench("diff.review.submit"),
    composerCancel: tWorkbench("diff.review.cancel"),
    reply: tWorkbench("diff.review.reply"),
    edit: tWorkbench("diff.review.edit"),
    delete: tWorkbench("diff.review.delete"),
    resolve: tWorkbench("diff.review.resolve"),
    unresolve: tWorkbench("diff.review.unresolve"),
    resolved: tWorkbench("diff.review.resolved"),
    iteration: tWorkbench("diff.review.iteration"),
    expand: tWorkbench("diff.review.expand"),
    collapse: tWorkbench("diff.review.collapse"),
    outdatedTitle: tWorkbench("diff.review.outdatedTitle"),
    sideOld: tWorkbench("diff.review.sideOld"),
    sideNew: tWorkbench("diff.review.sideNew"),
    error: tWorkbench("diff.review.error"),
  };

  const reviewLabels: ReviewPanelLabels = {
    promoteTo: t("promoteTo"),
    promotionMode: t("promotionMode"),
    readinessReady: t("readinessReady"),
    readinessBlocked: t("readinessBlocked"),
    prLink: t("prLink"),
    targetDrift: t("targetDrift"),
    promoteAnyway: t("promoteAnyway"),
    diffTruncated: t("diffTruncated"),
    promoteTruncated: t("promoteTruncated"),
    promotionMerge: t("promotionMerge"),
    promotionRebaseMerge: t("promotionRebaseMerge"),
    promotionPullRequest: t("promotionPullRequest"),
    promotionAiRebaseMerge: t("promotionAiRebaseMerge"),
    behindAhead: syncPanel?.aheadBehind
      ? t("behindAhead", {
          behind: syncPanel.aheadBehind.behind,
          ahead: syncPanel.aheadBehind.ahead,
        })
      : "",
    syncBranch: t("syncBranch"),
    syncInProgress: syncPanel?.sync.inProgress
      ? t("syncInProgress", { phase: syncPanel.sync.inProgress.phase })
      : "",
    promotionInProgress: t("promotionInProgress"),
    promotionInProgressHint: t("promotionInProgressHint"),
    operationTakingLonger: t("operationTakingLonger"),
    resolveWithAgent: t("resolveWithAgent"),
    autoFinalize: t("autoFinalize"),
    autoFinalizeHint: t("autoFinalizeHint"),
  };

  const terminalCauseCopy = t.raw("terminalCause") as Omit<
    TerminalCauseLabels,
    "codes"
  >;
  const terminalCauseLabels: TerminalCauseLabels = {
    ...terminalCauseCopy,
    codes: (t.raw("failure") as Pick<TerminalCauseLabels, "codes">).codes,
  };

  const timelineLabels: TimelineLabels = {
    failure: t.raw("failure"),
    title: t("timelineTitle"),
    staleGate: t("staleGate"),
    currentGate: t("currentGate"),
    rerunRequired: t("rerunRequired"),
    handoff: t("handoff"),
    claimedBy: t("claimedBy"),
    elapsed: t("elapsed"),
    returnedCommits: t("returnedCommits"),
    returnedDiff: t("returnedDiff"),
    assignmentLedger: t("assignmentLedger"),
    assignmentActor: t("assignmentActor"),
    assignmentSystemActor: t("assignmentSystemActor"),
    duration: t("duration"),
    tokenTotal: t("tokenTotal"),
    empty: t("timelineEmpty"),
    decisionLabel: (d) =>
      d === "approve"
        ? t("decisionApprove")
        : d === "rework"
          ? t("decisionRework")
          : d === "takeover"
            ? t("takeOver")
            : d === CRASH_RECOVER_DECISION
              ? t("decisionCrashRecover")
              : d === TURN_LOST_DECISION
                ? t("decisionTurnLost")
                : d === REVIEW_REWORK_CLAIM_DECISION
                  ? t("decisionReviewReworkClaim")
                  : d === FAILED_REWORK_CLAIM_DECISION
                    ? t("decisionFailedReworkClaim")
                    : d === CRASHED_REWORK_CLAIM_DECISION
                      ? t("decisionCrashedReworkClaim")
                      : d === OPERATOR_INTERRUPT_DECISION
                        ? t("decisionOperatorInterrupt")
                        : d,
  };

  const agentRunCenterLabels: AgentRunCenterLabels = {
    failure: t.raw("failure"),
    title: t("agentCenterTitle"),
    subtitle: t("agentCenterSubtitle"),
    status: t("agentCenterStatus"),
    runner: t("agentCenterRunner"),
    latestActivity: t("agentCenterLatestActivity"),
    noActivity: t("agentCenterNoActivity"),
    evidence: t("agentCenterEvidence"),
    terminal: t("agentCenterTerminal"),
    reviewChanges: t("agentCenterReviewChanges"),
    openDiff: t("agentCenterOpenDiff"),
  };

  const flowRunCenterLabels: FlowRunCenterLabels = {
    failure: t.raw("failure"),
    title: t("flowCenterTitle"),
    fullscreen: t("flowCenterFullscreen"),
    closeFullscreen: t("flowCenterCloseFullscreen"),
    reviewChanges: t("flowCenterReviewChanges"),
    nodes: t("flowCenterNodes"),
    selectedNode: t("flowCenterSelectedNode"),
    currentNode: t("flowCenterCurrentNode"),
    status: t("flowCenterStatus"),
    attempt: t("flowCenterAttempt"),
    attempts: t("flowCenterAttempts"),
    gates: t("flowCenterGates"),
    artifacts: t("flowCenterArtifacts"),
    hitl: t("flowCenterHitl"),
    review: t("flowCenterReview"),
    readiness: t("flowCenterReadiness"),
    failed: t("flowCenterFailed"),
    reworked: t("flowCenterReworked"),
    openThreads: t("flowCenterOpenThreads"),
    outdatedThreads: t("flowCenterOutdatedThreads"),
    options: t("flowCenterOptions"),
    tokens: t("flowCenterTokens"),
    prompt: t("flowCenterPrompt"),
    promptCopy: t("flowCenterPromptCopy"),
    noGraph: t("flowCenterNoGraph"),
    noNode: t("flowCenterNoNode"),
    nodeStatus: {
      Pending: t("nodeStatus.Pending"),
      Running: t("nodeStatus.Running"),
      Succeeded: t("nodeStatus.Succeeded"),
      Failed: t("nodeStatus.Failed"),
      NeedsInput: t("nodeStatus.NeedsInput"),
      Reworked: t("nodeStatus.Reworked"),
      Stale: t("nodeStatus.Stale"),
      Skipped: t("nodeStatus.Skipped"),
    },
    transcript: {
      title: t("transcript.title"),
      empty: t("transcript.empty"),
      thinking: t("transcript.thinking"),
      rawEvent: t("transcript.rawEvent"),
      input: t("transcript.input"),
      result: t("transcript.result"),
      copy: t("transcript.copy"),
      copied: t("transcript.copied"),
      toolCount: "{name} ×{count}",
    },
  };

  const shellLabels: RunShellLabels = {
    runStatus: t("headerRunStatus"),
    branch: t("headerBranch"),
    changes: t("headerChanges"),
    changesUnavailable: t("headerChangesUnavailable"),
    changedFiles: t("headerChangedFilesUnit"),
    openInspector: t("headerOpenInspector"),
    closeInspector: t("headerCloseInspector"),
    task: t("headerTask"),
    budgetWarn: t("headerBudgetWarn"),
    ...(detail.queueReason
      ? { queueReason: t(`queueReason.${detail.queueReason}`) }
      : {}),
    review: t("flowCenterReviewChanges"),
    promote: t("inspectorActionPromote"),
    promotionStarted: t("promotionStarted"),
    targetDrift: t("targetDrift"),
    prChip: {
      open: t("prOpen"),
      merged: t("prMerged"),
      closed: t("prClosed"),
      conflicts: t("prConflicts"),
      reopen: t("prReopen"),
    },
  };

  const inspectorLabels: RunInspectorLabels = {
    overview: t("inspectorOverview"),
    changes: t("inspectorChanges"),
    flow: t("inspectorFlow"),
    actions: t("inspectorActions"),
    noChanges: t("inspectorNoChanges"),
    unavailable: t("inspectorUnavailable"),
    viewDiff: t("inspectorViewDiff"),
    viewSource: t("inspectorViewSource"),
    binary: t("inspectorBinary"),
    disabled: t("inspectorDisabled"),
    stale: t("inspectorStale"),
  };

  const costLabels = {
    tokenTotal: t("tokenTotal"),
    inputTokens: t("inputTokens"),
    outputTokens: t("outputTokens"),
    cacheReadTokens: t("cacheReadTokens"),
    cacheCreationTokens: t("cacheCreationTokens"),
    resumeTax: t("resumeTax"),
  };

  const inspectorActionLabels: Record<InspectorActionId, string> = {
    stop: t("inspectorActionStop"),
    recover: t("inspectorActionRecover"),
    snapshotCommit: t("inspectorActionSnapshotCommit"),
    exportBranch: t("inspectorActionExportBranch"),
    handoffBranch: t("inspectorActionHandoffBranch"),
    discardChanges: tLifecycle("action.discardChanges"),
    update: tLifecycle("action.update"),
    openPr: tLifecycle("action.openPr"),
    finalizePr: tLifecycle("action.finalizePr"),
    reattach: tLifecycle("action.reattach"),
    promote: t("inspectorActionPromote"),
    promotePullRequest: t("inspectorActionPromotePullRequest"),
    archive: t("inspectorActionArchive"),
    drop: t("inspectorActionDrop"),
  };

  return {
    t,
    locale,
    tAsk,
    productText,
    tActivity,
    tOperational,
    tEvidence,
    tReadiness,
    tWorkbench,
    tTiming,
    runStatusLabels,
    runKindLabels,
    deliveryStrategyLabels,
    deliveryPushLabels,
    deliveryTriggerLabels,
    executionPresetLabels,
    resultStatusLabels,
    publicResultLabels,
    inspectorChildRunsLabels,
    evidenceLabels,
    workbenchTabLabels,
    workbenchFilesLabels,
    workbenchDiffLabels,
    workbenchDiffScopeLabels,
    flowGraphLabels,
    settingsLabels,
    capabilityLabels,
    resolvedSetLabels,
    gateDiffReviewLabels,
    reviewLabels,
    returnActionLabels: loaded.canReturn ? await buildTaskReturnActionLabels() : null,
    terminalCauseLabels,
    timelineLabels,
    agentRunCenterLabels,
    flowRunCenterLabels,
    shellLabels,
    inspectorLabels,
    costLabels,
    inspectorActionLabels,
  };
}
