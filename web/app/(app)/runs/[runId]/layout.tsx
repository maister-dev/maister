import type { ReactElement, ReactNode } from "react";

import { notFound, redirect } from "next/navigation";

import { ResultWorkspace } from "@/components/product-workspace/result-workspace";
import { loadProductTaskHandoff } from "@/lib/product-workspace/task-material";
import { listProductArtifactLinks } from "@/lib/product-workspace/artifact-read";
import { getWorkspaceMode } from "@/lib/product-workspace/preferences";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { RunTranscriptHistory } from "@/components/runs/run-transcript-history";
import { loadTaskLaunchIntegrityLimit } from "@/lib/tasks/launch-events";
import { RunFindingsPanel } from "@/components/runs/run-findings-panel";
import { NativeInputInspectionPanel } from "@/components/runs/native-input-inspection";
import { loadNativeInputForUser } from "@/lib/orchestrator/native-input-read";
import { loadRunScheduledRequest } from "@/lib/agents/activity-queries";
import { ScheduledRequestEvidence } from "@/components/agents/scheduled-request-evidence";
import { AgentRetryControl } from "@/components/agents/agent-retry-control";
import { RunOutcome, type RunNextAction } from "@/components/runs/run-outcome";
import { loadOperationalOutcome } from "@/lib/run-results/operational-projection";
import { WorkspaceIntegrityNotice } from "@/components/runs/workspace-integrity-notice";
import { OperationalRunResult } from "@/components/runs/operational-run-result";
import {
  CRASH_RECOVER_DECISION,
  CRASHED_REWORK_CLAIM_DECISION,
  FAILED_REWORK_CLAIM_DECISION,
  OPERATOR_INTERRUPT_DECISION,
  REVIEW_REWORK_CLAIM_DECISION,
  TURN_LOST_DECISION,
} from "@/lib/flows/graph/attempt-decisions";
import { readServerClockMs } from "@/lib/server-clock";
import { getDb } from "@/lib/db/client";
import { readPersonalReviewAnswer } from "@/lib/services/personal-hitl-review";
import { loadRunTimings } from "@/lib/queries/run-timing";
import { loadRunPublicResult } from "@/lib/runs/run-result-dto";
import {
  RunPublicResultPanel,
  type RunPublicResultLabels,
} from "@/components/runs/run-public-result-panel";
import { AssignmentActions } from "@/components/board/assignment-actions";
import { PendingHitlFocusRestorer } from "@/components/board/pending-hitl-focus-restorer";
import { buttonRecipe } from "@/components/ui/primitives";
import { RunResultsAndChecksView } from "@/components/workbench/run-results-and-checks";
import { type EvidenceGraphLabels } from "@/components/board/evidence-graph";
import { type FlowGraphViewLabels } from "@/components/board/flow-graph-view";
import { FlowGraphViewSection } from "@/components/board/flow-graph-view-section";
import {
  CapabilityProfilePanel,
  type CapabilityProfileNodeView,
  type CapabilityProfilePanelLabels,
} from "@/components/board/panels/capability-profile-panel";
import {
  FlowSettingsPanel,
  type FlowSettingsPanelLabels,
} from "@/components/board/panels/flow-settings-panel";
import { RunHitlResponse } from "@/components/board/run-hitl-response";
import { RunTakeoverActions } from "@/components/board/run-takeover-actions";
import { NodeInterruptTrigger } from "@/components/runs/node-interrupt-trigger";
import { RunContinuationActions } from "@/components/runs/run-continuation-actions";
import {
  RunTimeline,
  type TimelineEntry,
  type TimelineLabels,
} from "@/components/board/run-timeline";
import { RunRecoverActions } from "@/components/runs/run-recover-actions";
import { loadFailedNodeRestartTarget } from "@/lib/runs/failed-node-restart";
import {
  TerminalCauseNotice,
  type TerminalCauseLabels,
} from "@/components/runs/terminal-cause-notice";
import {
  AgentRunCenter,
  type AgentRunCenterLabels,
  shouldRenderAgentRunCenter,
} from "@/components/runs/agent-run-center";
import { AgentRunTranscript } from "@/components/runs/agent-run-transcript";
import { isLiveRunStatus } from "@/lib/runs/live-inspector";
import {
  FlowRunCenter,
  type FlowRunCenterLabels,
} from "@/components/runs/flow-run-center";
import { LiveRunInspector } from "@/components/runs/live-run-inspector";
import {
  RunIsolationInspector,
  type RunIsolationInspectorLabels,
} from "@/components/runs/run-isolation-inspector";
import { readRunIsolationProjectionForViewer } from "@/lib/execution-isolation/run-projection-access";
import { RunWaitCard } from "@/components/runs/run-wait-card";
import { RunAutonomousDecisions } from "@/components/runs/run-autonomous-decisions";
import { latestRunWaitId } from "@/lib/waits/session";
import { RunLiveRefresh } from "@/components/runs/run-live-refresh";
import { RunPeekController } from "@/components/runs/run-peek-controller";
import { AttentionPageScope } from "@/components/attention/attention-page-scope";
import { shouldRenderAgentRunCenter } from "@/components/runs/agent-run-center";
import {
  buildRunChecksAndOutcome,
  buildRunShellHeaderMeta,
  RunDetailPrimaryResult,
  RunDetailTerminalAndCrash,
  RunDetailTopBanners,
} from "@/components/runs/detail/run-detail-center";
import {
  RunDetailHandoffSection,
  RunDetailPendingHitlCards,
} from "@/components/runs/detail/run-detail-hitl-section";
import {
  buildInspectorModel,
  RunDetailInspector,
} from "@/components/runs/detail/run-detail-inspector";
import {
  buildRunDetailTranslations,
  unavailableChangeSummary,
} from "@/components/runs/detail/run-detail-labels";
import { RunDetailWorkbench } from "@/components/runs/detail/run-detail-workbench";
import { RunLiveRefresh } from "@/components/runs/run-live-refresh";
import { RunOutcome } from "@/components/runs/run-outcome";
import { RunPeekController } from "@/components/runs/run-peek-controller";
import { RunShell } from "@/components/runs/run-shell";
import { RunSourceUnavailable } from "@/components/runs/run-source-unavailable";
import { getSessionUser } from "@/lib/authz";
import { reposRoot, worktreesRoot } from "@/lib/instance-config";
import {
  formatProjectRepoPath,
  formatRunWorktreePath,
} from "@/lib/project-path-display";
import { loadRunDetailLayoutData } from "@/lib/queries/run-detail/run-detail-loader";
import { isLiveRunStatus } from "@/lib/runs/live-inspector";
import { runChangesHref, runReviewHref } from "@/lib/runs/run-query-state";

type LayoutProps = {
  children: ReactNode;
  params: Promise<{ runId: string }>;
};

