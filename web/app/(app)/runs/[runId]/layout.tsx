import { requireLocalProjectPath } from "@/lib/project-source";
import type { EnforcementSnapshotEntry } from "@/lib/db/schema";
import type { FlowResultDegradationCode } from "@/lib/runs/flow-result-dto";
import type { ResultStatus } from "@/lib/run-results/types";
import type { ReactElement, ReactNode } from "react";
import type { NativeInputInspection } from "@/lib/orchestrator/native-input-read";
import type { ReviewedPromotionSource } from "@/lib/runs/promotion-operation";

import { and, eq, inArray } from "drizzle-orm";
import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { notFound, redirect } from "next/navigation";
import {
  ArrowRightIcon,
  ExclamationTriangleIcon,
} from "@heroicons/react/24/outline";
import pino from "pino";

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
import { RunWaitCard } from "@/components/runs/run-wait-card";
import { RunAutonomousDecisions } from "@/components/runs/run-autonomous-decisions";
import { latestRunWaitId } from "@/lib/waits/session";
import { RunLiveRefresh } from "@/components/runs/run-live-refresh";
import { RunPeekController } from "@/components/runs/run-peek-controller";
import { AttentionPageScope } from "@/components/attention/attention-page-scope";
import {
  readRunAttentionProjects,
  readRunPeekChildren,
} from "@/lib/runs/peek-read-model";
import {
  type RunInspectorAction,
  type RunInspectorChangeSummary,
  type RunInspectorChildRun,
  type RunInspectorChildRunsLabels,
  type RunInspectorFlowSummary,
  type RunInspectorLabels,
} from "@/components/runs/run-inspector";
import {
  FlowChecksLink,
  InspectorFlowChecks,
} from "@/components/runs/flow-checks-link";
import { ReadinessSummary } from "@/components/run/readiness-summary";
import {
  ResolvedCapabilitySetPanel,
  type ResolvedCapabilitySetLabels,
} from "@/components/runs/resolved-capability-set-panel";
import { RunShell, type RunShellLabels } from "@/components/runs/run-shell";
import { ExecutionPolicyBadge } from "@/components/runs/execution-policy-badge";
import {
  ReviewPanel,
  type ReviewPanelDiff,
  type ReviewPanelLabels,
} from "@/components/runs/review-panel";
import FileTree, {
  type FileTreeLabels,
} from "@/components/workbench/file-tree";
import { WorkbenchLifecycleActions } from "@/components/workbench/lifecycle-actions";
import RunDiff, {
  type RunDiffLabels,
  type RunDiffReviewContext,
  type RunDiffScopeLabels,
} from "@/components/workbench/run-diff";
import {
  ReviewWorkspace,
  ReviewWorkspaceUnavailable,
} from "@/components/workbench/review-workspace";
import { WorkbenchPanel } from "@/components/workbench/workbench-panel";
import { type WorkbenchTabsLabels } from "@/components/workbench/workbench-tabs";
import {
  hasActiveGlobalRole,
  getProjectRole,
  getSessionUser,
  projectRolesForActions,
} from "@/lib/authz";
import { lockProjectReadGrant, lockProjectRepositoryReadGrant } from "@/lib/project-action-authority";
import { RunKnowledgeNavigation } from "@/components/brain/run-knowledge-navigation";
import { LessonExtraction } from "@/components/brain/lesson-extraction";
import { isSettledRunStatus } from "@/lib/runs/run-status-sets";
import { hitlRequests, workspaces } from "@/lib/db/schema";
import { projectSessionRunStructuredAsk } from "@/lib/services/structured-ask-references";
import { structuredAskDeclaration } from "@/lib/structured-ask";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  readAddressedWorkspacePublicationTarget,
  readAddressedWorkspaceStatus,
} from "@/lib/execution-host/workspace-preparation";
import {
  assertRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { loadRunInjectedMemoryForViewer } from "@/lib/brain/injected-memory-read";
import {
  authorizeProjectScratchRun,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";
import { RunSourceUnavailable } from "@/components/runs/run-source-unavailable";
import {
  buildPreparedDiffCacheEntry,
  getCachedPreparedDiff,
  setCachedPreparedDiff,
} from "@/lib/diff/cache";
import { prepareDiff, prepareDiffSummary } from "@/lib/diff/prepare";
import { readAddressedReviewSource } from "@/lib/runs/review-source";
import { reposRoot, worktreesRoot } from "@/lib/instance-config";
import {
  formatProjectRepoPath,
  formatRunWorktreePath,
} from "@/lib/project-path-display";
import { compileManifest } from "@/lib/flows/graph/compile";
import { buildFlowNodeTooltipsFromManifest } from "@/lib/flows/graph/node-tooltips";
import { isFlowReviewGate } from "@/lib/flows/review-gate";
import { nextPendingTask } from "@/lib/inbox/next-pending-task";
import {
  planReviewDecisionFromSchema,
  planReviewParentFromSchema,
} from "@/lib/flows/plan-review-view";
import {
  getReviewGateThreadCounts,
  type ReviewThreadCounts,
} from "@/lib/review-comments/run-diff-source";
import { PENDING_HITL_RUN_STATUS } from "@/lib/services/hitl";
import { presentationLayout } from "@/lib/flows/graph/presentation-layout";
import { buildGraphTopology } from "@/lib/queries/flow-graph-view";
import {
  getRunNodeStatusesFromTimeline,
  type RunNodeStatuses,
} from "@/lib/queries/run-node-status";
import { loadRunManifest } from "@/lib/queries/run-manifest";
import {
  getFlowRunVerification,
  getRunReadiness,
} from "@/lib/queries/readiness";
import {
  getRunCapabilityProfiles,
  getRunDetail,
  lifecycleActionsForViewer,
  getRunResolvedCapabilitySet,
  getRunSettings,
  getRunTimelineAndCostSummary,
} from "@/lib/queries/run";
import { getRunPackageProvenance } from "@/lib/local-packages/versions";
import { buildCostSummaryFacts } from "@/lib/runs/cost-summary-facts";
import {
  diffNameStatus,
  diffRange,
  resolveBaseCommit,
  resolveBaseRef,
  resolveRefSha,
  statusPorcelain,
} from "@/lib/worktree";
import { RunSyncAttempt } from "@/components/runs/run-sync-attempt";
import {
  buildRunSyncPanelData,
  loadLatestRunSyncAttempt,
} from "@/lib/runs/sync-panel-data";
import { loadAddressedRunnerCatalog } from "@/lib/acp-runners/catalog";
import { gitPanelHref } from "@/lib/workbench-git/panel-link";
import {
  deliveryPolicyFromLegacyPromotionMode,
  type DeliveryPolicy,
  type DeliveryPolicyStrategy,
} from "@/lib/runs/delivery-policy";
import {
  computeDirtySummary,
  type DirtySummary,
} from "@/lib/runs/dirty-resolution";
import {
  buildFlowRunResultReadModel,
  readOptionalRunEvidence,
} from "@/lib/runs/flow-result-read-model";
import { getRunChangeSummary } from "@/lib/runs/change-summary";
import {
  deriveInspectorActions,
  type InspectorActionId,
} from "@/lib/runs/inspector-actions";
import { type WorkbenchRunStatus } from "@/lib/workbench-lifecycle/policy";
import { RUN_STATUS_KEYS, type RunStatusKey } from "@/lib/runs/run-status-tone";
import { runChangesHref, runReviewHref } from "@/lib/runs/run-query-state";
import { DirtyResolutionBanner } from "@/components/runs/dirty-resolution-banner";
import { DeliveryPolicyCancelButton } from "@/components/runs/delivery-policy-cancel-button";
import { GateChatPanel } from "@/components/runs/gate-chat-panel";
import { AutoPromotionPanel } from "@/components/runs/auto-promotion-panel";
import { CutoverFailureBanner } from "@/components/runs/cutover-failure-banner";

const log = pino({
  name: "run-detail-layout",
  level: process.env.LOG_LEVEL ?? "info",
});

type LayoutProps = {
  children: ReactNode;
  params: Promise<{ runId: string }>;
};

type RunDetailForReview = Awaited<ReturnType<typeof getRunDetail>> & object;

// Resolve the ReviewPanel props for a workspace-backed run at `Review`. Legacy-row safe
// (§3.6): null branch metadata is filled from project defaults / merge-base;
// when no safe diff base can be derived the panel renders the relaunch state.
const EMPTY_DIFF: ReviewPanelDiff = {
  files: [],
  perFile: [],
  truncated: false,
};

type ReviewPanelData = {
  baseBranch: string | null;
  baseCommit: string | null;
  targetBranch: string | null;
  reviewedTargetCommit: string | null;
  promotionMode: DeliveryPolicyStrategy;
  deliveryPolicy: DeliveryPolicy;
  diff: ReviewPanelDiff;
  driftDetected: boolean;
  legacyNeedsRelaunch: boolean;
  reviewedSource?: ReviewedPromotionSource;
  addressedReviewUnavailable?: boolean;
  addressedDirty?: boolean;
};

async function buildAddressedReviewPanelData(
  detail: RunDetailForReview,
): Promise<ReviewPanelData> {
  const targetBranch = detail.targetBranch ?? detail.projectMainBranch;
  const deliveryPolicy =
    detail.deliveryPolicySnapshot ??
    deliveryPolicyFromLegacyPromotionMode({
      projectPromotionMode: detail.promotionMode,
      projectMainBranch: targetBranch,
    });
  const db = getDb();
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, detail.runId));

  if (
    !workspace ||
    workspace.executionWorkspaceId !== detail.addressedCheckout?.handle
  )
    throw new MaisterError(
      "CONFLICT",
      "The selected workspace changed during Review",
    );
  const { workspace: before } = await readAddressedWorkspaceStatus(
    db,
    workspace,
  );
  const [source, target] = await Promise.all([
    readAddressedReviewSource({
      db,
      workspace,
      signal: AbortSignal.timeout(8_000),
    }),
    deliveryPolicy.strategy === "publish_branch" || !workspace.projectId
      ? null
      : readAddressedWorkspacePublicationTarget(db, workspace, {
          remoteId: workspace.projectId,
          targetRef: `refs/heads/${targetBranch}`,
        }),
  ]);
  const { workspace: after, workingTree } = await readAddressedWorkspaceStatus(
    db,
    workspace,
  );

  if (!before.observedCommit || before.observedCommit !== after.observedCommit)
    throw new MaisterError(
      "CONFLICT",
      "The selected workspace HEAD changed during Review",
    );

  return {
    baseBranch: detail.baseBranch,
    baseCommit: source.baseCommit,
    targetBranch,
    reviewedTargetCommit: target?.priorTarget ?? null,
    addressedDirty: workingTree !== "clean",
    promotionMode: deliveryPolicy.strategy,
    deliveryPolicy,
    diff: await prepareDiff(source.diff, source.truncated),
    driftDetected: false,
    legacyNeedsRelaunch: false,
    reviewedSource: {
      head: before.observedCommit,
      fingerprint: source.fingerprint,
    },
  };
}

