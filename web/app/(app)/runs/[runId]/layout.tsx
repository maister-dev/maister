import type { ReactElement, ReactNode } from "react";

import { notFound, redirect } from "next/navigation";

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

  return (
    <RunPeekController
      key={detail.runId}
      isolation
      anchorRunId={detail.runId}
      initialChildPage={initialChildPage}
      liveGraph={
        !!flowGraph && !isOperational && isLiveRunStatus(detail.status)
      }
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
                discussion:
                  canAct &&
                  detail.taskId &&
                  !isOperational &&
                  ["Done", "Failed", "Crashed", "Abandoned"].includes(
                    detail.status,
                  )
                    ? {
                        slug: detail.projectSlug,
                        agentId: detail.sourceAgentId,
                        taskId: detail.taskId,
                      }
                    : undefined,
                label: tActivity("allRuns", {
                  agent: detail.sourceAgentDisplayName ?? detail.sourceAgentId,
                }),
                taskWork:
                  detail.taskNumber !== null && detail.taskRef
                    ? {
                        href: `/projects/${encodeURIComponent(detail.projectSlug)}/agents/${encodeURIComponent(detail.sourceAgentId)}?tab=work&taskNumber=${detail.taskNumber}`,
                        label: tActivity("workOnTask", {
                          agent:
                            detail.sourceAgentDisplayName ??
                            detail.sourceAgentId,
                          task: detail.taskRef,
                        }),
                      }
                    : undefined,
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
          <RunDetailInspector
            changeSummary={changeSummary}
            checksSummary={checksSummary}
            flowSummary={inspectorModel.flowSummary}
            hasWorkbench={hasWorkbench}
            inspectorActions={inspectorModel.inspectorActions}
            inspectorChildRuns={inspectorModel.inspectorChildRuns}
            inspectorFacts={inspectorModel.inspectorFacts}
            loaded={loaded}
            translations={translations}
            userId={user.id}
            wallClockLabel={inspectorModel.wallClockLabel}
          />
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