// The persistent run-detail boundary (ADR-066 / FINDING A): a nested layout
// receives `params` but NOT `searchParams`, and Next preserves it across child
// soft-navigations that only change the query string. ALL runId-scoped heavy
// loads live here via `loadRunDetailLayoutData` so a `?file=`/`?wb=`/`?diffview=`
// change re-renders ONLY the child page — never these loaders.
export default async function RunDetailLayout({
  children,
  params,
}: LayoutProps): Promise<ReactElement> {
  const { runId } = await params;

  const user = await getSessionUser();

  if (!user) redirect("/login");

  const loaded = await loadRunDetailLayoutData(user, runId);

  if (loaded.kind === "not_found") notFound();
  if (loaded.kind === "source_unavailable") return RunSourceUnavailable();

  try {
    await authorizeProjectScratchRun(getDb(), runId, user.id, "readBoard", {
      allowMissingScratchRowForNonScratch: true,
      authMode: "session",
    });
  } catch (error) {
    if (
      isRunUnavailableError(error) ||
      (isMaisterError(error) && error.code === "UNAUTHORIZED")
    ) {
      notFound();
    }
    throw error;
  }

  const role =
    user.role === "admin"
      ? "owner"
      : await getProjectRole(user.id, detail.projectId);

  // Hide existence from non-members (mirrors the project board page).
  if (!role) notFound();
  try {
    await assertRunKnowledgeDisclosure(
      getDb(),
      { kind: "user", userId: user.id },
      runId,
    );
  } catch (error) {
    if (isRunKnowledgeUnavailable(error)) return RunSourceUnavailable();
    throw error;
  }
  const structuredAskIds = detail.pendingHitls
    .filter(({ schema }) => structuredAskDeclaration(schema) !== undefined)
    .map(({ hitlRequestId }) => hitlRequestId);
  const structuredAsks = new Map<string, NonNullable<Awaited<ReturnType<typeof projectSessionRunStructuredAsk>>>>();
  if (structuredAskIds.length) {
    const db = getDb();
    const rows = await db.select({ id: hitlRequests.id, schema: hitlRequests.schema, response: hitlRequests.response })
      .from(hitlRequests).where(and(eq(hitlRequests.runId, runId), inArray(hitlRequests.id, structuredAskIds)));
    await Promise.all(rows.map(async ({ id, schema, response }) => {
      const definition = await projectSessionRunStructuredAsk(db, user.id, { runId, projectId: detail.projectId }, schema, response);

      if (definition) structuredAsks.set(id, definition);
    }));
  }
  const waitId =
    detail.runKind === "flow" ? await latestRunWaitId(detail.runId) : null;

  const canAct = role === "owner" || role === "admin" || role === "member";
  // The consensus draft download serves agent output that can quote repository
  // files; its payload route requires `readRepoFiles`, so the link follows it.
  const canReadRepoFiles = projectRolesForActions(["readRepoFiles"]).includes(
    role,
  );
  const canRetryIsolationVerification =
    detail.runKind === "scratch"
      ? await authorizeProjectScratchRun(getDb(), runId, user.id, "recoverRun", {
          authMode: "session",
        }).then(
          () => true,
          () => false,
        )
      : projectRolesForActions(["recoverRun"]).includes(role);
  const [t, locale, mode, tAsk, personalReview] = await Promise.all([
    getTranslations("run"),
    getLocale(),
    getWorkspaceMode(user.id),
    getTranslations("structuredAsk"),
    canReadRepoFiles && detail.runKind === "flow" ? readPersonalReviewAnswer(getDb(), runId) : null,
  ]);
  const productPresentation = mode === "product" && canReadRepoFiles;
  const productText = productPresentation
    ? await getTranslations("productWorkspace")
    : null;
  const productRunner = productPresentation
    ? (await loadActiveRunSession(getDb(), detail.runId))?.runnerSnapshot
    : null;

  let nativeInput: NativeInputInspection | null = null;

  if (canReadRepoFiles) {
    try {
      nativeInput = await loadNativeInputForUser(getDb(), user.id, runId);
    } catch (error) {
      if (isRunKnowledgeUnavailable(error)) return RunSourceUnavailable();
      throw error;
    }
  }

  const artifactLinks = productPresentation
    ? await listProductArtifactLinks(detail.runId)
    : [];
  const handoff =
    productPresentation && canAct && detail.projectId
      ? await loadProductTaskHandoff(detail.projectSlug, detail.runId)
      : undefined;
  const scheduledRequest = canReadRepoFiles
    ? await loadRunScheduledRequest(getDb(), runId, detail.projectId)
    : null;
  const { timeline, costSummary } = await getRunTimelineAndCostSummary(runId);
  const settings = await getRunSettings(runId);
  const capabilityProfiles = await getRunCapabilityProfiles(runId);
  const resolvedSet = await getRunResolvedCapabilitySet(runId);
  const evidence = canReadRepoFiles ? await readOptionalRunEvidence(runId, detail.projectId) : null;
  const verification =
    canReadRepoFiles && detail.runKind === "flow"
      ? await getFlowRunVerification(runId, detail.projectId)
      : null;
  // M39 Stream B (ADR-107): provenance for a flow that came from a centralized
  // local-package cut — "from <package> @ <version>". Null otherwise.
  const packageProvenance = await getRunPackageProvenance(runId);
  // Seed the inspector's live, paginated child-run list.
  const initialChildPage = await readRunPeekChildren(user.id, runId, {});
  const childRuns = initialChildPage.items;
  const tRunStatus = await getTranslations("run.runStatus");
  const runStatusLabels = Object.fromEntries(
    RUN_STATUS_KEYS.map((key) => [key, tRunStatus(key)]),
  ) as Record<RunStatusKey, string>;
  const inspectorChildRuns: RunInspectorChildRun[] = childRuns.map((child) => ({
    runId: child.runId,
    status: child.status,
    taskRef: child.taskRef,
    label: child.label,
    // ADR-165: null for a child that publishes no public result — the row then
    // renders no glyph at all.
    resultStatus: child.resultStatus,
  }));
  // ADR-165 (T8.1/T8.2): the run's own public result, and the labels the panel
  // and the child glyphs share. `null` means "render no panel".
  const tActivity = await getTranslations("agentActivity");
  const publicResult = await loadRunPublicResult(getDb(), runId, {
    kind: "user",
    userId: user.id,
  });
  const isOperational =
    detail.agentKind === "operational" ||
    publicResult?.operationalOutcome != null;
  const rawOperational = isOperational
    ? (publicResult?.operationalOutcome ??
      (await loadOperationalOutcome(
        getDb(),
        runId,
        {
          kind: "user",
          userId: user.id,
        },
        { includeEvidence: canReadRepoFiles },
      )))
    : null;
  const operational =
    rawOperational && !canReadRepoFiles && rawOperational.cleanup
      ? {
          ...rawOperational,
          cleanup: { ...rawOperational.cleanup, evidenceIds: [] },
        }
      : rawOperational;
  const tOperational = await getTranslations("operationalAgents");
  const admissionLimit =
    detail.status === "Pending" && detail.taskNumber !== null
      ? await loadTaskLaunchIntegrityLimit(getDb(), runId)
      : undefined;
  const runIntegrityLimit =
    admissionLimit ??
    (!isOperational ? detail.terminalCause?.integrityLimit : undefined);

  const hasOperationalResult =
    operational?.state === "terminal" || isLiveRunStatus(detail.status);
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
    // Render the title string server-side (same RSC→Client serialization
    // reason): the inspector renders `inspectorChildRuns` (length ===
    // childRuns.length).
    title: t("spawnedRunsTitle", { count: initialChildPage.totalCount }),
    asRun: t("subtreeAsRun"),
    status: runStatusLabels,
    resultStatus: resultStatusLabels,
  };
  const tEvidence = await getTranslations("evidence");
  const tReadiness = await getTranslations("readiness");
  const tWorkbench = await getTranslations("workbench");
  const tLifecycle = await getTranslations("workbenchLifecycle");
  const tCommon = await getTranslations("common");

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

  // M22 (ADR-064): the flow-graph view for a flow run — compiled topology +
  // authored layout from the manifest presentation section + initial node
  // statuses, all server-state. Scratch runs have no flow graph and skip it.
  let flowGraphData: {
    topology: ReturnType<typeof buildGraphTopology>;
    layout: Record<string, { x: number; y: number }>;
    statuses: RunNodeStatuses;
    nodeTooltips: Record<string, string>;
    labels: FlowGraphViewLabels;
    tabLabels: WorkbenchTabsLabels;
    filesLabels: FileTreeLabels;
    diffLabels: RunDiffLabels;
  } | null = null;

  if (detail.runKind === "flow") {
    const loadedM = await loadRunManifest(runId);

    if (loadedM?.compatible) {
      const compiled = compileManifest(loadedM.manifest);
      const topology = buildGraphTopology(compiled);
      const graphLayout = presentationLayout(loadedM.manifest);
      const nodeStatuses = await getRunNodeStatusesFromTimeline(runId, timeline);

      flowGraphData = {
        topology,
        layout: graphLayout,
        statuses: nodeStatuses,
        nodeTooltips: buildFlowNodeTooltipsFromManifest(loadedM.manifest),
        labels: flowGraphLabels,
        tabLabels: workbenchTabLabels,
        filesLabels: workbenchFilesLabels,
        diffLabels: workbenchDiffLabels,
      };
    }
  }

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
    // Capability classes are already human-readable ref ids — identity label.
    classLabel: (c) => c,
  };

  const resolvedSetLabels: ResolvedCapabilitySetLabels = {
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

  const capabilityNodes: CapabilityProfileNodeView[] =
    capabilityProfiles?.nodes.map((n) => ({
      nodeId: n.nodeId,
      nodeType: n.nodeType,
      profileDigest: n.plan.profileDigest,
      resolvedRevisions: n.plan.resolvedRevisions.map((rev) => ({
        refId: rev.refId,
        kind: rev.kind,
        sha: rev.sha,
        trustStatus: rev.trustStatus,
      })),
      enforcedClasses: n.plan.enforcedClasses,
      instructedClasses: n.plan.instructedClasses,
      refusedClasses: n.plan.refusedClasses,
      cleanupFailed: n.plan.cleanup.status === "failed",
    })) ?? [];

  const canClaim =
    detail.status === "NeedsInput" &&
    (!detail.addressedCheckout || canReadRepoFiles) &&
    offersTakeover(detail.pendingHitl?.schema);
  const isHumanWorking = detail.status === "HumanWorking";
  // ADR-161: an interrupt is only offered on a live flow run. The route
  // re-derives every admission term server-side, so this is presentation only.
  const canInterruptNode =
    detail.status === "Running" &&
    detail.runKind === "flow" &&
    detail.currentStepId !== null;

  // ADR-071 Task 13: review-gate panel data — thread counts + the RunDiff
  // review context. Computed ONLY when the pending gate is a human review
  // gate (one threads query + at most one diff prep, per the D5 perf rule);
  // every other run pays nothing.
  const hasReviewGate = isFlowReviewGate(detail.runKind, detail.pendingHitl);
  // ADR-137: the Plan-review parent leads the pending list; its children are
  // shown in the parent's decision order and numbered against it.
  const planReviewParent = detail.pendingHitl
    ? planReviewParentFromSchema(detail.pendingHitl.schema)
    : null;
  const planDecisionOrder = new Map(
    (planReviewParent?.decisions ?? []).map((decision, index) => [
      decision.id,
      index,
    ]),
  );
  const planDecisionIdOf = (
    pendingHitl: (typeof detail.pendingHitls)[number],
  ): string | null =>
    pendingHitl.kind === "decision_request"
      ? (planReviewDecisionFromSchema(pendingHitl.schema)?.decisionId ?? null)
      : null;
  const pendingPlanDecisionIds = detail.pendingHitls.flatMap((pendingHitl) => {
    const decisionId = planDecisionIdOf(pendingHitl);

    return decisionId ? [decisionId] : [];
  });
  const planDecisionOrdinal = (
    pendingHitl: (typeof detail.pendingHitls)[number],
  ): number | null => {
    const decisionId = planDecisionIdOf(pendingHitl);

    return decisionId === null
      ? null
      : (planDecisionOrder.get(decisionId) ?? null);
  };
  const planDecisionPositionOf = (
    pendingHitl: (typeof detail.pendingHitls)[number],
  ): { index: number; total: number } | null => {
    const ordinal = planDecisionOrdinal(pendingHitl);

    return ordinal === null || !planReviewParent
      ? null
      : { index: ordinal + 1, total: planReviewParent.decisionCount };
  };
  // A Plan decision card leads with its own question, so the row prompt
  // ("Plan decision required: …") is not repeated above it.
  const isPlanDecisionCard = (
    pendingHitl: (typeof detail.pendingHitls)[number],
  ): boolean =>
    pendingHitl.kind === "decision_request" &&
    planReviewDecisionFromSchema(pendingHitl.schema) !== null;
  const secondaryPendingHitls = detail.pendingHitls
    .slice(1)
    .map((pendingHitl, position) => ({ pendingHitl, position }))
    .sort(
      (left, right) =>
        (planDecisionOrdinal(left.pendingHitl) ?? -1) -
          (planDecisionOrdinal(right.pendingHitl) ?? -1) ||
        left.position - right.position,
    )
    .map(({ pendingHitl }) => pendingHitl);
  let reviewGateCounts: ReviewThreadCounts | null = null;
  let gateDiffReview: RunDiffReviewContext | undefined;
  const flowResultDegradations: FlowResultDegradationCode[] = [];

  // M30 (ADR-082): pre-review dirty detection — no auto-commit, the gate is
  // never blocked. Best-effort: a gone/non-git worktree simply hides the
  // banner.
  let dirtySummary: DirtySummary | null = null;

  if (
    hasReviewGate &&
    (detail.status === "NeedsInput" || detail.status === "NeedsInputIdle")
  ) {
    if (detail.worktreePath !== null && !detail.addressedCheckout) {
      try {
        const porcelain = await statusPorcelain({
          worktreePath: detail.worktreePath,
        });
        const summary = computeDirtySummary(porcelain);

        dirtySummary = summary.total > 0 ? summary : null;
      } catch {
        dirtySummary = null;
        flowResultDegradations.push("dirty-summary-unavailable");
      }
    } else if (detail.addressedCheckout && canReadRepoFiles) {
      try {
        const uncommitted = await getRunChangeSummary({
          runId: detail.runId,
          scope: "uncommitted",
        });

        if (uncommitted && uncommitted.files.length > 0) {
          const files = uncommitted.files.map((entry) => ({
            path: entry.path,
            states: [
              entry.status === "added" ? "untracked" : "unstaged",
            ] as DirtySummary["files"][number]["states"],
          }));
          const untracked = files.filter((file) =>
            file.states.includes("untracked"),
          ).length;

          dirtySummary = {
            files,
            staged: 0,
            unstaged: files.length - untracked,
            untracked,
            total: files.length,
          };
        }
      } catch {
        dirtySummary = null;
        flowResultDegradations.push("dirty-summary-unavailable");
      }
    }
  }

  if (hasReviewGate) {
    reviewGateCounts = await getReviewGateThreadCounts(
      detail.runId,
      detail.projectId,
      "review",
    );

    gateDiffReview = {
      currentUserId: user.id,
      // Composing requires answerHitl (member+, same predicate the routes
      // enforce) AND an actually-open gate: HumanWorking parks the pending
      // hitl row but closes the write window (service guard allow-list).
      canComment: canAct && PENDING_HITL_RUN_STATUS.has(detail.status),
      labels: {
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
      },
    };
  }

  // M18/M34: the base→run→target review surface for workspace-backed runs at
  // `Review`. Scratch keeps its conversation-specific promote affordance.
  const showReview =
    detail.status === "Review" &&
    (detail.runKind === "flow" || detail.runKind === "agent") &&
    (!detail.addressedCheckout || canReadRepoFiles);
  let reviewData: Awaited<ReturnType<typeof buildReviewPanelData>> | null =
    null;
  let reviewReadiness = null;
  let syncPanel: Awaited<ReturnType<typeof buildRunSyncPanelData>> | null =
    null;
  const syncAttempt =
    !isOperational && (detail.runKind === "flow" || detail.runKind === "agent")
      ? await loadLatestRunSyncAttempt(detail.runId)
      : null;

  if (showReview) {
    try {
      reviewData = detail.addressedCheckout
        ? await buildAddressedReviewPanelData(detail)
        : await buildReviewPanelData(detail);
    } catch (err) {
      // A derivation failure that is not a clean legacy-relaunch case (e.g. the
      // worktree is gone): fall back to the relaunch state rather than crash.
      if (isMaisterError(err)) {
        const fallbackPolicy =
          detail.deliveryPolicySnapshot ??
          deliveryPolicyFromLegacyPromotionMode({
            projectPromotionMode: detail.promotionMode,
            projectMainBranch: detail.targetBranch ?? detail.projectMainBranch,
          });

        reviewData = {
          baseBranch: detail.baseBranch,
          baseCommit: detail.baseCommit,
          targetBranch: null,
          reviewedTargetCommit: null,
          promotionMode: fallbackPolicy.strategy,
          deliveryPolicy: fallbackPolicy,
          diff: EMPTY_DIFF,
          driftDetected: false,
          legacyNeedsRelaunch: !detail.addressedCheckout,
          addressedReviewUnavailable: Boolean(detail.addressedCheckout),
        };
        flowResultDegradations.push("review-diff-fallback");
      } else {
        throw err;
      }
    }

    reviewReadiness =
      verification?.rollup ??
      (await getRunReadiness(detail.runId, detail.projectId));

    // ADR-141: behind/ahead + branch-sync dialog seed. Only when a
    // real target + worktree are known (never for the legacy-relaunch fallback).
    if (
      reviewData &&
      reviewData.promotionMode !== "publish_branch" &&
      !reviewData.legacyNeedsRelaunch &&
      reviewData.targetBranch
    ) {
      const inProgress =
        syncAttempt && !syncAttempt.settled
          ? { phase: syncAttempt.phase }
          : null;

      if (!detail.addressedCheckout && detail.parentRepoPath !== null) {
        syncPanel = await buildRunSyncPanelData({
          parentRepoPath: detail.parentRepoPath,
          branch: detail.branch,
          targetBranch: reviewData.targetBranch,
          syncRunnerId: detail.syncRunnerId,
          inProgress,
        });
      } else if (detail.addressedCheckout) {
        const catalog = await loadAddressedRunnerCatalog(getDb()).catch(
          () => [],
        );

        syncPanel = {
          aheadBehind: null,
          sync: {
            runnerOptions: catalog.map((entry) => ({
              id: entry.id,
              label: `${entry.adapter} · ${entry.model}`,
            })),
            defaultRunnerId: detail.syncRunnerId,
            inProgress,
          },
        };
      }
    }
  }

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
    // Pre-resolved server-side: ReviewPanel is a client component, and RSC
    // cannot serialize a function across the boundary.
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
    // A decision this map does not know renders as its RAW snake_case token, so
    // every provenance decision needs an arm here AND a key in both catalogs.
    // Covers ADR-160/161/175/177/228 provenance markers.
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
  // ADR-208: union-based execution replaces the summed attempt durations.
  const [runTiming, tTiming] = await Promise.all([
    loadRunTimings(getDb(), [detail.runId]).then((m) => m.get(detail.runId)),
    getTranslations("runTiming"),
  ]);

  const nowMs = readServerClockMs();
  const flowResultDto = buildFlowRunResultReadModel({
    run: {
      runId: detail.runId,
      projectId: detail.projectId,
      projectSlug: detail.projectSlug,
      taskNumber: detail.taskNumber,
      taskRef: detail.taskRef,
      status: detail.status,
      startedAt: detail.startedAt,
      endedAt: detail.endedAt,
      currentStepId: detail.currentStepId,
      branch: detail.branch,
      agent: detail.agent,
      runKind: detail.runKind,
      recoverable: detail.recoverable,
      takeoverOwnerUserId: detail.takeoverOwnerUserId,
      ttlState: detail.ttlState,
      effectiveRemovalAt: detail.effectiveRemovalAt,
      archived: detail.archived,
      pruned: detail.pruned,
      baseBranch: detail.baseBranch,
      baseCommit: detail.baseCommit,
      targetBranch: detail.targetBranch,
      prUrl: detail.prUrl,
      prNumber: detail.prNumber,
    },
    graph: flowGraphData
      ? {
          topology: flowGraphData.topology,
          layout: flowGraphData.layout,
          statuses: flowGraphData.statuses,
        }
      : null,
    timeline,
    evidence: evidence?.graph ?? { nodes: [], edges: [] },
    readiness: verification?.rollup ?? null,
    cost: costSummary,
    settings,
    pendingHitl: detail.pendingHitl,
    dirtySummary,
    review: reviewData
      ? {
          baseBranch: reviewData.baseBranch,
          baseCommit: reviewData.baseCommit,
          targetBranch: reviewData.targetBranch,
          reviewedTargetCommit: reviewData.reviewedTargetCommit,
          promotionMode: reviewData.promotionMode,
          deliveryPolicy: reviewData.deliveryPolicy,
          diff: reviewData.diff,
          driftDetected: reviewData.driftDetected,
          legacyNeedsRelaunch: reviewData.legacyNeedsRelaunch,
        }
      : null,
    reviewGate: {
      active: hasReviewGate,
      canComment: canAct && PENDING_HITL_RUN_STATUS.has(detail.status),
      threadCounts: reviewGateCounts,
    },
    capabilityNodes,
    resolvedCapabilitySet: resolvedSet,
    degradations: flowResultDegradations,
    nowMs,
    flowResultDto,
    inspectorChangeScope,
    changeSummary: loadedChangeSummary,
    changeSummaryUnavailable,
    isCutoverHistory,
    attentionProjects,
  } = loaded;
  const { t, productText, tActivity, shellLabels } = translations;

  const showAgentCenter =
    isOperational || shouldRenderAgentRunCenter(flowResultDto);
  const hasWorkbench = !!flowGraph || showAgentCenter || isCutoverHistory;
  const wallDurationMs = detail.endedAt
    ? Math.max(0, detail.endedAt.getTime() - detail.startedAt.getTime())
    : Math.max(0, nowMs - detail.startedAt.getTime());
  const displayWorktreePath = formatRunWorktreePath(
    detail.worktreePath,
    worktreesRoot(),
  );
  const displayParentRepoPath = formatProjectRepoPath(
    detail.parentRepoPath,
    reposRoot(),
  );
  const reviewDiffHref = runReviewHref(detail.runId);
  const deliveryHref =
    hasWorkbench && !isOperational
      ? runChangesHref(`/runs/${detail.runId}`)
      : "#review-panel";
  const changeSummary = changeSummaryUnavailable
    ? unavailableChangeSummary(t("inspectorUnavailable"))
    : loadedChangeSummary;

  const inspectorModel = buildInspectorModel({
    loaded,
    translations,
    userId: user.id,
    showAgentCenter,
    displayWorktreePath,
    wallDurationMs,
    reviewDiffHref,
    deliveryHref,
  });

  const {
    checksSummary,
    attention,
    requestCheck,
    reviewOwnsChecks,
    nextAction,
    outcomeSummary,
    hasOperationalResult,
  } = buildRunChecksAndOutcome({
    loaded,
    translations,
    hasWorkbench,
    deliveryHref,
    hasHeaderPromotionOperation: Boolean(
      inspectorModel.headerPromotionOperation,
    ),
  });

  const {
    interruptControl,
    hasFlowHeading,
    currentStepHasHeader,
    projectFlow,
    policyBadge,
    detailActions,
    headerStop,
    shellTitle,
    shellSubtitle,
  } = buildRunShellHeaderMeta({ loaded, translations, runId });

  const primaryResult = (
    <RunDetailPrimaryResult
      attention={attention}
      hasOperationalResult={hasOperationalResult}
      interruptControl={interruptControl}
      loaded={loaded}
      reviewOwnsChecks={reviewOwnsChecks}
      showAgentCenter={showAgentCenter}
      translations={translations}
      user={user}
    />
  );
  const detailActions = projectFlow
    ? viewerLifecycleActions.filter((action) => action !== "stop")
    : viewerLifecycleActions;
  const headerStop =
    projectFlow &&
    viewerLifecycleActions.includes("stop") &&
    projectRolesForActions(["recoverRun"]).includes(role) ? (
      <WorkbenchLifecycleActions
        actions={["stop"]}
        runId={runId}
        runKind="flow"
        stopLabel={t("headerStopRun")}
        variant="detail"
      />
    ) : null;
  const gateRows = new Set(
    [
      ...(evidence?.results.checks ?? []),
      ...(evidence?.results.previous ?? []),
    ].map((row) => row.id),
  );
  const checksSummary = verification ? (
    <ReadinessSummary
      labels={{
        state: {
          ready: tReadiness("recordedClear"),
          none: tReadiness("noChecks"),
          excluded: tReadiness("policyExcluded"),
          unevaluated: tReadiness("unevaluated"),
          unknown: tReadiness("verificationUnknown"),
          blocked: tReadiness("blocked"),
          stale: tReadiness("stale"),
          failed: tReadiness("failed"),
          waiting: tReadiness("waiting"),
          overridden: tReadiness("overridden"),
        },
        summary: tReadiness("flowVerification"),
        reasons: tReadiness("reasons"),
      }}
      reasons={verification.reasons.map((reason) => {
        if (reason.kind === "artifact")
          return {
            id: `artifact:${reason.id}`,
            explanation: tReadiness("missingEvidence", {
              id: reason.id,
            }),
            nextAction: tReadiness("produceEvidence"),
          };

        const { status } = reason;

        return {
          id: `gate:${reason.rowId}`,
          explanation: tReadiness(`gateDetails.${status}.reason`, {
            id: reason.id,
          }),
          nextAction: tReadiness(`gateDetails.${status}.nextAction`),
          evidence:
            hasWorkbench &&
            status !== "pending" &&
            status !== "running" &&
            gateRows.has(`gate:${reason.rowId}`) ? (
              <FlowChecksLink
                workbench
                label={tReadiness("viewGateEvidence", { id: reason.id })}
                rowId={reason.rowId}
              />
            ) : null,
        };
      })}
      state={verification.state}
    />
  ) : null;
  const reviewOwnsChecks = !!(showReview && reviewData && reviewReadiness);
  const hasFlowHeading =
    !!flowGraphData && !isOperational && flowResultDto.graph.kind === "ready";
  const attention =
    verification &&
    (verification.state === "failed" ||
      verification.state === "stale" ||
      verification.state === "blocked") ? (
      <FlowChecksLink
        label={`${tReadiness("flowVerification")} · ${tReadiness(verification.state)}`}
        workbench={hasWorkbench}
      />
    ) : null;

  function requestCheck(rowId?: string): ReactNode {
    if (!rowId) return null;
    const reachable = hasWorkbench
      ? gateRows.has(`gate:${rowId}`)
      : verification?.reasons.some(
          (r) => r.kind === "gate" && r.rowId === rowId,
        );

    return reachable ? (
      <FlowChecksLink
        label={tReadiness("requestCheck")}
        rowId={rowId}
        workbench={hasWorkbench}
      />
    ) : null;
  }
  const primaryResult =
    flowGraphData || showAgentCenter ? (
      <section className="min-w-0 max-w-full" data-testid="run-primary-result">
        {flowGraphData && !isOperational ? (
          <FlowRunCenter
            askViewer={{ id: user.id, canAct }}
            checksLink={reviewOwnsChecks ? null : attention}
            graphView={
              <FlowGraphViewSection
                heightClassName="h-[var(--flow-canvas-height,420px)]"
                labels={flowGraphData.labels}
                layout={flowGraphData.layout}
                nodeTooltips={flowGraphData.nodeTooltips}
                runContext={{
                  runId: detail.runId,
                  initialStatuses: flowGraphData.statuses.nodes,
                  currentStepId: flowGraphData.statuses.currentStepId,
                  runStatus: detail.status,
                  restrictedNodeIds: settings
                    ? settings.nodes
                        .filter((n) => n.classes.length > 0)
                        .map((n) => n.nodeId)
                    : [],
                }}
                topology={flowGraphData.topology}
              />
            }
            interruptControl={interruptControl}
            labels={flowRunCenterLabels}
            locale={locale}
            restartTarget={
              restartTarget && {
                id: restartTarget.id,
                nodeId: restartTarget.nodeId,
                checkpointAvailable: Boolean(restartTarget.checkpointRef),
              }
            }
            result={flowResultDto}
          />
        ) : (
          <>
            <div
              className="mb-4 flex flex-wrap items-center gap-3"
              data-testid="agent-run-actions"
            >
              {detail.retryOfRunId ? (
                <p className="text-xs text-mute">
                  {tActivity("retryOf")}{" "}
                  <Link
                    className="underline"
                    href={`/runs/${detail.retryOfRunId}`}
                  >
                    {detail.retryOfRunId.slice(0, 8)}
                  </Link>
                </p>
              ) : null}
              {canAct &&
              detail.runKind === "agent" &&
              ["Failed", "Crashed"].includes(detail.status) &&
              (detail.agentKind === "operational" ||
                detail.agentWorkspace === "none" ||
                detail.agentWorkspace === "repo_read") ? (
                <AgentRetryControl runId={detail.runId} />
              ) : null}
            </div>
            {isOperational ? (
              <section id="operation-result" tabIndex={-1}>
                {operational && hasOperationalResult ? (
                  <OperationalRunResult
                    canAct={canAct}
                    canReadEvidence={canReadRepoFiles}
                    isGlobalAdmin={hasActiveGlobalRole(user, "admin")}
                    outcome={operational}
                    runId={detail.runId}
                  />
                ) : (
                  <p className="text-sm text-mute">{t("outcomeUnknown")}</p>
                )}
              </section>
            ) : (
              <AgentRunCenter
                labels={agentRunCenterLabels}
                result={flowResultDto}
              />
            )}
            <AgentRunTranscript
              defaultOpen
              canAnswerStructuredAsk={canAct}
              labels={flowRunCenterLabels.transcript}
              live={isLiveRunStatus(detail.status)}
              readerId={user.id}
              runId={detail.runId}
            />
          </>
        )}
      </section>
    ) : null;

  let nextAction: RunNextAction | undefined;

  if (detail.pendingHitl && !isCutoverHistory) {
    nextAction = {
      label: t(
        canAct ? "inspectorActionOpenPendingInput" : "outcomeInspectDecision",
      ),
      href: "#pending-input",
      reason: t(canAct ? "outcomeDecisionRequired" : "outcomeReadOnly"),
    };
  } else if (detail.continuation.claim || isHumanWorking) {
    nextAction = {
      label: t("handoff"),
      href: "#run-handoff",
      reason: t(canAct ? "outcomeHandoffAvailable" : "outcomeReadOnly"),
    };
  } else if (
    detail.status === "Crashed" &&
    !isOperational &&
    detail.recoverable
  ) {
    nextAction = {
      label: t("crashTitle"),
      href: "#run-recovery",
      reason: t(canAct ? "crashRecoverableHint" : "outcomeReadOnly"),
    };
  } else if (
    isOperational &&
    operational?.state === "terminal" &&
    (!operational.successful || operational.cleanup?.state === "exhausted")
  ) {
    nextAction = {
      label: tOperational("title"),
      href: "#operation-result",
      reason: t(canAct ? "outcomeOperationAttention" : "outcomeReadOnly"),
    };
  } else if (showReview && reviewData) {
    nextAction = {
      label: t("flowCenterReviewChanges"),
      href: deliveryHref,
      reason: t(
        reviewData.addressedDirty
          ? "addressedDirty"
          : !canAct
            ? "outcomeReadOnly"
            : headerPromotionOperation
              ? "outcomeDeliveryAvailable"
              : "outcomeReviewRequired",
      ),
    };
  } else if (canAct && detail.continuation.reworkClaimAvailable) {
    nextAction = {
      label: t("handoff"),
      href: "#run-handoff",
      reason: t("outcomeReworkClaimAvailable"),
    };
  } else if (detail.status === "Crashed" && !isOperational) {
    nextAction = {
      label: t("crashTitle"),
      href: "#run-recovery",
      reason: t(canAct ? "notRecoverable" : "outcomeReadOnly"),
    };
  }

  const outcomeSummary = isOperational
    ? hasOperationalResult && operational
      ? tOperational(
          operational.continuationAttention
            ? "continuationAttention"
            : (operational.effectiveOutcome ?? "pending"),
        )
      : t("outcomeUnknown")
    : publicResult
      ? resultStatusLabels[publicResult.resultStatus]
      : t(
          isLiveRunStatus(detail.status)
            ? "outcomeRunning"
            : "outcomeNoStructuredResult",
        );

  const attentionProjects =
    mode === "engineering" &&
    detail.runKind !== "scratch" &&
    isLiveRunStatus(detail.status) &&
    !isOperational &&
    !nativeInput &&
    !personalReview &&
    !scheduledRequest &&
    structuredAskIds.length === 0
      ? await readRunAttentionProjects(user, initialChildPage)
      : null;

  try {
    await assertRunKnowledgeDisclosure(
      getDb(),
      { kind: "user", userId: user.id },
      runId,
    );
  } catch (error) {
    if (isRunKnowledgeUnavailable(error)) return RunSourceUnavailable();
    throw error;
  }

  const grant = canReadRepoFiles ? lockProjectRepositoryReadGrant : lockProjectReadGrant;
  if (!(await getDb().transaction((tx) => grant(tx, detail.projectId, user.id)))) notFound();

  let isolationEvidence: Awaited<
    ReturnType<typeof readRunIsolationProjectionForViewer>
  >;

  try {
    isolationEvidence = await readRunIsolationProjectionForViewer(
      getDb(),
      user.id,
      runId,
    );
  } catch (error) {
    if (isRunKnowledgeUnavailable(error)) return RunSourceUnavailable();
    if (
      isRunUnavailableError(error) ||
      (isMaisterError(error) && error.code === "UNAUTHORIZED")
    )
      notFound();
    throw error;
  }

  let initialMemoryContext: Awaited<
    ReturnType<typeof loadRunInjectedMemoryForViewer>
  > | null = null;

  try {
    initialMemoryContext = await loadRunInjectedMemoryForViewer(
      getDb(),
      user.id,
      detail.runId,
    );
    const totalFacts = initialMemoryContext.blocks.reduce(
      (sum, block) => sum + block.totalFacts,
      0,
    );
    const maskedCount = initialMemoryContext.blocks.reduce(
      (sum, block) => sum + block.items.filter((item) => item.masked).length,
      0,
    );

    log.debug(
      {
        runId: detail.runId,
        blockCount: initialMemoryContext.blocks.length,
        totalFacts,
        maskedCount,
      },
      "[RunLayout.memorySummary] loaded run memory summary",
    );
  } catch (error) {
    if (
      isMaisterError(error) &&
      (error.code === "PRECONDITION" ||
        error.code === "UNAUTHORIZED" ||
        error.code === "UNAUTHENTICATED")
    ) {
      log.debug(
        {
          runId: detail.runId,
          code: error.code,
          reason: error.details?.reason,
        },
        "[RunLayout.memorySummary] memory summary unavailable",
      );
    } else {
      throw error;
    }
  }

  const runDiff = (
    <RunDiff
      labels={flowGraphData?.diffLabels ?? workbenchDiffLabels}
      runId={detail.runId}
      runSnapshot={reviewData?.diff}
      scopeSwitcher={workbenchDiffScopeLabels}
    />
  );
  const deliveryPanel = showReview && reviewData ? (
    <ReviewPanel
      addressedDirty={reviewData.addressedDirty}
      addressedReviewUnavailable={reviewData.addressedReviewUnavailable}
      aheadBehind={syncPanel?.aheadBehind ?? null}
      baseBranch={reviewData.baseBranch}
      baseCommit={reviewData.baseCommit}
      branchDeliveryAttempted={detail.branchDelivery?.attempted}
      branchDeliveryError={detail.branchDelivery?.error}
      canPromote={
        canAct &&
        (!detail.addressedCheckout ||
          (!!reviewData.reviewedSource &&
            (reviewData.promotionMode === "publish_branch" ||
              !!reviewData.reviewedTargetCommit)))
      }
      checksLink={reviewOwnsChecks ? attention : null}
      deliveryPolicy={reviewData.deliveryPolicy}
      diff={reviewData.diff}
      diffContent={hasWorkbench && !isOperational ? runDiff : undefined}
      displayParentRepoPath={displayParentRepoPath}
      driftDetected={reviewData.driftDetected}
      id="review-panel"
      labels={reviewLabels}
      legacyNeedsRelaunch={reviewData.legacyNeedsRelaunch}
      parentRepoPath={detail.parentRepoPath}
      prNumber={detail.prNumber}
      promotionMode={reviewData.promotionMode}
      prUrl={detail.prUrl}
      readiness={reviewReadiness}
      reviewedSource={reviewData.reviewedSource}
      reviewedTargetCommit={reviewData.reviewedTargetCommit}
      runBranch={detail.branch}
      runId={detail.runId}
      sync={syncPanel?.sync ?? null}
      targetBranch={reviewData.targetBranch}
      taskResolutionEditable={
        detail.taskNumber !== null &&
        detail.prNumber === null &&
        !detail.prUrl
      }
      updateHref={gitPanelHref({
        runId: detail.runId,
        runKind: detail.runKind,
        actionId: "update",
      })}
    />
  ) : null;

  return (
    <RunPeekController
      key={detail.runId}
      anchorRunId={detail.runId}
      initialChildPage={initialChildPage}
      liveGraph={!!flowGraphData && !isOperational && isLiveRunStatus(detail.status)}
      isolation
    >
      {attentionProjects && (
        <AttentionPageScope
          pathname={`/runs/${encodeURIComponent(detail.runId)}`}
          projectIds={attentionProjects}
          surface="run"
        />
      )}
      <RunShell
        agentHistory={
          detail.runKind === "agent" && detail.sourceAgentId
            ? {
                href: `/projects/${encodeURIComponent(detail.projectSlug)}/agents/${encodeURIComponent(detail.sourceAgentId)}?tab=history`,
                label: tActivity("allRuns", {
                  agent: detail.sourceAgentDisplayName ?? detail.sourceAgentId,
                }),
              }
            : undefined
        }
        branch={isOperational ? null : detail.branch}
        budgetStatus={detail.budgetStatus}
        canReopen={canAct}
        changeScope={
          hasWorkbench && !isOperational ? inspectorChangeScope : undefined
        }
        changeSummary={isOperational ? null : changeSummary}
        hasFullscreenGraph={hasFlowHeading}
        hideChangeSummary={isOperational}
        inspector={
          <>
            {canAct &&
            canReadRepoFiles &&
            detail.taskNumber !== null &&
            detail.runKind !== "scratch" &&
            isSettledRunStatus(detail.status) ? (
              <LessonExtraction runId={runId} />
            ) : null}
            {detail.projectId && canReadRepoFiles && (
              <RunKnowledgeNavigation
                projectId={detail.projectId}
                runId={runId}
                userId={user.id}
              />
            )}
            {!hasWorkbench && checksSummary ? (
              <InspectorFlowChecks>{checksSummary}</InspectorFlowChecks>
            ) : null}
            {waitId ? (
              <RunWaitCard key={waitId} runId={detail.runId} waitId={waitId} />
            ) : null}
            {detail.projectId && canReadRepoFiles ? (
              <Link
                className="text-sm font-medium text-accent underline underline-offset-2"
                href={`/work/runs/${encodeURIComponent(runId)}/decisions`}
                prefetch={false}
              >
                {t("humanDecisionHistory.title")}
              </Link>
            ) : null}
            {detail.projectId ? (
              <RunAutonomousDecisions
                canAct={canAct}
                projectId={detail.projectId}
                runId={detail.runId}
              />
            ) : null}
            {nativeInput ? (
              <NativeInputInspectionPanel input={nativeInput} />
            ) : null}
            {scheduledRequest ? (
              <ScheduledRequestEvidence
                snapshot={scheduledRequest}
                state={scheduledRequest.requestAtLaunch ? "present" : "empty"}
              />
            ) : null}
            {/* ADR-165 (T8.1): renders nothing at all for a run with no public
                result contract and no rows — most runs. */}
            {publicResult?.findings ? (
              <RunFindingsPanel
                findings={publicResult.findings}
                resultHref={`/knowledge/results/${encodeURIComponent(runId)}/${publicResult.revision}`}
              />
            ) : null}
            <RunPublicResultPanel
              labels={publicResultLabels}
              result={isOperational ? null : publicResult}
            />
            <LiveRunInspector
              actions={inspectorActions}
              changeScope={inspectorChangeScope}
              changeSummary={changeSummary}
              childRuns={inspectorChildRuns}
              childRunsLabels={inspectorChildRunsLabels}
              facts={inspectorFacts}
              flowExtras={flowInspectorExtras}
              flowSummary={flowSummary}
              initialMemoryContext={initialMemoryContext}
              isolation={
                <RunIsolationInspector
                  canRetryVerification={canRetryIsolationVerification}
                  initial={isolationEvidence}
                  labels={{
                    heading: t("isolation.heading"),
                    unavailable: t("isolation.unavailable"),
                    checking: t("isolation.checking"),
                    retryVerification: t("isolation.retryVerification"),
                    retryingVerification: t("isolation.retryingVerification"),
                    retryVerificationSuccess: t(
                      "isolation.retryVerificationSuccess",
                    ),
                    retryVerificationPending: t(
                      "isolation.retryVerificationPending",
                    ),
                    retryVerificationError: t(
                      "isolation.retryVerificationError",
                    ),
                    retryVerificationReadOnly: t(
                      "isolation.retryVerificationReadOnly",
                    ),
                    class: {
                      isolated: t("isolation.class.isolated"),
                      legacy: t("isolation.class.legacy"),
                    },
                    status: {
                      requested: t("isolation.status.requested"),
                      verified: t("isolation.status.verified"),
                      unavailable: t("isolation.status.unavailable"),
                      unverified: t("isolation.status.unverified"),
                    },
                    os: {
                      darwin: t("isolation.os.darwin"),
                      linux: t("isolation.os.linux"),
                    },
                    workspace: {
                      none: t("isolation.workspace.none"),
                      repo_read: t("isolation.workspace.repo_read"),
                      worktree: t("isolation.workspace.worktree"),
                    },
                    retirement: {
                      not_started: t("isolation.retirement.not_started"),
                      active: t("isolation.retirement.active"),
                      pending: t("isolation.retirement.pending"),
                      verified: t("isolation.retirement.verified"),
                      held: t("isolation.retirement.held"),
                      unknown: t("isolation.retirement.unknown"),
                    },
                    limitingLayer: {
                      host: t("isolation.limitingLayer.host"),
                    },
                    action: {
                      choose_host: t("isolation.action.choose_host"),
                      retry_verification: t(
                        "isolation.action.retry_verification",
                      ),
                      wait_for_host: t("isolation.action.wait_for_host"),
                    },
                  } satisfies RunIsolationInspectorLabels}
                  runId={detail.runId}
                />
              }
              labels={inspectorLabels}
              liveCost={{ initial: costSummary, labels: costLabels, locale }}
              liveWallClock={{
                startedAtMs: detail.startedAt.getTime(),
                endedAtMs: detail.endedAt ? detail.endedAt.getTime() : null,
                label: wallClockLabel,
              }}
              runId={detail.runId}
              runStatus={detail.status}
              search={changeSummary?.dirty ? "scope=uncommitted" : ""}
              timing={
                runTiming
                  ? { label: tTiming("execution"), value: runTiming }
                  : null
              }
            />
          </>
        }
        keyRef={detail.taskRef}
        labels={shellLabels}
        liveness={
          <RunLiveRefresh
            currentStepId={detail.currentStepId}
            livenessLabels={{
              disconnected: t("headerUpdatesDisconnected"),
              live: t("headerUpdatesLive"),
              reconnect: t("streamReconnect"),
              reconnecting: t("headerUpdatesConnecting"),
            }}
            outputRepairKey={flowGraph?.statuses.outputRepairKey ?? null}
            preparationStage={operational?.preparationStage ?? null}
            runId={detail.runId}
            runStatus={detail.status}
          />
        }
        outcome={
          <RunOutcome
            heading={t("outcomeHeading")}
            next={nextAction}
            noAction={t(canAct ? "outcomeNoAction" : "outcomeReadOnly")}
            summary={outcomeSummary}
          >
            {!hasFlowHeading && !reviewOwnsChecks ? attention : null}
            {currentStepHasHeader ? null : interruptControl}
          </RunOutcome>
        }
        policyBadge={projectFlow ? policyBadge : null}
        prHasConflicts={detail.prHasConflicts}
        projectHref={`${productPresentation ? "/product" : ""}/projects/${detail.projectSlug}`}
        projectLabel={
          productText ? productText("projectWork") : t("backToBoard")
        }
        promotionOperation={
          detail.addressedCheckout
            ? null
            : inspectorModel.headerPromotionOperation
        }
        prState={detail.prState}
        reviewHref={nextAction?.href === deliveryHref ? deliveryHref : null}
        runId={detail.runId}
        status={detail.status}
        stopControl={headerStop}
        subtitle={shellSubtitle}
        targetBranch={isOperational ? null : detail.targetBranch}
        taskHref={
          detail.taskNumber != null
            ? `/projects/${detail.projectSlug}/tasks/${detail.taskNumber}`
            : null
        }
        taskPrompt={detail.taskPrompt}
        title={shellTitle}
      >
        <div className="grid min-w-0 max-w-full gap-5">
          <RunDetailTopBanners
            detailActions={detailActions}
            loaded={loaded}
            policyBadge={policyBadge}
            projectFlow={projectFlow}
            translations={translations}
            userId={user.id}
          />

          {!detail.pendingHitl || isCutoverHistory ? primaryResult : null}

          <RunDetailTerminalAndCrash
            loaded={loaded}
            translations={translations}
            user={user}
          />

          <RunDetailPendingHitlCards
            displayWorktreePath={displayWorktreePath}
            loaded={loaded}
            requestCheck={requestCheck}
            reviewDiffHref={reviewDiffHref}
            translations={translations}
            userId={user.id}
          />

          {detail.pendingHitl && !isCutoverHistory ? primaryResult : null}

          <RunDetailHandoffSection
            displayWorktreePath={displayWorktreePath}
            loaded={loaded}
            translations={translations}
            userId={user.id}
          />

          <RunDetailWorkbench
            attention={attention}
            checksSummary={checksSummary}
            displayParentRepoPath={displayParentRepoPath}
            hasWorkbench={hasWorkbench}
            loaded={loaded}
            outcomeSummary={outcomeSummary}
            reviewOwnsChecks={reviewOwnsChecks}
            translations={translations}
          >
            {children}
          </RunDetailWorkbench>
        </div>
      </RunShell>
    </RunPeekController>
  );
}