async function buildReviewPanelData(
  detail: RunDetailForReview,
): Promise<ReviewPanelData> {
  const targetBranch = detail.targetBranch ?? detail.projectMainBranch;
  const deliveryPolicy =
    detail.deliveryPolicySnapshot ??
    deliveryPolicyFromLegacyPromotionMode({
      projectPromotionMode: detail.promotionMode,
      projectMainBranch: targetBranch,
    });
  const promotionMode = deliveryPolicy.strategy;

  const worktreePath = requireLocalProjectPath(detail.worktreePath, "app/(app)/runs/[runId]/layout");
  // The diff base: the EXACT commit the run forked from (a stable point — the
  // target branch may have advanced since), else the recorded base branch, else
  // the merge-base of the run branch against the project main branch (M11b).
  let diffBaseRef: string;

  if (detail.baseCommit) {
    diffBaseRef = detail.baseCommit;
  } else if (detail.baseBranch) {
    diffBaseRef = detail.baseBranch;
  } else {
    try {
      diffBaseRef = await resolveBaseRef({
        worktreePath,
        branch: detail.branch,
        mainBranch: detail.projectMainBranch,
      });
    } catch {
      // A pre-M18 run whose diff base cannot be derived → relaunch to promote.
      return {
        baseBranch: detail.baseBranch,
        baseCommit: detail.baseCommit,
        targetBranch: null,
        reviewedTargetCommit: null,
        promotionMode,
        deliveryPolicy,
        diff: EMPTY_DIFF,
        driftDetected: false,
        legacyNeedsRelaunch: true,
      };
    }
  }

  const [baseSha, headSha] = await Promise.all([
    detail.baseCommit
      ? Promise.resolve(detail.baseCommit)
      : resolveRefSha(worktreePath, diffBaseRef).catch(() => null),
    resolveRefSha(worktreePath, detail.branch).catch(() => null),
  ]);
  const cacheKey =
    baseSha && headSha
      ? `sha:${detail.worktreePath}:${baseSha}:${headSha}`
      : null;
  const cached = cacheKey ? getCachedPreparedDiff(cacheKey) : undefined;
  let diff: ReviewPanelDiff;

  if (cached) {
    diff = cached.prepared;
  } else {
    const effectiveBase = baseSha ?? diffBaseRef;
    const effectiveHead = headSha ?? detail.branch;
    const [{ text: rawDiff, truncated }, nameStatus] = await Promise.all([
      diffRange({
        worktreePath,
        baseRef: effectiveBase,
        branch: effectiveHead,
      }),
      baseSha && headSha
        ? diffNameStatus({
            worktreePath,
            baseRef: baseSha,
            branch: headSha,
          }).catch(() => null)
        : Promise.resolve(null),
    ]);

    try {
      const prepared = await prepareDiff(rawDiff, truncated);

      diff = prepared;
      if (cacheKey && nameStatus) {
        setCachedPreparedDiff(
          cacheKey,
          buildPreparedDiffCacheEntry({ nameStatus, prepared }),
        );
      }
    } catch (err) {
      if (isMaisterError(err)) throw err;

      const summary = prepareDiffSummary(rawDiff, truncated);

      log.warn(
        {
          runId: detail.runId,
          err: err instanceof Error ? err.message : String(err),
          fileCount: summary.files.length,
        },
        "review panel diff preparation failed — degrading to summary without rich bundles",
      );
      diff = {
        files: summary.files,
        perFile: [],
        truncated: summary.truncated,
      };
    }
  }

  // The live target HEAD this surface is reviewed against — carried into the
  // promote payload as the optimistic-concurrency drift token (§3.7). Drift is
  // detected SERVER-SIDE at promote time (live HEAD ≠ this token), then the
  // panel flips to the drift state — it is never pre-computed at render.
  let reviewedTargetCommit: string | null = null;

  if (promotionMode !== "publish_branch") {
    try {
      reviewedTargetCommit = await resolveBaseCommit({
        projectRepoPath: requireLocalProjectPath(detail.projectRepoPath, "app/(app)/runs/[runId]/layout"),
        baseRef: targetBranch,
      });
    } catch {
      reviewedTargetCommit = null;
    }
  }

  return {
    baseBranch: detail.baseBranch ?? diffBaseRef,
    baseCommit: detail.baseCommit,
    targetBranch,
    reviewedTargetCommit,
    promotionMode,
    deliveryPolicy,
    diff,
    driftDetected: false,
    legacyNeedsRelaunch: false,
  };
}

