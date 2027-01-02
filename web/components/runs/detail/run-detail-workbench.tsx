import type { ReactElement, ReactNode } from "react";
import type { TimelineEntry } from "@/components/board/run-timeline";
import type { buildRunDetailTranslations } from "@/components/runs/detail/run-detail-labels";
import type { loadRunDetailLayoutData } from "@/lib/queries/run-detail/run-detail-loader";

import { TaskReturnAction } from "@/components/tasks/task-return-action";
import { RunTimeline } from "@/components/board/run-timeline";
import { AutoPromotionPanel } from "@/components/runs/auto-promotion-panel";
import { ReviewPanel } from "@/components/runs/review-panel";
import { RunSyncAttempt } from "@/components/runs/run-sync-attempt";
import FileTree from "@/components/workbench/file-tree";
import RunDiff from "@/components/workbench/run-diff";
import { RunResultsAndChecksView } from "@/components/workbench/run-results-and-checks";
import { WorkbenchPanel } from "@/components/workbench/workbench-panel";
import { PENDING_HITL_RUN_STATUS } from "@/lib/services/hitl/types";
import { gitPanelHref } from "@/lib/workbench-git/panel-link";

type LoadedRunDetailOk = Extract<
  Awaited<ReturnType<typeof loadRunDetailLayoutData>>,
  { kind: "ok" }
>;
type RunDetailTranslations = Awaited<
  ReturnType<typeof buildRunDetailTranslations>
>;

export function RunDetailWorkbench({
  loaded,
  translations,
  hasWorkbench,
  displayParentRepoPath,
  checksSummary,
  attention,
  reviewOwnsChecks,
  outcomeSummary,
  children,
}: {
  loaded: LoadedRunDetailOk;
  translations: RunDetailTranslations;
  hasWorkbench: boolean;
  displayParentRepoPath: string;
  checksSummary: ReactNode;
  attention: ReactNode;
  reviewOwnsChecks: boolean;
  outcomeSummary: string;
  children: ReactNode;
}): ReactElement {
  const {
    detail,
    canAct,
    canReadRepoFiles,
    timeline,
    evidence,
    isOperational,
    hasReviewGate,
    showReview,
    reviewData,
    reviewReadiness,
    syncAttempt,
    syncPanel,
  } = loaded;
  const {
    t,
    locale,
    tEvidence,
    tWorkbench,
    evidenceLabels,
    workbenchTabLabels,
    workbenchFilesLabels,
    workbenchDiffLabels,
    workbenchDiffScopeLabels,
    reviewLabels,
    timelineLabels,
  } = translations;

  const runDiff = (
    <RunDiff
      labels={workbenchDiffLabels}
      runId={detail.runId}
      runSnapshot={reviewData?.diff}
      scopeSwitcher={workbenchDiffScopeLabels}
    />
  );

  const deliveryPanel =
    showReview && reviewData ? (
      <>
        {translations.returnActionLabels ? (
          <div className="p-3">
            <TaskReturnAction
              labels={translations.returnActionLabels}
              runId={detail.runId}
            />
          </div>
        ) : null}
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
            (!reviewData.continuation ||
              (!!reviewData.reviewedSource && !!reviewData.reviewedTargetCommit)) &&
            (!detail.addressedCheckout ||
              (!!reviewData.reviewedSource &&
                (reviewData.promotionMode === "publish_branch" ||
                  !!reviewData.reviewedTargetCommit)))
          }
          checksLink={reviewOwnsChecks ? attention : null}
          continuation={reviewData.continuation}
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
            detail.executionRole !== "auxiliary" &&
            detail.taskNumber !== null &&
            reviewData.continuation?.expectedPrNumber == null &&
            detail.prNumber === null &&
            !detail.prUrl
          }
          updateHref={gitPanelHref({
            runId: detail.runId,
            runKind: detail.runKind,
            actionId: "update",
          })}
        />
      </>
    ) : null;

  return (
    <>
      {hasWorkbench ? (
        <section className="min-w-0 max-w-full" data-testid="run-workbench">
          <WorkbenchPanel
            diff={deliveryPanel ?? runDiff}
            evidence={
              <>
                {checksSummary}
                {evidence ? (
                  <RunResultsAndChecksView
                    canReviewMedia={
                      canAct &&
                      canReadRepoFiles &&
                      hasReviewGate &&
                      PENDING_HITL_RUN_STATUS.has(detail.status)
                    }
                    graph={evidence.graph}
                    graphLabels={evidenceLabels}
                    outcome={outcomeSummary}
                    results={evidence.results}
                    runId={detail.runId}
                  />
                ) : (
                  <p className="p-3 text-sm text-mute" role="status">
                    {tEvidence("results.unavailable")}
                  </p>
                )}
              </>
            }
            filesPane={children}
            filesTree={
              !detail.addressedCheckout && detail.worktreePath !== null ? (
                <FileTree
                  filesApiBase={`/api/runs/${detail.runId}/files`}
                  labels={workbenchFilesLabels}
                />
              ) : (
                <p
                  className="rounded-[10px] border border-line bg-paper p-4 text-center font-mono text-[11px] text-mute"
                  data-testid="file-tree-unavailable"
                  role="status"
                >
                  {tWorkbench("files.remoteUnavailable")}
                </p>
              )
            }
            reviewLabel={
              deliveryPanel ? t("flowCenterReviewChanges") : undefined
            }
            runId={detail.runId}
            tabLabels={workbenchTabLabels}
            tabs={isOperational ? ["timeline", "evidence"] : undefined}
            timeline={
              <>
                {syncAttempt ? (
                  <RunSyncAttempt timeline attempt={syncAttempt} />
                ) : null}
                <RunTimeline
                  assignmentEvents={timeline.assignmentEvents}
                  entries={timeline.entries as TimelineEntry[]}
                  labels={timelineLabels}
                  locale={locale}
                />
              </>
            }
          />
        </section>
      ) : null}

      {!hasWorkbench || isOperational ? deliveryPanel : null}

      <AutoPromotionPanel
        canHold={canAct}
        panel={detail.autoPromotion}
        runId={detail.runId}
      />
    </>
  );
}
