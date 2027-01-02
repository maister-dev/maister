import type { ReactElement, ReactNode } from "react";
import type {
  RunInspectorAction,
  RunInspectorChangeSummary,
  RunInspectorChildRun,
  RunInspectorFlowSummary,
} from "@/components/runs/run-inspector";
import type { RunStatusKey } from "@/lib/runs/run-status-tone";
import type { loadRunDetailLayoutData } from "@/lib/queries/run-detail/run-detail-loader";
import type { buildRunDetailTranslations } from "@/components/runs/detail/run-detail-labels";

import Link from "next/link";

import { ScheduledRequestEvidence } from "@/components/agents/scheduled-request-evidence";
import { CapabilityProfilePanel } from "@/components/board/panels/capability-profile-panel";
import { FlowSettingsPanel } from "@/components/board/panels/flow-settings-panel";
import { LessonExtraction } from "@/components/brain/lesson-extraction";
import { RunKnowledgeNavigation } from "@/components/brain/run-knowledge-navigation";
import {
  formatTokens,
  workbenchRunStatus,
} from "@/components/runs/detail/run-detail-labels";
import { InspectorFlowChecks } from "@/components/runs/flow-checks-link";
import { LiveRunInspector } from "@/components/runs/live-run-inspector";
import { RunIsolationInspector } from "@/components/runs/run-isolation-inspector";
import { buildRunIsolationInspectorLabels } from "@/components/runs/run-isolation-labels";
import { NativeInputInspectionPanel } from "@/components/runs/native-input-inspection";
import { ResolvedCapabilitySetPanel } from "@/components/runs/resolved-capability-set-panel";
import { RunAutonomousDecisions } from "@/components/runs/run-autonomous-decisions";
import { RunFindingsPanel } from "@/components/runs/run-findings-panel";
import { RunPublicResultPanel } from "@/components/runs/run-public-result-panel";
import { RunWaitCard } from "@/components/runs/run-wait-card";
import { buildCostSummaryFacts } from "@/lib/runs/cost-summary-facts";
import { deriveInspectorActions } from "@/lib/runs/inspector-actions";
import { formatRunDuration } from "@/lib/runs/live-inspector";
import { isSettledRunStatus } from "@/lib/runs/run-status-sets";

type LoadedRunDetailOk = Extract<
  Awaited<ReturnType<typeof loadRunDetailLayoutData>>,
  { kind: "ok" }
>;
type RunDetailTranslations = Awaited<
  ReturnType<typeof buildRunDetailTranslations>
>;

