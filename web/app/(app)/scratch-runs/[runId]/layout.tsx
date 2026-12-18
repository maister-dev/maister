import type { Db } from "@/lib/execution-host/db";
import type { ReactElement, ReactNode } from "react";

import { eq } from "drizzle-orm";
import { LinkIcon } from "@heroicons/react/24/outline";
import { getLocale, getTranslations } from "next-intl/server";
import { notFound, redirect } from "next/navigation";

import { readServerClockMs } from "@/lib/server-clock";
import { getDb } from "@/lib/db/client";
import { scratchRuns } from "@/lib/db/schema";
import {
  listProductArtifactLinks,
  readPinnedProductArtifact,
  type ProductArtifactLink,
} from "@/lib/product-workspace/artifact-read";
import { RunKnowledgeNavigation } from "@/components/brain/run-knowledge-navigation";
import { LessonExtraction } from "@/components/brain/lesson-extraction";
import { isSettledRunStatus } from "@/lib/runs/run-status-sets";
import { loadRunPublicResult } from "@/lib/runs/run-result-dto";
import { ScratchResultWorkspace } from "@/components/product-workspace/scratch-result-workspace";
import { loadProductTaskHandoff } from "@/lib/product-workspace/task-material";
import { getWorkspaceMode } from "@/lib/product-workspace/preferences";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { LiveRunInspector } from "@/components/runs/live-run-inspector";
import {
  type RunInspectorAction,
  type RunInspectorChangeSummary,
  type RunInspectorLabels,
} from "@/components/runs/run-inspector";
import { RunOutcome } from "@/components/runs/run-outcome";
import { RunShell, type RunShellLabels } from "@/components/runs/run-shell";
import { RunStreamProvider } from "@/components/runs/run-stream-provider";
import { ScratchInspectorActions } from "@/components/scratch/scratch-inspector-actions";
import { ScratchLinkTaskDialog } from "@/components/scratch/scratch-link-task-dialog";
import { ScratchVisibilityControl } from "@/components/scratch/scratch-visibility-control";
import { StatusChip } from "@/components/ui/status-chip";
import FileTree, {
  type FileTreeLabels,
} from "@/components/workbench/file-tree";
import RunDiff, { type RunDiffLabels } from "@/components/workbench/run-diff";
import { WorkbenchPanel } from "@/components/workbench/workbench-panel";
import { type WorkbenchTabsLabels } from "@/components/workbench/workbench-tabs";
import { getSessionUser } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import { worktreesRoot } from "@/lib/instance-config";
import { formatRunWorktreePath } from "@/lib/project-path-display";
import { getRunCostSummary, getRunDetail } from "@/lib/queries/run";
import {
  assertRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { getRunChangeSummary } from "@/lib/runs/change-summary";
import { buildCostSummaryFacts } from "@/lib/runs/cost-summary-facts";
import { formatRunDuration } from "@/lib/runs/live-inspector";
import {
  buildScratchSessionFlowSummary,
  getScratchSessionSummary,
} from "@/lib/scratch-runs/session-summary";
import {
  authorizeProjectScratchRun,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";

type LayoutProps = {
  children: ReactNode;
  params: Promise<{ runId: string }>;
};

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

// The persistent scratch-run detail boundary (M35 T3.1) — mirrors the
// /runs/[runId] shape: the conversation is the primary center, the shared run
// inspector + Files/Diff workbench are secondary, and the `?file=` server pane
// is `children`. The runId-scoped change-summary read lives here so a `?file=`
// / `?wb=` soft-nav re-renders only the child pane. The live conversation,
// permission HITL, and lifecycle/promote actions are client subtrees.
export default async function ScratchRunDetailLayout({
  children,
  params,
}: LayoutProps): Promise<ReactElement> {
  const { runId } = await params;

  const user = await getSessionUser();

  if (!user) redirect("/login");

  const authorizeRead = async () => {
    try {
      return await authorizeProjectScratchRun(
        getDb() as unknown as Db,
        runId,
        user.id,
        "readScratchRun",
      );
    } catch (err) {
      if (
        isRunUnavailableError(err) ||
        (isMaisterError(err) && err.code === "UNAUTHORIZED")
      ) {
        notFound();
      }
      throw err;
    }
  };
  const auth = await authorizeRead();

  const { visibility, linkedTaskId, isOwn } = auth;
  const role = auth.access?.role;

  if (!role || visibility === null) notFound();
  const canAct = role === "owner" || role === "admin" || role === "member";

  const detail = await getRunDetail(runId);

  if (!detail || detail.runKind !== "scratch") notFound();

  const [t, tWorkbench, tScratch, locale] = await Promise.all([
    getTranslations("run"),
    getTranslations("workbench"),
    getTranslations("scratch"),
    getLocale(),
  ]);
  const costSummary = await getRunCostSummary(detail.runId);

  let changeSummary: RunInspectorChangeSummary | null = null;

  try {
    changeSummary = await getRunChangeSummary({
      runId: detail.runId,
      scope: "run",
    });
  } catch (err) {
    if (!isMaisterError(err)) throw err;

    changeSummary = unavailableChangeSummary(t("inspectorUnavailable"));
  }

  const [session, mode] = await Promise.all([
    getScratchSessionSummary(detail.runId),
    getWorkspaceMode(user.id),
  ]);
  const lessonAudience =
    canAct && visibility === "project"
      ? "project"
      : canAct && visibility === "private" && isOwn
        ? "personal"
        : undefined;
  const lessonResult = lessonAudience
    ? await loadRunPublicResult(getDb(), runId, {
        kind: "user",
        userId: user.id,
      })
    : null;
  const productPresentation = mode === "product" && role !== "viewer";
  const productText = productPresentation
    ? await getTranslations("productWorkspace")
    : null;
  const productRunner = productPresentation
    ? (await loadActiveRunSession(getDb(), detail.runId))?.runnerSnapshot
    : null;
  const artifactLinks = productPresentation
    ? await listProductArtifactLinks(detail.runId)
    : [];
  const handoff =
    productPresentation && detail.projectId
      ? await loadProductTaskHandoff(detail.projectSlug, detail.runId)
      : undefined;
  const [followup] = await getDb()
    .select({ source: scratchRuns.productSource })
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, detail.runId));
  let basedOn: ProductArtifactLink | null = null;

  if (productPresentation && followup?.source) {
    try {
      basedOn = await readPinnedProductArtifact(
        followup.source.runId,
        followup.source.revisionId,
      );
    } catch (err) {
      if (
        !isRunUnavailableError(err) &&
        (!isMaisterError(err) || err.code !== "UNAUTHORIZED")
      ) {
        throw err;
      }
    }
  }
  const runnerLabel =
    productPresentation && productRunner
      ? [productRunner.id, productRunner.model, session?.reasoningEffort]
          .filter(Boolean)
          .join(" · ")
      : undefined;
  const sessionSummary = session
    ? buildScratchSessionFlowSummary(session, {
        title: t("inspectorSessionTitle"),
        dialog: t("inspectorSessionDialog"),
        capabilities: t("capabilityTitle"),
      })
    : null;

  const shellLabels: RunShellLabels = {
    runStatus: t("headerRunStatus"),
    branch: t("headerBranch"),
    changes: t("headerChanges"),
    changesUnavailable: t("headerChangesUnavailable"),
    changedFiles: t("headerChangedFilesUnit"),
    task: t("headerTask"),
    openInspector: t("headerOpenInspector"),
    closeInspector: t("headerCloseInspector"),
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
  const workbenchTabLabels: WorkbenchTabsLabels = {
    files: tWorkbench("tab.files"),
    diff: tWorkbench("tab.diff"),
    evidence: tWorkbench("tab.evidence"),
    timeline: tWorkbench("tab.timeline"),
  };
  const tCommon = await getTranslations("common");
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
  const displayWorktreePath = formatRunWorktreePath(
    detail.worktreePath,
    worktreesRoot(),
  );
  const wallDurationMs = detail.endedAt
    ? Math.max(0, detail.endedAt.getTime() - detail.startedAt.getTime())
    : Math.max(0, readServerClockMs() - detail.startedAt.getTime());
  const costLabels = {
    tokenTotal: t("tokenTotal"),
    inputTokens: t("inputTokens"),
    outputTokens: t("outputTokens"),
    cacheReadTokens: t("cacheReadTokens"),
    cacheCreationTokens: t("cacheCreationTokens"),
    resumeTax: t("resumeTax"),
  };
  const costFacts = buildCostSummaryFacts(costSummary, costLabels, locale);
  const wallClockLabel = t("wallClock");

  // Scratch base/target are authoritative on scratch_runs; the workspace row's
  // columns are null on legacy rows, so fall back to the session summary then
  // the project main branch (which is what promote merges into).
  const baseBranch =
    detail.baseBranch ?? session?.baseBranch ?? detail.projectMainBranch;
  const targetBranch =
    detail.targetBranch ?? session?.targetBranch ?? baseBranch;

  const inspectorFacts = [
    { label: t("flowCenterStatus"), value: detail.status },
    { label: t("agentCenterRunner"), value: detail.agent ?? "-" },
    { label: t("headerBranch"), value: detail.branch },
    { label: t("baseBranch"), value: baseBranch },
    { label: t("targetBranch"), value: targetBranch },
    ...costFacts,
    { label: wallClockLabel, value: formatRunDuration(wallDurationMs) },
    {
      label: t("inspectorWorktree"),
      value: detail.pruned
        ? `${displayWorktreePath} (${t("inspectorWorktreeRemoved")})`
        : detail.archived
          ? `${displayWorktreePath} (${t("inspectorWorktreeArchived")})`
          : displayWorktreePath,
    },
  ];
  const inspectorActions: RunInspectorAction[] = [
    {
      id: "reviewChanges",
      label: t("flowCenterReviewChanges"),
      href: `/scratch-runs/${detail.runId}?wb=diff`,
    },
  ];
  const promoteTargetBranch =
    detail.worktreePath && !detail.addressedCheckout ? targetBranch : null;
  const shellSubtitle = `${t("eyebrow")} / ${detail.projectSlug}`;

  if (followup?.source) {
    try {
      await assertRunKnowledgeDisclosure(
        getDb(),
        { kind: "user", userId: user.id },
        runId,
      );
    } catch (error) {
      if (isRunKnowledgeUnavailable(error)) notFound();
      throw error;
    }
  }
  await authorizeRead();

  return (
    <RunStreamProvider runId={detail.runId} runStatus={detail.status}>
      <RunShell
        branch={detail.branch}
        changeScope="run"
        changeSummary={changeSummary}
        inspector={
          <div className="flex flex-col gap-3">
            {lessonAudience === "personal" &&
              isSettledRunStatus(detail.status) && (
                <LessonExtraction
                  runId={runId}
                  scratch={{
                    audience: "personal",
                    selection: { selection: "completed_run" },
                  }}
                />
              )}
            {lessonAudience &&
              lessonResult?.resultStatus === "valid" &&
              lessonResult.revision && (
                <LessonExtraction
                  runId={runId}
                  scratch={{
                    audience: lessonAudience,
                    selection: { resultRevision: lessonResult.revision },
                  }}
                />
              )}
            {detail.projectId && canAct && (
              <RunKnowledgeNavigation
                projectId={detail.projectId}
                runId={runId}
                userId={user.id}
              />
            )}
            <LiveRunInspector
              actions={inspectorActions}
              changeScope="run"
              changeSummary={changeSummary}
              facts={inspectorFacts}
              flowSummary={sessionSummary}
              labels={inspectorLabels}
              liveCost={{ initial: costSummary, labels: costLabels, locale }}
              liveWallClock={{
                startedAtMs: detail.startedAt.getTime(),
                endedAtMs: detail.endedAt ? detail.endedAt.getTime() : null,
                label: wallClockLabel,
              }}
              pathname={`/scratch-runs/${detail.runId}`}
              runId={detail.runId}
              runStatus={detail.status}
            />
            {canAct ? (
              <ScratchInspectorActions
                lifecycleActions={detail.lifecycleActions}
                promoteTargetBranch={promoteTargetBranch}
                runId={detail.runId}
                stopLabel={tScratch("stopRun")}
              />
            ) : null}
          </div>
        }
        labels={shellLabels}
        outcome={
          <RunOutcome
            heading={t("outcomeHeading")}
            next={{
              label: t("scratchOpenConversation"),
              href: "#scratch-conversation",
            }}
            noAction={t("outcomeNoAction")}
            summary={t("scratchOutcome")}
          />
        }
        policyBadge={
          <div className="flex flex-wrap items-center gap-2">
            <ScratchVisibilityControl
              canChange={isOwn && canAct}
              cleanLaunch={
                isOwn && canAct
                  ? {
                      projectId: detail.projectId,
                      baseBranch: detail.projectMainBranch,
                    }
                  : undefined
              }
              linkedTaskId={linkedTaskId}
              protectedHistory={auth.personalMemoryProtectedAt !== null}
              runId={detail.runId}
              visibility={visibility}
            />
            {linkedTaskId ? (
              <StatusChip casing="normal" size="md" tone="muted">
                <LinkIcon aria-hidden="true" className="size-4" />
                {tScratch("linkTask.linkedBadge")}
              </StatusChip>
            ) : canAct ? (
              <ScratchLinkTaskDialog
                projectSlug={detail.projectSlug}
                runId={detail.runId}
                visibility={visibility}
              />
            ) : null}
          </div>
        }
        projectHref={`${productPresentation ? "/product" : ""}/projects/${detail.projectSlug}`}
        projectLabel={
          productText ? productText("projectWork") : t("backToBoard")
        }
        status={detail.status}
        subtitle={shellSubtitle}
        targetBranch={targetBranch}
        title={session?.name ?? detail.branch}
      >
        <div className="grid min-w-0 max-w-full gap-5">
          <ScratchResultWorkspace
            canAct={canAct}
            handoff={
              handoff
                ? { ...handoff, scratchVisibility: visibility }
                : undefined
            }
            isOwn={isOwn}
            lessonAudience={lessonAudience}
            links={artifactLinks}
            linkedMediaRunId={followup?.source?.runId}
            productPresentation={productPresentation}
            runId={detail.runId}
            runnerLabel={runnerLabel}
          >
            {productText && basedOn && followup?.source ? (
              <a
                className="mb-2 inline-block text-xs underline"
                href={`/product/shared/${followup.source.runId}?artifact=${basedOn.revisionId}`}
              >
                {productText("basedOn", {
                  name: basedOn.title,
                  version: basedOn.number,
                })}
              </a>
            ) : null}
          </ScratchResultWorkspace>

          {productPresentation ? null : (
            <section className="min-w-0 max-w-full" data-testid="run-workbench">
              <WorkbenchPanel
                diff={
                  <RunDiff labels={workbenchDiffLabels} runId={detail.runId} />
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
                runId={detail.runId}
                tabLabels={workbenchTabLabels}
                tabs={["files", "diff"]}
              />
            </section>
          )}
        </div>
      </RunShell>
    </RunStreamProvider>
  );
}