function offersTakeover(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") return false;
  const s = schema as { review?: boolean; allowedDecisions?: string[] };

  return Boolean(s.review) && (s.allowedDecisions ?? []).includes("takeover");
}

function staleSummaryText(
  summary: Record<string, unknown> | null,
): string | null {
  if (summary === null) return null;
  const count = summary.count;

  if (typeof count === "number" && count > 0) {
    return String(count);
  }

  return "!";
}

function formatTokens(locale: string, value: number): string {
  return new Intl.NumberFormat(locale).format(value);
}

function formatDuration(durationMs: number | null): string {
  if (durationMs === null) return "-";
  const seconds = Math.round(durationMs / 1000);

  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);

  if (minutes < 60) return `${minutes}m`;

  return `${Math.round(minutes / 60)}h`;
}

function workbenchRunStatus(status: string): WorkbenchRunStatus {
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

function unavailableChangeSummary(reason: string): RunInspectorChangeSummary {
  return {
    fileCount: 0,
    additions: 0,
    deletions: 0,
    unavailable: true,
    unavailableReason: reason,
    files: [],
  };
}

// The persistent run-detail boundary (ADR-066 / FINDING A): a nested layout
// receives `params` but NOT `searchParams`, and Next preserves it across child
// soft-navigations that only change the query string. ALL runId-scoped heavy
// loads (flow-graph compile + graph statuses + buildReviewPanelData + the
// timeline/evidence/readiness/settings/capability reads) live here so a
// `?file=`/`?wb=`/`?diffview=` change re-renders ONLY the child page — never
// these loaders. The `?file=`-driven blob read + <CodeView> are the `children`.
export default async function RunDetailLayout({
  children,
  params,
}: LayoutProps): Promise<ReactElement> {
  const { runId } = await params;

  const user = await getSessionUser();

  if (!user) redirect("/login");

  const detail = await getRunDetail(runId);

  if (!detail) notFound();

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
  });
  const showAgentCenter =
    isOperational || shouldRenderAgentRunCenter(flowResultDto);

  const wallDurationMs = detail.endedAt
    ? Math.max(0, detail.endedAt.getTime() - detail.startedAt.getTime())
    : Math.max(0, nowMs - detail.startedAt.getTime());
  const policy = detail.deliveryPolicySnapshot;
  const displayWorktreePath = formatRunWorktreePath(
    detail.worktreePath,
    worktreesRoot(),
  );
  const displayParentRepoPath = formatProjectRepoPath(
    detail.parentRepoPath,
    reposRoot(),
  );
  const reviewDiffHref = runReviewHref(detail.runId);
  const inspectorChangeScope = hasReviewGate
    ? "review"
    : dirtySummary
      ? "uncommitted"
      : "run";
  let changeSummary: RunInspectorChangeSummary | null = null;

  try {
    changeSummary = await getRunChangeSummary({
      runId: detail.runId,
      scope: inspectorChangeScope,
    });
  } catch (err) {
    if (!isMaisterError(err)) throw err;

    changeSummary = unavailableChangeSummary(t("inspectorUnavailable"));
  }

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
  const costFacts = buildCostSummaryFacts(costSummary, costLabels, locale);
  const wallClockLabel = tTiming("duration");
  const inspectorFacts = [
    { label: t("flowCenterStatus"), value: detail.status },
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
    { label: t("inspectorRunKind"), value: detail.runKind },
    { label: t("headerBranch"), value: detail.branch },
    { label: t("baseBranch"), value: detail.baseBranch ?? "-" },
    ...(policy?.strategy === "publish_branch"
      ? []
      : [{ label: t("targetBranch"), value: detail.targetBranch ?? "-" }]),
    {
      label: t("inspectorWorktree"),
      value: detail.pruned
        ? `${displayWorktreePath} (${t("inspectorWorktreeRemoved")})`
        : detail.archived
          ? `${displayWorktreePath} (${t("inspectorWorktreeArchived")})`
          : displayWorktreePath,
    },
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
    { label: wallClockLabel, value: formatDuration(wallDurationMs) },
    {
      label: t("deliveryPolicyTitle"),
      value:
        policy?.strategy === "publish_branch"
          ? t("promotionPublishBranch")
          : policy
            ? `${policy.strategy} / ${policy.push} / ${policy.trigger}`
            : t("policyLegacy"),
    },
    {
      label: t("executionPolicyTitle"),
      value: detail.executionPolicy
        ? `${detail.executionPolicy.preset}${detail.executionPolicy.overrides ? " *" : ""}`
        : "supervised",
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
              durationLabel: entry ? formatDuration(entry.durationMs) : null,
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
              durationLabel: formatDuration(entry.durationMs),
              tokenLabel:
                entry.tokens.total > 0
                  ? `${formatTokens(locale, entry.tokens.total)} ${t("flowCenterTokens")}`
                  : null,
            })),
          }
        : null;
  const inspectorActionLabels: Record<InspectorActionId, string> = {
    stop: t("inspectorActionStop"),
    recover: t("inspectorActionRecover"),
    snapshotCommit: t("inspectorActionSnapshotCommit"),
    exportBranch: t("inspectorActionExportBranch"),
    handoffBranch: t("inspectorActionHandoffBranch"),
    // ADR-181 D16: the git panel's ids share the ONE lifecycle label set.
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
  const deliveryMode =
    reviewData?.deliveryPolicy.strategy === "publish_branch"
      ? null
      : reviewData?.deliveryPolicy.strategy === "pull_request"
        ? "pull_request"
        : showReview
          ? "local"
          : null;
  const isCutoverHistory = detail.cutoverFailure !== null;
  // Once nothing here waits for an answer (the last decision, an approval), a
  // reviewer goes straight on to the next task in this project's inbox.
  const nextPending =
    !detail.pendingHitl && !isCutoverHistory && canAct && detail.projectId
      ? await nextPendingTask(detail.projectId, user.id, detail.runId)
      : null;
  const hasWorkbench = !!flowGraphData || showAgentCenter || isCutoverHistory;
  const deliveryHref =
    hasWorkbench && !isOperational
      ? runChangesHref(`/runs/${detail.runId}`)
      : "#review-panel";
  // ADR-181 D2: the viewer's own set — the claim owner of an open rework claim
  // gets the git set; `detail.lifecycleActions` is the viewer-less projection.
  const viewerLifecycleActions = lifecycleActionsForViewer(detail, user.id);
  const policyActions = deriveInspectorActions({
    runId: detail.runId,
    runKind: detail.runKind,
    runStatus: workbenchRunStatus(detail.status),
    scratchDialogStatus: null,
    // ADR-181 D2: the ROW decides, not the display path (which falls back to
    // the project repo when there is no workspace).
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
    viewerUserId: user.id,
  }).map<RunInspectorAction>((action) => ({
    id: action.id,
    label: inspectorActionLabels[action.id],
    // ADR-181 C34: the deep link into the git panel; the inspector lists only
    // href-bearing items.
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
    showReview && reviewData && headerPromotionPolicy?.disabled === false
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
  const pendingInputActions: RunInspectorAction[] =
    detail.pendingHitl && !isCutoverHistory
      ? [
          {
            id: "openPendingInput",
            label: t("inspectorActionOpenPendingInput"),
            href: "#pending-input",
          },
        ]
      : [];
  const gateChatActions: RunInspectorAction[] =
    !isCutoverHistory &&
    detail.pendingHitl &&
    (detail.pendingHitl.kind === "human" || detail.pendingHitl.kind === "form")
      ? [
          {
            id: "openAgentChat",
            label: t("inspectorActionOpenAgentChat"),
            href: "#agent-chat",
          },
        ]
      : [];
  const dirtyGateActions: RunInspectorAction[] = dirtySummary
    ? [
        {
          id: "viewUncommittedDiff",
          label: t("inspectorActionViewUncommittedDiff"),
          href: reviewDiffHref,
        },
      ]
    : [];
  const reviewGateActions: RunInspectorAction[] = hasReviewGate
    ? [
        {
          id: "reviewChanges",
          label: t("flowCenterReviewChanges"),
          href: reviewDiffHref,
        },
      ]
    : [];
  const inspectorActions: RunInspectorAction[] = [
    ...(isOperational ? [] : dirtyGateActions),
    ...(isOperational ? [] : reviewGateActions),
    ...pendingInputActions,
    ...gateChatActions,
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
  const currentNodeLabel =
    flowGraphData?.topology.nodes.find((n) => n.id === detail.currentStepId)
      ?.displayLabel ?? null;
  const shellTitle =
    detail.taskTitle ??
    detail.taskRef ??
    detail.sourceAgentDisplayName ??
    detail.sourceAgentId ??
    (isOperational ? tOperational("title") : detail.branch);
  const provenanceSuffix = packageProvenance
    ? ` · ${t("fromPackage", {
        name:
          packageProvenance.localPackageName ?? packageProvenance.packageName,
        version: packageProvenance.versionLabel,
      })}`
    : "";
  const shellSubtitle = detail.flowRef
    ? `${detail.flowRef}${currentNodeLabel ? ` › ${currentNodeLabel}` : ""}${provenanceSuffix}`
    : `${t("eyebrow")} / ${detail.projectSlug}`;

  // T-C1: the node-settings, capability-profile, and resolved-capability-set
  // blocks moved out of the run-detail center into the inspector Flow tab to
  // keep the center focused on the agent transcript. Panels are reused as-is.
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

  const restartTarget =
    canAct &&
    detail.status === "Failed" &&
    flowGraphData &&
    !isOperational &&
    !isCutoverHistory &&
    !detail.pruned &&
    !detail.archived
      ? await loadFailedNodeRestartTarget(getDb(), runId)
      : null;
  const interruptControl = canInterruptNode ? (
    <NodeInterruptTrigger canAct={canAct} runId={runId} />
  ) : null;
  const currentStepHasHeader =
    !!flowGraphData &&
    !isOperational &&
    flowResultDto.graph.kind === "ready" &&
    flowResultDto.graph.nodes.some((node) => node.id === detail.currentStepId);
  const projectFlow = detail.runKind === "flow";
  const policyBadge = (
    <ExecutionPolicyBadge
      labels={{
        supervised: t("execPolicySupervised"),
        assisted: t("execPolicyAssisted"),
        unattended: t("execPolicyUnattended"),
        custom: t("execPolicyCustom"),
      }}
      policy={detail.executionPolicy}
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
            outputRepairKey={flowGraphData?.statuses.outputRepairKey ?? null}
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
          detail.addressedCheckout ? null : headerPromotionOperation
        }
        prState={detail.prState}
        reviewHref={
          nextAction?.href === deliveryHref
            ? deliveryHref
            : null
        }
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
          {productText ? (
            <section
              className="min-w-0 rounded-lg border border-line bg-paper p-3"
              data-testid="product-run-transcript"
            >
              {productRunner ? (
                <p className="mb-2 text-xs text-mute">
                  {productRunner.id} · {productRunner.model}
                </p>
              ) : null}
              {handoff && detail.taskNumber != null ? (
                <Link
                  className="mb-2 inline-block text-xs font-semibold text-ink underline"
                  href={`/product/projects/${detail.projectSlug}/new?task=${detail.taskNumber}`}
                  prefetch={false}
                >
                  {productText("discussTask")}
                </Link>
              ) : null}
              <ResultWorkspace
                canShare={productPresentation}
                followupProjectSlug={handoff?.projectSlug}
                handoff={handoff}
                links={artifactLinks}
                runId={detail.runId}
              >
                <RunTranscriptHistory
                  defaultMode="compact"
                  canAnswerStructuredAsk={canAct}
                  nodeId={null}
                  readerId={user.id}
                  runId={detail.runId}
                  scope="run"
                />
              </ResultWorkspace>
            </section>
          ) : null}
          {detail.runnerResolutionWarnings.length > 0 ? (
            <section
              className="flex gap-2 rounded-[10px] border border-amber-line bg-amber-soft px-3 py-2 text-[12px] text-amber"
              data-testid="run-runner-resolution-warnings"
            >
              <ExclamationTriangleIcon
                aria-hidden="true"
                className="mt-[1px] size-4 shrink-0"
              />
              <div className="min-w-0">
                <h2 className="text-[12px] font-semibold">
                  {t("runnerResolutionWarningTitle")}
                </h2>
                <ul className="mt-1 flex list-disc flex-col gap-1 pl-4 font-mono text-[10px] leading-snug">
                  {detail.runnerResolutionWarnings.map((item) => (
                    <li key={item.warning.slotKey}>
                      {item.warning.sessionName
                        ? `${item.warning.sessionName}: ${item.warning.message}`
                        : `${item.sessionName}: ${item.warning.message}`}
                    </li>
                  ))}
                </ul>
              </div>
            </section>
          ) : null}

          {projectFlow ? null : policyBadge}

          {detail.cutoverFailure ? (
            <CutoverFailureBanner
              labels={{
                title: t("cutoverFailureTitle"),
                reason: t("cutoverFailureReason"),
                history: t("cutoverFailureHistory"),
                evidence: t("cutoverFailureEvidence"),
                worktree: t("cutoverFailureWorktree"),
              }}
              locale={locale}
              occurredAt={detail.cutoverFailure.occurredAt}
              runId={detail.runId}
            />
          ) : null}

          {detailActions.length > 0 || (canAct && syncAttempt) ? (
            <WorkbenchLifecycleActions
              actions={detailActions}
              runId={detail.runId}
              runKind={detail.runKind}
              syncAttempt={
                canAct && syncAttempt ? (
                  <RunSyncAttempt attempt={syncAttempt} />
                ) : null
              }
              syncDefaults={{
                strategy: detail.syncStrategyDefault,
                runnerOptions: syncPanel?.sync.runnerOptions ?? [],
                defaultRunnerId: syncPanel?.sync.defaultRunnerId ?? null,
                latestAttemptId: syncAttempt?.id,
              }}
              variant="detail"
              workspaceAvailable={
                Boolean(detail.worktreePath || detail.addressedCheckout) &&
                !detail.pruned
              }
            />
          ) : null}

          {policy?.trigger === "auto_on_ready" && detail.status === "Review" ? (
            <section
              className="rounded-[10px] border border-amber-line bg-amber-soft p-4"
              data-testid="run-delivery-policy-auto"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="m-0 font-mono text-[11px] text-amber">
                  {t("policyAutoBanner")}
                </p>
                <DeliveryPolicyCancelButton
                  labels={{
                    cancel: t("policyCancelAuto"),
                    cancelling: t("policyCancelling"),
                    error: t("policyCancelError"),
                  }}
                  runId={detail.runId}
                />
              </div>
            </section>
          ) : null}

          {detail.branchDelivery?.publication ? (
            <p
              className="rounded-md border border-line-soft bg-paper p-3 font-mono text-sm"
              data-testid="run-branch-delivery-published"
            >
              {t("branchDeliveryPublished", detail.branchDelivery.publication)}
            </p>
          ) : null}

          {!detail.pendingHitl || isCutoverHistory ? primaryResult : null}

          {runIntegrityLimit ? (
            <WorkspaceIntegrityNotice
              isGlobalAdmin={hasActiveGlobalRole(user, "admin")}
              limit={runIntegrityLimit}
              runId={runId}
            />
          ) : null}

          {detail.status === "Failed" || detail.status === "Abandoned" ? (
            <TerminalCauseNotice
              cause={detail.terminalCause}
              labels={terminalCauseLabels}
              status={detail.status}
            />
          ) : null}

          {detail.status === "Crashed" ? (
            <section
              className="mb-6 rounded-[14px] border border-red-300 bg-red-50/60 p-5 dark:border-red-900/60 dark:bg-red-950/30"
              data-testid="run-crashed-section"
              id="run-recovery"
              tabIndex={-1}
            >
              <h2 className="mb-1 inline-flex items-center gap-2 font-sans text-[14px] font-bold tracking-[-0.01em] text-ink before:h-[7px] before:w-[7px] before:rounded-full before:bg-red-500 before:content-['']">
                {t("crashTitle")}
              </h2>
              <TerminalCauseNotice
                cause={detail.terminalCause}
                labels={terminalCauseLabels}
                showTitle={false}
                status={detail.status}
              />
              {detail.recoverable ? (
                <p className="mb-4 text-[13px] leading-[1.4] text-body">
                  {t("crashRecoverableHint")}
                </p>
              ) : (
                <p
                  className="mb-4 text-[13px] leading-[1.4] text-body"
                  data-testid="run-not-recoverable"
                >
                  {t("notRecoverable")}
                </p>
              )}
              {/* Discard is available for EVERY Crashed run (it is the only path
              into the GC countdown); Recover is hidden when there is no
              resumable session. */}
              {canAct && !isOperational ? (
                <RunRecoverActions
                  canRecover={detail.recoverable}
                  runId={detail.runId}
                />
              ) : null}
            </section>
          ) : null}

          <PendingHitlFocusRestorer
            pendingHitlIds={detail.pendingHitls.map(
              (pendingHitl) => pendingHitl.hitlRequestId,
            )}
            runId={detail.runId}
          />

          {detail.pendingHitl && !isCutoverHistory ? (
            (() => {
              const staleText = staleSummaryText(
                detail.pendingHitl.assignmentStaleEvidenceSummary,
              );

              return (
                <section
                  className="rounded-[14px] border border-amber-line bg-[color-mix(in_oklab,var(--amber-soft)_45%,var(--paper))] p-5"
                  data-pending-hitl-card="true"
                  data-testid="pending-input-card"
                  id="pending-input"
                  tabIndex={-1}
                >
                  <h2 className="mb-1 inline-flex items-center gap-2 font-sans text-[14px] font-bold tracking-[-0.01em] text-ink before:h-[7px] before:w-[7px] before:rounded-full before:bg-amber before:content-['']">
                    {t("pendingTitle")}
                    {detail.pendingHitls.length > 1 ? (
                      <span className="font-mono text-[10.5px] font-semibold tracking-[0.04em] text-mute">
                        {t("pendingCount", {
                          count: detail.pendingHitls.length,
                        })}
                      </span>
                    ) : null}
                  </h2>
                  <p className="mb-4 text-[14px] leading-[1.4] text-ink">
                    {planReviewParent
                      ? t("planReviewPrompt")
                      : detail.pendingHitl.prompt}
                  </p>
                  {requestCheck(detail.pendingHitl.verificationGateRowId)}
                  <div className="mb-4 flex flex-wrap gap-2 font-mono text-[10.5px] tracking-[0.02em] text-mute">
                    {detail.pendingHitl.assignmentActionKind ? (
                      <span className="rounded-md border border-amber-line bg-paper px-2 py-1 font-semibold text-ink-2">
                        {t("assignmentAction", {
                          action: detail.pendingHitl.assignmentActionKind,
                        })}
                      </span>
                    ) : null}
                    {detail.pendingHitl.assignmentRoleRefs.length > 0 ? (
                      <span className="rounded-md border border-amber-line bg-paper px-2 py-1 font-semibold text-ink-2">
                        {t("assignmentRoles", {
                          roles:
                            detail.pendingHitl.assignmentRoleRefs.join(", "),
                        })}
                      </span>
                    ) : null}
                    {staleText ? (
                      <span className="rounded-md border border-amber-line bg-paper px-2 py-1 font-semibold text-amber">
                        {t("assignmentStaleEvidence", {
                          count: staleText,
                        })}
                      </span>
                    ) : null}
                    <span className="rounded-md border border-amber-line bg-paper px-2 py-1 font-semibold text-ink-2">
                      {detail.pendingHitl.assigneeLabel
                        ? t("assignmentClaimedBy", {
                            actor: detail.pendingHitl.assigneeLabel,
                          })
                        : t("assignmentUnclaimed")}
                    </span>
                  </div>
                  <div className="mb-4 flex flex-wrap gap-2">
                    <AssignmentActions
                      assigneeUserId={detail.pendingHitl.assigneeUserId}
                      assignmentId={detail.pendingHitl.assignmentId}
                      canAct={canAct}
                      currentUserId={user.id}
                      labels={{
                        claim: t("assignmentClaim"),
                        release: t("assignmentRelease"),
                        takeOver: t("assignmentTakeOver"),
                      }}
                      status={detail.pendingHitl.assignmentStatus}
                    />
                  </div>
                  {detail.pendingHitl &&
                  (detail.pendingHitl.kind === "human" ||
                    detail.pendingHitl.kind === "form") ? (
                    <div id="agent-chat">
                      <GateChatPanel
                        canAct={canAct}
                        hitlRequestId={detail.pendingHitl.hitlRequestId}
                        labels={{
                          title: t("chatTitle"),
                          placeholder: t("chatPlaceholder"),
                          send: t("chatSend"),
                          sending: t("chatSending"),
                          unavailable: t("chatUnavailable"),
                          idleCostWarning: t("chatIdleCostWarning"),
                          revertNotice: t("chatRevertNotice"),
                          agentLabel: t("chatAgentLabel"),
                          error: t("chatError"),
                          transcript: {
                            thinking: t("chatThinking"),
                            rawEvent: t("chatRawEvent"),
                            input: t("chatToolInput"),
                            result: t("chatToolResult"),
                            copy: t("chatCopy"),
                            copied: t("chatCopied"),
                            toolCount: "{name} ×{count}",
                          },
                        }}
                        runId={detail.runId}
                      />
                    </div>
                  ) : null}
                  {detail.pendingHitl &&
                  hasReviewGate &&
                  (dirtySummary || detail.pendingHitl.dirtyResolution) ? (
                    <DirtyResolutionBanner
                      canAct={canAct}
                      diffHref={reviewDiffHref}
                      dirty={
                        dirtySummary ?? {
                          files: [],
                          staged: 0,
                          unstaged: 0,
                          untracked: 0,
                          total: 0,
                        }
                      }
                      dirtyResolution={detail.pendingHitl.dirtyResolution}
                      hitlRequestId={detail.pendingHitl.hitlRequestId}
                      labels={{
                        title: t("dirtyTitle"),
                        summary: t("dirtySummary", {
                          staged: dirtySummary?.staged ?? 0,
                          unstaged: dirtySummary?.unstaged ?? 0,
                          untracked: dirtySummary?.untracked ?? 0,
                        }),
                        viewDiff: t("dirtyViewDiff"),
                        commit: t("dirtyCommit"),
                        discard: t("dirtyDiscard"),
                        discardConfirm: t("dirtyDiscardConfirm"),
                        proceed: t("dirtyProceed"),
                        recordedBadge: t("dirtyProceedBadge"),
                        error: t("dirtyError"),
                      }}
                      runId={detail.runId}
                    />
                  ) : null}
                  {hasReviewGate && gateDiffReview ? (
                    <ReviewWorkspace
                      decision={
                        <RunHitlResponse
                          restoreFocusAfterResponse
                          additionalNote={detail.pendingHitl.additionalNote}
                          answerAttribution={
                            detail.pendingHitl.answerAttribution
                          }
                          answerState={detail.pendingHitl.answerState}
                          availableOptions={detail.pendingHitl.availableOptions}
                          budgetProgress={detail.pendingHitl.budgetProgress}
                          canAct={canAct}
                          canReadRepoFiles={canReadRepoFiles}
                          canRetryDelivery={detail.pendingHitl.canRetryDelivery}
                          lookupLabels={structuredAsks.get(detail.pendingHitl.hitlRequestId)?.lookupLabels}
                          displayedAskResponse={
                            structuredAsks.get(detail.pendingHitl.hitlRequestId)?.displayedAskResponse ?? detail.pendingHitl.displayedAskResponse
                          }
                          claimStage={detail.pendingHitl.claimStage}
                          criticality={detail.pendingHitl.criticality}
                          currentUserId={user.id}
                          hitlRequestId={detail.pendingHitl.hitlRequestId}
                          kind={detail.pendingHitl.kind}
                          nodeInterrupt={detail.pendingHitl.nodeInterrupt}
                          options={detail.pendingHitl.options}
                          pendingPlanDecisionIds={pendingPlanDecisionIds}
                          prompt={detail.pendingHitl.prompt}
                          reviewCounts={reviewGateCounts}
                          runId={detail.runId}
                          declarationFingerprint={structuredAsks.get(detail.pendingHitl.hitlRequestId)?.declarationFingerprint}
                          schema={structuredAsks.get(detail.pendingHitl.hitlRequestId)?.schema ?? detail.pendingHitl.schema}
                          storedResponse={detail.pendingHitl.storedResponse}
                        />
                      }
                      diffLabels={
                        flowGraphData?.diffLabels ?? workbenchDiffLabels
                      }
                      labels={{
                        title: t("reviewWorkspaceTitle"),
                        source: t("reviewWorkspaceSource"),
                        decision: t("reviewWorkspaceDecision"),
                      }}
                      review={gateDiffReview}
                      runId={detail.runId}
                    />
                  ) : (
                    <RunHitlResponse
                      restoreFocusAfterResponse
                      additionalNote={detail.pendingHitl.additionalNote}
                      answerAttribution={detail.pendingHitl.answerAttribution}
                      answerState={detail.pendingHitl.answerState}
                      availableOptions={detail.pendingHitl.availableOptions}
                      budgetProgress={detail.pendingHitl.budgetProgress}
                      canAct={canAct}
                      canReadRepoFiles={canReadRepoFiles}
                      canRetryDelivery={detail.pendingHitl.canRetryDelivery}
                          lookupLabels={structuredAsks.get(detail.pendingHitl.hitlRequestId)?.lookupLabels}
                      displayedAskResponse={
                        structuredAsks.get(detail.pendingHitl.hitlRequestId)?.displayedAskResponse ?? detail.pendingHitl.displayedAskResponse
                      }
                      claimStage={detail.pendingHitl.claimStage}
                      criticality={detail.pendingHitl.criticality}
                      currentUserId={user.id}
                      hitlRequestId={detail.pendingHitl.hitlRequestId}
                      kind={detail.pendingHitl.kind}
                      nodeInterrupt={detail.pendingHitl.nodeInterrupt}
                      options={detail.pendingHitl.options}
                      pendingPlanDecisionIds={pendingPlanDecisionIds}
                      prompt={detail.pendingHitl.prompt}
                      reviewCounts={reviewGateCounts}
                      runId={detail.runId}
                      declarationFingerprint={structuredAsks.get(detail.pendingHitl.hitlRequestId)?.declarationFingerprint}
                      schema={structuredAsks.get(detail.pendingHitl.hitlRequestId)?.schema ?? detail.pendingHitl.schema}
                      storedResponse={detail.pendingHitl.storedResponse}
                    />
                  )}
                  {canClaim ? (
                    <div className="mt-4 border-t border-dashed border-amber-line pt-4">
                      <RunTakeoverActions
                        branch={detail.branch}
                        canAct={canAct}
                        displayWorktreePath={displayWorktreePath}
                        isOwner={false}
                        mode="claimable"
                        runId={detail.runId}
                        worktreePath={detail.worktreePath}
                      />
                    </div>
                  ) : null}
                </section>
              );
            })()
          ) : nextPending ? (
            <section
              aria-labelledby="next-pending-title"
              className="rounded-[14px] border border-amber-line bg-[color-mix(in_oklab,var(--amber-soft)_25%,var(--paper))] p-5"
              data-testid="next-pending-task"
            >
              <p className="font-mono text-[12px] text-mute">
                {t("noPending")}
              </p>
              <h2
                className="mt-2 text-[14px] font-semibold text-ink"
                id="next-pending-title"
              >
                {t("nextPending.title")}
              </h2>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
                <span className="min-w-0 text-[13.5px] text-ink-2">
                  {nextPending.taskRef ? (
                    <span className="font-mono text-[12px] font-semibold text-ink">
                      {nextPending.taskRef} ·{" "}
                    </span>
                  ) : null}
                  {nextPending.title}
                </span>
                <span className="font-mono text-[11px] text-mute">
                  {t("nextPending.requests", {
                    count: nextPending.requestCount,
                  })}
                </span>
                <Link
                  className={buttonRecipe({ variant: "primary", size: "sm" })}
                  data-testid="next-pending-link"
                  href={nextPending.href}
                >
                  {t("nextPending.go")}
                  <ArrowRightIcon aria-hidden="true" className="h-3.5 w-3.5" />
                </Link>
              </div>
            </section>
          ) : (
            <p className="rounded-[14px] border border-dashed border-line p-6 text-center font-mono text-[12px] text-mute">
              {t("noPending")}
            </p>
          )}

          {secondaryPendingHitls.map((pendingHitl) => (
            <section
              key={pendingHitl.hitlRequestId}
              className="mt-4 rounded-[14px] border border-amber-line bg-[color-mix(in_oklab,var(--amber-soft)_25%,var(--paper))] p-5"
              data-pending-hitl-card="true"
              data-plan-decision={
                isPlanDecisionCard(pendingHitl) ? "true" : undefined
              }
              data-testid="pending-input-card"
              tabIndex={-1}
            >
              {isPlanDecisionCard(pendingHitl) ? null : (
                <p className="mb-3 text-[14px] leading-[1.4] text-ink">
                  {pendingHitl.prompt}
                </p>
              )}
              {requestCheck(pendingHitl.verificationGateRowId)}
              <div className="mb-4 flex flex-wrap gap-2 font-mono text-[10.5px] tracking-[0.02em] text-mute">
                {pendingHitl.assignmentActionKind ? (
                  <span className="rounded-md border border-amber-line bg-paper px-2 py-1 font-semibold text-ink-2">
                    {t("assignmentAction", {
                      action: pendingHitl.assignmentActionKind,
                    })}
                  </span>
                ) : null}
                <span className="rounded-md border border-amber-line bg-paper px-2 py-1 font-semibold text-ink-2">
                  {pendingHitl.assigneeLabel
                    ? t("assignmentClaimedBy", {
                        actor: pendingHitl.assigneeLabel,
                      })
                    : t("assignmentUnclaimed")}
                </span>
              </div>
              <RunHitlResponse
                restoreFocusAfterResponse
                additionalNote={pendingHitl.additionalNote}
                answerAttribution={pendingHitl.answerAttribution}
                answerState={pendingHitl.answerState}
                availableOptions={pendingHitl.availableOptions}
                budgetProgress={pendingHitl.budgetProgress}
                canAct={canAct}
                canReadRepoFiles={canReadRepoFiles}
                canRetryDelivery={pendingHitl.canRetryDelivery}
                displayedAskResponse={structuredAsks.get(pendingHitl.hitlRequestId)?.displayedAskResponse ?? pendingHitl.displayedAskResponse}
                lookupLabels={structuredAsks.get(pendingHitl.hitlRequestId)?.lookupLabels}
                claimStage={pendingHitl.claimStage}
                criticality={pendingHitl.criticality}
                currentUserId={user.id}
                hitlRequestId={pendingHitl.hitlRequestId}
                kind={pendingHitl.kind}
                nodeInterrupt={pendingHitl.nodeInterrupt}
                options={pendingHitl.options}
                planDecisionPosition={planDecisionPositionOf(pendingHitl)}
                prompt={pendingHitl.prompt}
                reviewCounts={
                  pendingHitl.kind === "human" ? reviewGateCounts : null
                }
                runId={detail.runId}
                declarationFingerprint={structuredAsks.get(pendingHitl.hitlRequestId)?.declarationFingerprint}
                schema={structuredAsks.get(pendingHitl.hitlRequestId)?.schema ?? pendingHitl.schema}
                storedResponse={pendingHitl.storedResponse}
              />
            </section>
          ))}

          {detail.pendingHitl && !isCutoverHistory ? primaryResult : null}

          {personalReview?.deliveredAt ? (
            <details className="mt-4 rounded-lg border border-line bg-paper p-3" data-testid="personal-review-answer">
              <summary className="cursor-pointer text-sm font-semibold text-ink">
                {tAsk("answered")} · {personalReview.decision}
                <span className="ml-2 rounded border border-line px-2" title={personalReview.attribution.tokenLabel}>
                  {tAsk("viaToken")}
                </span>
              </summary>
              <p className="mt-2 text-sm text-mute">
                {tAsk("responder", { name: personalReview.attribution.ownerUserId })}
              </p>
              {personalReview.note ? <p className="mt-2 whitespace-pre-wrap text-sm text-ink-2">{personalReview.note}</p> : null}
            </details>
          ) : null}

          {!hasReviewGate && !isOperational ? (
            <ReviewWorkspaceUnavailable
              message={t("reviewWorkspaceUnavailable")}
            />
          ) : null}

          {/* ADR-160: a rework claim renders its OWN handoff panel (FF ingest,
              release-to-Review, non-fast-forward remediation). The M11b panel
              stays for a takeover claim — they are told apart by
              `continuation.claim`, which is non-null only for the ADR-160
              provenance. */}
          {isHumanWorking && detail.continuation.claim === null ? (
            <section
              className="mt-6 rounded-[14px] border border-[color-mix(in_oklab,var(--accent-4)_30%,var(--line))] bg-accent-4-soft/30 p-5"
              id="run-handoff"
              tabIndex={-1}
            >
              <h2 className="mb-3 inline-flex items-center gap-2 font-sans text-[14px] font-bold tracking-[-0.01em] text-ink before:h-[7px] before:w-[7px] before:rounded-full before:bg-accent-4 before:content-['']">
                {t("handoff")}
              </h2>
              <RunTakeoverActions
                addressedCheckout={detail.addressedCheckout}
                branch={detail.branch}
                canAct={
                  canAct && (!detail.addressedCheckout || canReadRepoFiles)
                }
                displayWorktreePath={displayWorktreePath}
                isOwner={detail.takeoverOwnerUserId === user.id}
                mode="working"
                runId={detail.runId}
                worktreePath={detail.worktreePath}
              />
            </section>
          ) : null}

          {detail.continuation.claim !== null ||
          detail.continuation.reworkClaimAvailable ||
          ((detail.status === "Review" ||
            detail.status === "Failed" ||
            detail.status === "Crashed") &&
            detail.continuation.disabledReason !== null) ? (
            <section
              className="mt-6 rounded-[14px] border border-[color-mix(in_oklab,var(--accent-4)_30%,var(--line))] bg-accent-4-soft/30 p-5"
              id="run-handoff"
              tabIndex={-1}
            >
              <h2 className="mb-3 inline-flex items-center gap-2 font-sans text-[14px] font-bold tracking-[-0.01em] text-ink before:h-[7px] before:w-[7px] before:rounded-full before:bg-accent-4 before:content-['']">
                {t("handoff")}
              </h2>
              <RunContinuationActions
                allowedReturnModes={detail.continuation.allowedReturnModes}
                anchorNodeId={detail.continuation.anchorNodeId}
                anchorNodeType={detail.continuation.anchorNodeType}
                branch={detail.branch}
                canAct={canAct}
                claimOwnerUserId={
                  detail.continuation.claim?.ownerUserId ?? null
                }
                completeNodeDisabledReason={
                  detail.continuation.completeNodeDisabledReason
                }
                defaultReturnMode={detail.continuation.defaultReturnMode}
                disabledReason={detail.continuation.disabledReason}
                disabledReasonCode={detail.continuation.disabledReasonCode}
                displayWorktreePath={
                  canAct &&
                  canReadRepoFiles &&
                  detail.continuation.claim?.ownerUserId === user.id
                    ? displayWorktreePath
                    : undefined
                }
                gitPanelPublishHref={gitPanelHref({
                  runId: detail.runId,
                  runKind: detail.runKind,
                  actionId: "exportBranch",
                })}
                gitPanelTreeHref={gitPanelHref({
                  runId: detail.runId,
                  runKind: detail.runKind,
                  actionId: "snapshotCommit",
                })}
                handoffSource={detail.continuation.handoffSource}
                originStatus={detail.continuation.originStatus}
                publishedSource={detail.continuation.publishedSource}
                reentryNodeId={detail.continuation.reentryNodeId}
                reworkClaimAvailable={detail.continuation.reworkClaimAvailable}
                runId={detail.runId}
                viewerUserId={user.id}
                worktreePath={
                  canAct &&
                  canReadRepoFiles &&
                  detail.continuation.claim?.ownerUserId === user.id && detail.worktreePath !== null
                    ? detail.worktreePath
                    : ""
                }
              />
            </section>
          ) : null}

          {hasWorkbench ? (
            <section className="min-w-0 max-w-full" data-testid="run-workbench">
              <WorkbenchPanel
                diff={deliveryPanel ?? runDiff}
                reviewLabel={deliveryPanel ? t("flowCenterReviewChanges") : undefined}
                evidence={
                  <>
                    {checksSummary}
                    {evidence ? (
                      <RunResultsAndChecksView
                        canReviewMedia={canAct && canReadRepoFiles && hasReviewGate && PENDING_HITL_RUN_STATUS.has(detail.status)}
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
                      labels={flowGraphData?.filesLabels ?? workbenchFilesLabels}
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
                runId={detail.runId}
                tabLabels={flowGraphData?.tabLabels ?? workbenchTabLabels}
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

          {/* ADR-126: auto-promotion verdict + Hold/Release (Review flow runs) or
              the "promoted automatically via lane X" note (Done runs). Self-hides
              when neither applies. */}
          <AutoPromotionPanel
            canHold={canAct}
            panel={detail.autoPromotion}
            runId={detail.runId}
          />
        </div>
      </RunShell>
    </RunPeekController>
  );
}