export function buildInspectorModel({
  loaded,
  translations,
  userId,
  showAgentCenter,
  displayWorktreePath,
  wallDurationMs,
  reviewDiffHref,
  deliveryHref,
}: {
  loaded: LoadedRunDetailOk;
  translations: RunDetailTranslations;
  userId: string;
  showAgentCenter: boolean;
  displayWorktreePath: string;
  wallDurationMs: number;
  reviewDiffHref: string;
  deliveryHref: string;
}) {
  const {
    detail,
    canAct,
    timeline,
    costSummary,
    settings,
    capabilityNodes,
    resolvedSet,
    initialChildPage,
    isOperational,
    hasReviewGate,
    dirtySummary,
    showReview,
    reviewData,
    reviewReadiness,
    flowResultDto,
    isCutoverHistory,
  } = loaded;
  const {
    t,
    locale,
    tTiming,
    runStatusLabels,
    runKindLabels,
    deliveryStrategyLabels,
    deliveryPushLabels,
    deliveryTriggerLabels,
    executionPresetLabels,
    costLabels,
    inspectorActionLabels,
  } = translations;

  const policy = detail.deliveryPolicySnapshot;
  const costFacts = buildCostSummaryFacts(costSummary, costLabels, locale);
  const wallClockLabel = tTiming("duration");

  const inspectorFacts = [
    {
      label: t("flowCenterStatus"),
      value: runStatusLabels[detail.status as RunStatusKey] ?? detail.status,
    },
    ...(detail.cutoverFailure
      ? [
          {
            label: t("cutoverFailureReasonFact"),
            value: detail.cutoverFailure.reason,
          },
          {
            label: t("cutoverFailureTimeFact"),
            value: detail.cutoverFailure.occurredAt.toISOString(),
          },
        ]
      : []),
    { label: t("agentCenterRunner"), value: detail.agent ?? "-" },
    {
      label: t("inspectorRunKind"),
      value: runKindLabels[detail.runKind] ?? detail.runKind,
    },
    ...(detail.agentWorkspace === "none" ? [] : [
      { label: t("headerBranch"), value: detail.branch },
      { label: t("baseBranch"), value: detail.baseBranch ?? "-" },
    ]),
    ...(detail.reportDeliveryState || policy?.strategy === "publish_branch"
      ? []
      : [{ label: t("targetBranch"), value: detail.targetBranch ?? "-" }]),
    ...(detail.agentWorkspace === "none" ? [] : [{
      label: t("inspectorWorktree"),
      value: detail.pruned
        ? `${displayWorktreePath} (${t("inspectorWorktreeRemoved")})`
        : detail.archived
          ? `${displayWorktreePath} (${t("inspectorWorktreeArchived")})`
          : displayWorktreePath,
    }]),
    ...(detail.prNumber !== null || detail.prUrl
      ? [
          {
            label: t("prLink"),
            value:
              detail.prNumber !== null
                ? `#${detail.prNumber}`
                : (detail.prUrl ?? "-"),
          },
        ]
      : []),
    ...costFacts,
    { label: wallClockLabel, value: formatRunDuration(wallDurationMs) },
    {
      label: t("deliveryPolicyTitle"),
      value: detail.reportDeliveryState
        ? t(`reportDelivery.${detail.reportDeliveryState}`)
        : policy?.strategy === "publish_branch"
          ? deliveryStrategyLabels.publish_branch
          : policy
            ? `${deliveryStrategyLabels[policy.strategy]} / ${deliveryPushLabels[policy.push]} / ${deliveryTriggerLabels[policy.trigger]}`
            : t("policyLegacy"),
    },
    {
      label: t("executionPolicyTitle"),
      value: detail.executionPolicy
        ? `${executionPresetLabels[detail.executionPolicy.preset]}${detail.executionPolicy.overrides ? ` (${executionPresetLabels.custom})` : ""}`
        : executionPresetLabels.supervised,
    },
    {
      label: t("settingsTitle"),
      value: settings ? String(settings.nodes.length) : "-",
    },
    {
      label: t("capabilityTitle"),
      value: capabilityNodes.length > 0 ? String(capabilityNodes.length) : "-",
    },
    {
      label: t("resolvedSet.title"),
      value: resolvedSet ? String(resolvedSet.capabilities.length) : "-",
    },
  ];

  const timelineByNode = new Map(
    timeline.entries.map((entry) => [entry.nodeId, entry]),
  );
  const flowSummary: RunInspectorFlowSummary | null =
    flowResultDto.graph.kind === "ready"
      ? {
          title: t("flowCenterTitle"),
          subtitle: t("inspectorFlowSubtitle", {
            count: flowResultDto.graph.nodeCount,
          }),
          nodes: flowResultDto.graph.nodes.map((node) => {
            const entry = timelineByNode.get(node.id);
            const tokenTotal = timeline.entries
              .filter((candidate) => candidate.nodeId === node.id)
              .reduce((sum, candidate) => sum + candidate.tokens.total, 0);

            return {
              id: node.id,
              label: node.displayLabel,
              status: node.runtimeStatus,
              current: node.current,
              durationLabel: entry ? formatRunDuration(entry.durationMs) : null,
              tokenLabel:
                tokenTotal > 0
                  ? `${formatTokens(locale, tokenTotal)} ${t("flowCenterTokens")}`
                  : null,
            };
          }),
        }
      : showAgentCenter
        ? {
            title: t("agentCenterTitle"),
            subtitle: t("agentCenterSubtitle"),
            nodes: flowResultDto.timeline.entries.slice(-5).map((entry) => ({
              id: entry.nodeAttemptId,
              label: entry.nodeId,
              status: entry.status,
              current: false,
              durationLabel: formatRunDuration(entry.durationMs),
              tokenLabel:
                entry.tokens.total > 0
                  ? `${formatTokens(locale, entry.tokens.total)} ${t("flowCenterTokens")}`
                  : null,
            })),
          }
        : null;

  const deliveryMode =
    reviewData?.deliveryPolicy.strategy === "publish_branch"
      ? null
      : reviewData?.deliveryPolicy.strategy === "pull_request"
        ? "pull_request"
        : showReview
          ? "local"
          : null;

  const policyActions = deriveInspectorActions({
    runId: detail.runId,
    runKind: detail.runKind,
    runStatus: workbenchRunStatus(detail.status),
    scratchDialogStatus: null,
    hasWorkspace: detail.lifecycleFacts.hasWorkspace,
    workspaceRemoved: detail.pruned,
    workspaceArchived: detail.archived,
    addressedWorkspace: Boolean(
      detail.addressedCheckout || detail.lifecycleFacts.addressedWorkspace,
    ),
    recoverable: detail.recoverable,
    canPromote: canAct && showReview,
    reviewReady: reviewReadiness?.readiness === "ready",
    targetDriftDetected: reviewData?.driftDetected ?? false,
    diffTruncated: reviewData?.diff.truncated ?? false,
    reviewedTargetCommit: reviewData?.reviewedTargetCommit ?? null,
    deliveryMode,
    reworkClaimOwnerUserId: detail.claimOwnerUserId,
    viewerUserId: userId,
  }).map<RunInspectorAction>((action) => ({
    id: action.id,
    label: inspectorActionLabels[action.id],
    href: action.href,
    disabled: !action.enabled,
    disabledReason: action.enabled ? null : t("inspectorDisabled"),
  }));

  const visiblePolicyActions = isOperational
    ? []
    : policyActions.filter((action) =>
        isCutoverHistory
          ? action.id === "archive" || action.id === "drop"
          : !action.disabled ||
            (detail.status === "Crashed" && action.id === "recover"),
      );

  const headerPromotionPolicy = policyActions.find(
    (action) => action.id === "promote" || action.id === "promotePullRequest",
  );
  const headerPromotionOperation =
    showReview &&
    reviewData &&
    !reviewData.continuation &&
    headerPromotionPolicy?.disabled === false
      ? {
          runId: detail.runId,
          targetBranch: reviewData.targetBranch,
          deliveryPolicy: reviewData.deliveryPolicy,
          mode: reviewData.promotionMode,
          reviewedTargetCommit: reviewData.reviewedTargetCommit,
          canPromote: canAct,
          reviewReady: reviewReadiness?.readiness === "ready",
          diffTruncated: reviewData.diff.truncated,
          legacyNeedsRelaunch: reviewData.legacyNeedsRelaunch,
        }
      : null;

  const inspectorActions: RunInspectorAction[] = [
    ...(!isOperational && dirtySummary
      ? [
          {
            id: "viewUncommittedDiff",
            label: t("inspectorActionViewUncommittedDiff"),
            href: reviewDiffHref,
          },
        ]
      : []),
    ...(!isOperational && hasReviewGate
      ? [
          {
            id: "reviewChanges",
            label: t("flowCenterReviewChanges"),
            href: reviewDiffHref,
          },
        ]
      : []),
    ...(detail.pendingHitl && !isCutoverHistory
      ? [
          {
            id: "openPendingInput",
            label: t("inspectorActionOpenPendingInput"),
            href: "#pending-input",
          },
        ]
      : []),
    ...(!isCutoverHistory &&
    detail.pendingHitl &&
    (detail.pendingHitl.kind === "human" || detail.pendingHitl.kind === "form")
      ? [
          {
            id: "openAgentChat",
            label: t("inspectorActionOpenAgentChat"),
            href: "#agent-chat",
          },
        ]
      : []),
    ...(showReview && !hasReviewGate
      ? [
          {
            id: "reviewChanges",
            label: t("flowCenterReviewChanges"),
            href: deliveryHref,
          },
        ]
      : []),
    ...visiblePolicyActions,
  ];

  const inspectorChildRuns: RunInspectorChildRun[] = initialChildPage.items.map(
    (child) => ({
      runId: child.runId,
      status: child.status,
      taskRef: child.taskRef,
      label: child.label,
      resultStatus: child.resultStatus,
    }),
  );

  return {
    wallClockLabel,
    inspectorFacts,
    flowSummary,
    inspectorActions,
    headerPromotionOperation,
    inspectorChildRuns,
  };
}

