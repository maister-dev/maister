import "server-only";

import type { CapabilityProfileNodeView } from "@/components/board/panels/capability-profile-panel";
import type { RunInspectorChangeSummary } from "@/components/runs/run-inspector";
import type { SessionUser } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";
import type { NativeInputInspection } from "@/lib/orchestrator/native-input-read";
import type { RunNodeStatuses } from "@/lib/queries/run-node-status";
import type { ReviewThreadCounts } from "@/lib/review-comments/run-diff-source";
import type { DirtySummary } from "@/lib/runs/dirty-summary";
import type { FlowResultDegradationCode } from "@/lib/runs/flow-result-dto";
import type { ReviewPanelData } from "@/lib/queries/run-detail/review-panel-data";

import pino from "pino";

import { loadAddressedRunnerCatalog } from "@/lib/acp-runners/catalog";
import { loadRunScheduledRequest } from "@/lib/agents/activity-queries";
import { isProjectAgentDiscussable } from "@/lib/agents/discussion-eligibility";
import { getProjectRole, projectRolesForActions } from "@/lib/authz";
import { loadRunInjectedMemoryForViewer } from "@/lib/brain/injected-memory-read";
import {
  assertRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { readRunIsolationSnapshotForViewer } from "@/lib/execution-isolation/run-projection-access";
import { compileManifest } from "@/lib/flows/graph/compile";
import { buildFlowNodeTooltipsFromManifest } from "@/lib/flows/graph/node-tooltips";
import { presentationLayout } from "@/lib/flows/graph/presentation-layout";
import { isFlowReviewGate } from "@/lib/flows/review-gate";
import { nextPendingTask } from "@/lib/inbox/next-pending-task";
import { getRunPackageProvenance } from "@/lib/local-packages/provenance";
import { loadNativeInputForUser } from "@/lib/orchestrator/native-input-read";
import { listProductArtifactLinks } from "@/lib/product-workspace/artifact-read";
import { getWorkspaceMode } from "@/lib/product-workspace/preferences";
import { loadProductTaskHandoff } from "@/lib/product-workspace/task-material";
import {
  lockProjectReadGrant,
  lockProjectRepositoryReadGrant,
} from "@/lib/project-action-authority";
import { buildGraphTopology } from "@/lib/queries/flow-graph-view";
import {
  getFlowRunVerification,
  getRunReadiness,
} from "@/lib/queries/readiness";
import {
  getRunCapabilityProfiles,
  getRunDetail,
  getRunResolvedCapabilitySet,
  getRunSettings,
  getRunTimelineAndCostSummary,
  lifecycleActionsForViewer,
} from "@/lib/queries/run";
import {
  buildAddressedReviewPanelData,
  buildReviewPanelData,
  EMPTY_DIFF,
} from "@/lib/queries/run-detail/review-panel-data";
import { loadRunStructuredAskProjections } from "@/lib/queries/run-detail/structured-ask-projection";
import { loadRunManifest } from "@/lib/queries/run-manifest";
import { getRunNodeStatusesFromTimeline } from "@/lib/queries/run-node-status";
import { loadRunTimings } from "@/lib/queries/run-timing";
import { getReviewGateThreadCounts } from "@/lib/review-comments/run-diff-source";
import { loadOperationalOutcome, loadPrimaryContinuationAttention } from "@/lib/run-results/operational-projection";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { getRunChangeSummary } from "@/lib/runs/change-summary";
import { deliveryPolicyFromLegacyPromotionMode } from "@/lib/runs/delivery-policy";
import { computeDirtySummary } from "@/lib/runs/dirty-summary";
import { loadFailedNodeRestartTarget } from "@/lib/runs/failed-node-restart";
import {
  buildFlowRunResultReadModel,
  readOptionalRunEvidence,
} from "@/lib/runs/flow-result-read-model";
import { isLiveRunStatus } from "@/lib/runs/live-inspector";
import {
  readRunAttentionProjects,
  readRunPeekChildren,
} from "@/lib/runs/peek-read-model";
import { loadRunPublicResult } from "@/lib/runs/run-result-dto";
import {
  buildRunSyncPanelData,
  loadLatestRunSyncAttempt,
} from "@/lib/runs/sync-panel-data";
import {
  authorizeProjectScratchRun,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";
import { readServerClockMs } from "@/lib/server-clock";
import { PENDING_HITL_RUN_STATUS } from "@/lib/services/hitl/types";
import { readPersonalReviewAnswer } from "@/lib/services/personal-hitl-review";
import { loadTaskLaunchIntegrityLimit } from "@/lib/tasks/launch-events";
import { canOfferTaskReturn } from "@/lib/tasks/return-eligibility";
import { latestRunWaitId } from "@/lib/waits/session";
import { statusPorcelain } from "@/lib/worktree";

const log = pino({
  name: "run-detail-layout",
  level: process.env.LOG_LEVEL ?? "info",
});

export type RunDetailFlowGraph = {
  topology: ReturnType<typeof buildGraphTopology>;
  layout: Record<string, { x: number; y: number }>;
  statuses: RunNodeStatuses;
  nodeTooltips: Record<string, string>;
};

export async function loadRunDetailLayoutData(
  user: SessionUser,
  runId: string,
  db: Db = getDb(),
) {
  const detail = await getRunDetail(runId);

  if (!detail) return { kind: "not_found" as const };

  try {
    await authorizeProjectScratchRun(db, runId, user.id, "readBoard", {
      allowMissingScratchRowForNonScratch: true,
      authMode: "session",
    });
  } catch (error) {
    if (
      isRunUnavailableError(error) ||
      (isMaisterError(error) && error.code === "UNAUTHORIZED")
    ) {
      return { kind: "not_found" as const };
    }
    throw error;
  }

  const role =
    user.role === "admin"
      ? "owner"
      : await getProjectRole(user.id, detail.projectId);

  // Hide existence from non-members (mirrors the project board page).
  if (!role) return { kind: "not_found" as const };

  try {
    await assertRunKnowledgeDisclosure(
      db,
      { kind: "user", userId: user.id },
      runId,
    );
  } catch (error) {
    if (isRunKnowledgeUnavailable(error)) {
      return { kind: "source_unavailable" as const };
    }
    throw error;
  }

  const canAct = role === "owner" || role === "admin" || role === "member";
  // The consensus draft download serves agent output that can quote repository
  // files; its payload route requires `readRepoFiles`, so the link follows it.
  const canReadRepoFiles = projectRolesForActions(["readRepoFiles"]).includes(
    role,
  );

  const [
    { structuredAskIds, structuredAsks },
    waitId,
    mode,
    personalReview,
    nativeInputOutcome,
    scheduledRequest,
    timelineAndCost,
    settings,
    capabilityProfiles,
    resolvedSet,
    evidence,
    verification,
    packageProvenance,
    initialChildPage,
    publicResult,
    loadedManifest,
    runTiming,
  ] = await Promise.all([
    loadRunStructuredAskProjections(db, user.id, detail),
    detail.runKind === "flow" ? latestRunWaitId(detail.runId) : null,
    getWorkspaceMode(user.id),
    canReadRepoFiles && detail.runKind === "flow"
      ? readPersonalReviewAnswer(db, runId)
      : null,
    canReadRepoFiles
      ? loadNativeInputForUser(db, user.id, runId)
          .then((value) => ({ ok: true as const, value }))
          .catch((error: unknown) => {
            if (isRunKnowledgeUnavailable(error)) {
              return { ok: false as const, value: null };
            }
            throw error;
          })
      : Promise.resolve<{ ok: true; value: NativeInputInspection | null }>({
          ok: true,
          value: null,
        }),
    canReadRepoFiles
      ? loadRunScheduledRequest(db, runId, detail.projectId)
      : null,
    getRunTimelineAndCostSummary(runId),
    getRunSettings(runId),
    getRunCapabilityProfiles(runId),
    getRunResolvedCapabilitySet(runId),
    canReadRepoFiles ? readOptionalRunEvidence(runId, detail.projectId) : null,
    canReadRepoFiles && detail.runKind === "flow"
      ? getFlowRunVerification(runId, detail.projectId)
      : null,
    getRunPackageProvenance(runId),
    readRunPeekChildren(user.id, runId, {}),
    loadRunPublicResult(
      db,
      runId,
      { kind: "user", userId: user.id },
      { canReadRepoFiles },
    ),
    detail.runKind === "flow" ? loadRunManifest(runId) : null,
    loadRunTimings(db, [detail.runId]).then((m) => m.get(detail.runId)),
  ]);

  if (!nativeInputOutcome.ok) {
    return { kind: "source_unavailable" as const };
  }
  const nativeInput = nativeInputOutcome.value;
  const { timeline, costSummary } = timelineAndCost;
  const productPresentation = mode === "product" && canReadRepoFiles;
  const isOperational =
    detail.agentKind === "operational" ||
    publicResult?.operationalOutcome != null;
  const hasReviewGate = isFlowReviewGate(detail.runKind, detail.pendingHitl);
  const showReview =
    detail.status === "Review" &&
    canReadRepoFiles &&
    (detail.runKind === "flow" || detail.runKind === "agent");
  const isCutoverHistory = detail.cutoverFailure !== null;
  const flowResultDegradations: FlowResultDegradationCode[] = [];

  const [
    canReturn,
    productRunner,
    artifactLinks,
    handoff,
    rawOperational,
    primaryContinuationAttention,
    admissionLimit,
    flowGraphNodeStatuses,
    dirtySummaryOutcome,
    reviewGateCounts,
    syncAttempt,
    reviewOutcome,
    nextPending,
    restartTarget,
    attentionProjects,
    canDiscussRunAgent,
  ] = await Promise.all([
    canOfferTaskReturn(db, role, user.id, runId, detail),
    productPresentation
      ? loadActiveRunSession(db, detail.runId).then(
          (active) => active?.runnerSnapshot ?? null,
        )
      : null,
    productPresentation ? listProductArtifactLinks(detail.runId) : [],
    productPresentation && canAct && detail.projectId
      ? loadProductTaskHandoff(detail.projectSlug, detail.runId)
      : undefined,
    isOperational
      ? (publicResult?.operationalOutcome ??
        loadOperationalOutcome(
          db,
          runId,
          { kind: "user", userId: user.id },
          { includeEvidence: canReadRepoFiles },
        ))
      : null,
    detail.runKind === "agent" && detail.agentKind === "code_delivery" &&
      detail.executionRole === "primary" && detail.status === "Running"
      ? loadPrimaryContinuationAttention(db, runId, { kind: "user", userId: user.id })
      : undefined,
    detail.status === "Pending" && detail.taskNumber !== null
      ? loadTaskLaunchIntegrityLimit(db, runId)
      : undefined,
    detail.runKind === "flow" && loadedManifest?.compatible
      ? getRunNodeStatusesFromTimeline(runId, timeline)
      : null,
    // ADR-071 D5 & M30 (ADR-082): pre-review dirty detection ONLY when the
    // pending gate is a human review gate and viewer can read repo files; every
    // other run pays nothing and never leaks local dirty paths to viewers.
    hasReviewGate &&
    canReadRepoFiles &&
    (detail.status === "NeedsInput" || detail.status === "NeedsInputIdle")
      ? (async (): Promise<{
          summary: DirtySummary | null;
          degraded: boolean;
        }> => {
          if (detail.worktreePath !== null && !detail.addressedCheckout) {
            try {
              const porcelain = await statusPorcelain({
                worktreePath: detail.worktreePath,
              });
              const summary = computeDirtySummary(porcelain);

              return {
                summary: summary.total > 0 ? summary : null,
                degraded: false,
              };
            } catch {
              return { summary: null, degraded: true };
            }
          }
          if (detail.addressedCheckout && canReadRepoFiles) {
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

                return {
                  summary: {
                    files,
                    staged: 0,
                    unstaged: files.length - untracked,
                    untracked,
                    total: files.length,
                  },
                  degraded: false,
                };
              }

              return { summary: null, degraded: false };
            } catch {
              return { summary: null, degraded: true };
            }
          }

          return { summary: null, degraded: false };
        })()
      : Promise.resolve({ summary: null as DirtySummary | null, degraded: false }),
    // ADR-071 D5: thread counts ONLY when the pending gate is a human review gate.
    hasReviewGate
      ? getReviewGateThreadCounts(detail.runId, detail.projectId, "review")
      : Promise.resolve<ReviewThreadCounts | null>(null),
    !isOperational && (detail.runKind === "flow" || detail.runKind === "agent")
      ? loadLatestRunSyncAttempt(detail.runId)
      : null,
    showReview
      ? (async (): Promise<{
          data: ReviewPanelData;
          degraded: boolean;
        }> => {
          try {
            const data = detail.addressedCheckout
              ? await buildAddressedReviewPanelData(detail, db)
              : await buildReviewPanelData(detail, db);

            return { data, degraded: false };
          } catch (err) {
            if (isMaisterError(err)) {
              const fallbackPolicy =
                detail.deliveryPolicySnapshot ??
                deliveryPolicyFromLegacyPromotionMode({
                  projectPromotionMode: detail.promotionMode,
                  projectMainBranch:
                    detail.targetBranch ?? detail.projectMainBranch,
                });

              return {
                data: {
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
                },
                degraded: true,
              };
            }
            throw err;
          }
        })()
      : Promise.resolve(null),
    !detail.pendingHitl && !isCutoverHistory && canAct && detail.projectId
      ? nextPendingTask(detail.projectId, user.id, detail.runId)
      : null,
    canAct &&
    detail.status === "Failed" &&
    Boolean(loadedManifest?.compatible) &&
    !isOperational &&
    !isCutoverHistory &&
    !detail.pruned &&
    !detail.archived
      ? loadFailedNodeRestartTarget(db, runId)
      : null,
    mode === "engineering" &&
    detail.runKind !== "scratch" &&
    isLiveRunStatus(detail.status) &&
    !isOperational &&
    !nativeInput &&
    !personalReview &&
    !scheduledRequest &&
    structuredAskIds.length === 0
      ? readRunAttentionProjects(user, initialChildPage)
      : null,
    canAct &&
    canReadRepoFiles &&
    detail.runKind === "agent" &&
    detail.sourceAgentId &&
    detail.taskId &&
    !isOperational &&
    ["Done", "Failed", "Crashed", "Abandoned"].includes(detail.status)
      ? isProjectAgentDiscussable(db, detail.projectId, detail.sourceAgentId)
      : false,
  ]);

  if (dirtySummaryOutcome.degraded) {
    flowResultDegradations.push("dirty-summary-unavailable");
  }
  const dirtySummary = dirtySummaryOutcome.summary;

  if (reviewOutcome?.degraded) {
    flowResultDegradations.push("review-diff-fallback");
  }
  const reviewData = reviewOutcome?.data ?? null;

  const operational =
    rawOperational && !canReadRepoFiles && rawOperational.cleanup
      ? {
          ...rawOperational,
          cleanup: { ...rawOperational.cleanup, evidenceIds: [] },
        }
      : rawOperational;

  const flowGraph: RunDetailFlowGraph | null =
    detail.runKind === "flow" &&
    loadedManifest?.compatible &&
    flowGraphNodeStatuses
      ? {
          topology: buildGraphTopology(compileManifest(loadedManifest.manifest)),
          layout: presentationLayout(loadedManifest.manifest),
          statuses: flowGraphNodeStatuses,
          nodeTooltips: buildFlowNodeTooltipsFromManifest(
            loadedManifest.manifest,
          ),
        }
      : null;

  const inspectorChangeScope: "review" | "uncommitted" | "run" = hasReviewGate
    ? "review"
    : dirtySummary
      ? "uncommitted"
      : "run";

  const syncTargetBranch =
    showReview &&
    reviewData &&
    reviewData.promotionMode !== "publish_branch" &&
    !reviewData.legacyNeedsRelaunch
      ? reviewData.targetBranch
      : null;

  const [reviewReadiness, syncPanel, changeSummaryOutcome] = await Promise.all([
    showReview
      ? (verification?.rollup ?? getRunReadiness(detail.runId, detail.projectId))
      : null,
    syncTargetBranch
      ? (async () => {
          const inProgress =
            syncAttempt && !syncAttempt.settled
              ? { phase: syncAttempt.phase }
              : null;

          if (!detail.addressedCheckout && detail.parentRepoPath !== null) {
            return buildRunSyncPanelData({
              parentRepoPath: detail.parentRepoPath,
              branch: detail.branch,
              targetBranch: syncTargetBranch,
              syncRunnerId: detail.syncRunnerId,
              inProgress,
            });
          }
          if (detail.addressedCheckout) {
            const catalog = await loadAddressedRunnerCatalog(db).catch(
              () => [],
            );

            return {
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

          return null;
        })()
      : null,
    !canReadRepoFiles
      ? Promise.resolve({
          value: null as RunInspectorChangeSummary | null,
          unavailable: false,
        })
      : getRunChangeSummary({
          runId: detail.runId,
          scope: inspectorChangeScope,
        })
          .then((value) => ({
            value: value as RunInspectorChangeSummary | null,
            unavailable: false,
          }))
          .catch((err: unknown) => {
            if (!isMaisterError(err)) throw err;

            return { value: null, unavailable: true };
          }),
  ]);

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
    graph: flowGraph
      ? {
          topology: flowGraph.topology,
          layout: flowGraph.layout,
          statuses: flowGraph.statuses,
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
  });

  // Pre-render TOCTOU disclosure & transactional project read grant rechecks
  // immediately before memory projection and RSC render.
  try {
    await assertRunKnowledgeDisclosure(
      db,
      { kind: "user", userId: user.id },
      runId,
    );
  } catch (error) {
    if (isRunKnowledgeUnavailable(error)) {
      return { kind: "source_unavailable" as const };
    }
    throw error;
  }

  const grant = canReadRepoFiles
    ? lockProjectRepositoryReadGrant
    : lockProjectReadGrant;

  if (!(await db.transaction((tx) => grant(tx, detail.projectId, user.id)))) {
    return { kind: "not_found" as const };
  }

  let isolationSnapshot: Awaited<
    ReturnType<typeof readRunIsolationSnapshotForViewer>
  >;

  try {
    isolationSnapshot = await readRunIsolationSnapshotForViewer(
      db,
      user.id,
      runId,
    );
  } catch (error) {
    if (isRunKnowledgeUnavailable(error)) {
      return { kind: "source_unavailable" as const };
    }
    if (
      isRunUnavailableError(error) ||
      (isMaisterError(error) && error.code === "UNAUTHORIZED")
    ) {
      return { kind: "not_found" as const };
    }
    throw error;
  }

  let initialMemoryContext: Awaited<
    ReturnType<typeof loadRunInjectedMemoryForViewer>
  > | null = null;

  try {
    initialMemoryContext = await loadRunInjectedMemoryForViewer(
      db,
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

  const viewerLifecycleActions = lifecycleActionsForViewer(detail, user.id);

  log.debug(
    {
      runId: detail.runId,
      runKind: detail.runKind,
      canReadRepoFiles,
      hasPublicResult: publicResult !== null,
      resultStatus: publicResult?.resultStatus ?? null,
      showReview,
    },
    "run detail layout projected",
  );

  return {
    kind: "ok" as const,
    canReturn,
    detail,
    role,
    canAct,
    canReadRepoFiles,
    structuredAskIds,
    structuredAsks,
    waitId,
    mode,
    personalReview,
    productPresentation,
    productRunner,
    nativeInput,
    artifactLinks,
    handoff,
    scheduledRequest,
    timeline,
    costSummary,
    settings,
    capabilityProfiles,
    capabilityNodes,
    resolvedSet,
    evidence,
    verification,
    packageProvenance,
    initialChildPage,
    publicResult,
    isOperational,
    operational,
    primaryContinuationAttention,
    admissionLimit,
    flowGraph,
    hasReviewGate,
    dirtySummary,
    reviewGateCounts,
    showReview,
    reviewData,
    reviewReadiness,
    syncAttempt,
    syncPanel,
    runTiming,
    nowMs,
    flowResultDto,
    inspectorChangeScope,
    changeSummary: changeSummaryOutcome.value,
    changeSummaryUnavailable: changeSummaryOutcome.unavailable,
    isCutoverHistory,
    nextPending,
    restartTarget,
    attentionProjects,
    canDiscussRunAgent,
    canRetryIsolationVerification: isolationSnapshot.canRetryVerification,
    isolationEvidence: isolationSnapshot.isolation,
    initialMemoryContext,
    viewerLifecycleActions,
  };
}
