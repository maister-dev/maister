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

  const translations = await buildRunDetailTranslations(loaded);
  const {
    detail,
    canAct,
    productPresentation,
    initialChildPage,
    isOperational,
    operational,
    flowGraph,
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