export function RunDetailInspector({
  loaded,
  translations,
  userId,
  hasWorkbench,
  checksSummary,
  changeSummary,
  wallClockLabel,
  inspectorFacts,
  flowSummary,
  inspectorActions,
  inspectorChildRuns,
}: {
  loaded: LoadedRunDetailOk;
  translations: RunDetailTranslations;
  userId: string;
  hasWorkbench: boolean;
  checksSummary: ReactNode;
  changeSummary: RunInspectorChangeSummary | null;
  wallClockLabel: string;
  inspectorFacts: { label: string; value: string }[];
  flowSummary: RunInspectorFlowSummary | null;
  inspectorActions: RunInspectorAction[];
  inspectorChildRuns: RunInspectorChildRun[];
}): ReactElement {
  const {
    detail,
    canAct,
    canReadRepoFiles,
    waitId,
    nativeInput,
    scheduledRequest,
    costSummary,
    settings,
    capabilityProfiles,
    capabilityNodes,
    resolvedSet,
    publicResult,
    isOperational,
    runTiming,
    inspectorChangeScope,
    canRetryIsolationVerification,
    isolationEvidence,
    initialMemoryContext,
  } = loaded;
  const {
    t,
    locale,
    tTiming,
    settingsLabels,
    capabilityLabels,
    resolvedSetLabels,
    publicResultLabels,
    inspectorChildRunsLabels,
    inspectorLabels,
    costLabels,
  } = translations;

  const flowInspectorExtras =
    settings || capabilityProfiles || resolvedSet ? (
      <>
        {settings ? (
          <details className="rounded-[8px] border border-line bg-paper p-3">
            <summary className="cursor-pointer text-[12px] font-semibold text-ink">
              {t("settingsTitle")}
            </summary>
            <div className="mt-2">
              <FlowSettingsPanel
                labels={settingsLabels}
                nodes={settings.nodes}
                refusalReason={settings.refusalReason}
              />
            </div>
          </details>
        ) : null}
        {capabilityProfiles ? (
          <details className="rounded-[8px] border border-line bg-paper p-3">
            <summary className="cursor-pointer text-[12px] font-semibold text-ink">
              {t("capabilityTitle")}
            </summary>
            <div className="mt-2">
              <CapabilityProfilePanel
                labels={capabilityLabels}
                nodes={capabilityNodes}
              />
            </div>
          </details>
        ) : null}
        {resolvedSet ? (
          <details className="rounded-[8px] border border-line bg-paper p-3">
            <summary className="cursor-pointer text-[12px] font-semibold text-ink">
              {t("resolvedSet.title")}
            </summary>
            <div className="mt-2">
              <ResolvedCapabilitySetPanel
                labels={resolvedSetLabels}
                resolved={resolvedSet}
              />
            </div>
          </details>
        ) : null}
      </>
    ) : null;

  return (
    <>
      {canAct &&
      canReadRepoFiles &&
      detail.taskNumber !== null &&
      detail.runKind !== "scratch" &&
      isSettledRunStatus(detail.status) ? (
        <LessonExtraction runId={detail.runId} />
      ) : null}
      {detail.projectId && canReadRepoFiles && (
        <RunKnowledgeNavigation
          projectId={detail.projectId}
          runId={detail.runId}
          userId={userId}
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
          href={`/work/runs/${encodeURIComponent(detail.runId)}/decisions`}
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
      {nativeInput ? <NativeInputInspectionPanel input={nativeInput} /> : null}
      {scheduledRequest ? (
        <ScheduledRequestEvidence
          snapshot={scheduledRequest}
          state={scheduledRequest.requestAtLaunch ? "present" : "empty"}
        />
      ) : null}
      {publicResult?.findings ? (
        <RunFindingsPanel
          findings={publicResult.findings}
          resultHref={`/knowledge/results/${encodeURIComponent(detail.runId)}/${publicResult.revision}`}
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
            labels={buildRunIsolationInspectorLabels(t)}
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
          runTiming ? { label: tTiming("execution"), value: runTiming } : null
        }
      />
    </>
  );
}
