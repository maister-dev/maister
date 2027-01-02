import "server-only";

import type { WorkspaceStatus } from "../../../runtime/workspace-prepare";

import { eq } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  readAddressedWorkspacePublicationTarget,
  readAddressedWorkspaceStatus,
} from "@/lib/execution-host/workspace-preparation";
import { workbenchClaimHoldsTree } from "@/lib/runs/lifecycle-claim";
import { loadWorkbenchGitFacts } from "@/lib/workbench-git/facts";
import {
  deriveWorkbenchGitActions,
  type WorkbenchGitAction,
} from "@/lib/workbench-git/policy";
import { correctionPublicationReview, resolveWorkspacePublishName } from "@/lib/workbench-git/publication";
import { pullRequestDefaults } from "@/lib/workbench-git/pull-request";
import { isTaskResolutionFrozen } from "@/lib/runs/promote/workspace-lock";
import { snapshotResolvesTask } from "@/lib/runs/delivery-policy";
import { readAddressedReviewSource } from "@/lib/runs/review-source";
import { localContinuationReviewSource } from "@/lib/workbench-git/branch-continuation";
import { closingReferenceForRun } from "@/lib/tasks/external-source/service";
import { isPrimaryExecutionRun } from "@/lib/tasks/primary-execution";
import { unavailableScratchRun } from "@/lib/scratch-runs/visibility";
import { resolveSyncRef, type SyncOnto } from "@/lib/runs/sync-ref";
import {
  aheadBehindCounts,
  branchUpstream,
  headCommit,
  listRescueRefs,
  localBranchHead,
  remoteBranchHead,
  remoteTrackingBranchHead,
  rescueRestoreCommand,
  statusPorcelain,
  type BranchUpstream,
  type RescueRef,
} from "@/lib/worktree";

// ADR-181 D3 — the LAZY git read model of one run worktree: ~10 local git reads
// plus ONE best-effort network read. Served only by `GET /git-state` (a grep
// control pins that no page loader imports it). Every sub-read degrades to null
// and is named in `warnings` — a git hiccup is never a route error.

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const { projects, runs, scratchRuns, tasks, workspaces } =
  schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "workbench-git-read-model",
  level: process.env.LOG_LEVEL ?? "info",
});

export type GitAheadBehind = { ahead: number; behind: number } | null;

export type GitStateWarning =
  | "head"
  | "workspaceStatus"
  | "targetHead"
  | "dirty"
  | "upstream"
  | "remotes"
  | "aheadBehind.base"
  | "aheadBehind.target"
  | "aheadBehind.published"
  | "unpushedCommits"
  | "publishedRemoteHead"
  | "reattachSources"
  | "rescueRefs";

export type GitStateResponse = {
  runId: string;
  runKind: "flow" | "scratch" | "agent";
  runStatus: string;
  internalBranch: string | null;
  publicBranch: string | null;
  publishedRemote: string | null;
  publishedAt: string | null;
  handoffBranch?: string | null;
  handoffRemote?: string | null;
  handoffAt?: string | null;
  suggestedPublicBranch: string | null;
  publicationReviews?: { remote: string; token: string }[];
  pendingCreation?: { attemptId: string; remote: string; branch: string; head: string };
  upstream: BranchUpstream | null;
  remotes: string[];
  worktreePresent: boolean;
  workspaceRemoved: boolean;
  head: string | null;
  targetHead: string | null;
  dirty: { tracked: number; untracked: number } | null;
  workspaceStatus?: Pick<WorkspaceStatus, "workingTree" | "headState"> | null;
  unpushedCommits: number | null;
  aheadBehind: {
    base: GitAheadBehind;
    target: GitAheadBehind;
    published: GitAheadBehind;
  };

  publishedRemoteHead: string | null;
  // The local tracking ref of the publication; differing from
  // `publishedRemoteHead` means the remote moved since the last fetch.
  publishedTrackingHead: string | null;
  remoteReachable: boolean;
  pr: {
    url: string;
    number: number | null;
    state: "open" | "merged" | "closed" | null;
    hasConflicts: boolean | null;
  } | null;
  busy: { name: string; claimedAt: string | null } | null;
  hasActiveAssignment: boolean;
  hasLiveSharedSibling: boolean;
  reattachSources: {
    local: string | null;
    published: string | null;
    archive: string | null;
  };
  rescueRefs: RescueRef[];
  actions: WorkbenchGitAction[];
  prDefaults: {
    title: string;
    body: string;
    closingReference?: string | null;
    targetBranch: string;
  } | null;
  // ADR-207: null for a task-less Run; frozen once delivery started.
  taskResolution: { resolvesTask: boolean; frozen: boolean } | null;
  commands: { checkout: string[]; restoreRescue: string | null };
  branchContinuation?: {
    predecessorRunId: string;
    preparationRef: string;
    preparationCommitSha: string;
    remote: string;
    remoteBranch: string;
    expectedPriorHead: string;
    targetBranch: string;
    expectedTargetCommit: string | null;
    originalPr: {
      url: string;
      number: number;
      baseBranch: string;
      headBranch: string;
    } | null;
    receipt: {
      state:
        | "claiming"
        | "pushed_unverified_pr"
        | "verified"
        | "conflict"
        | "indeterminate";
      observedHead: string | null;
      confirmedPrUrl: string | null;
      confirmedPrNumber: number | null;
      error: string | null;
    } | null;
    liveRemoteHead: string | null;
    hasConflict: boolean;
    reviewedSource?: { head: string; fingerprint: string } | null;
  } | null;
  warnings: GitStateWarning[];
};

function prStateOf(value: unknown): "open" | "merged" | "closed" | null {
  return value === "open" || value === "merged" || value === "closed"
    ? value
    : null;
}

// Porcelain v1: `??` is untracked; every other entry is a tracked change.
function dirtyCounts(porcelain: string): {
  tracked: number;
  untracked: number;
} {
  let tracked = 0;
  let untracked = 0;

  for (const line of porcelain.split("\n")) {
    if (line.length === 0) continue;
    if (line.startsWith("??")) untracked += 1;
    else tracked += 1;
  }

  return { tracked, untracked };
}

async function loadRows(db: Db, runId: string) {
  const runRows = await db.select().from(runs).where(eq(runs.id, runId));
  const run = runRows[0];

  if (!run || !run.projectId) {
    throw unavailableScratchRun();
  }

  const [projectRows, workspaceRows, taskRows, scratchRows] = await Promise.all(
    [
      db.select().from(projects).where(eq(projects.id, run.projectId)),
      db.select().from(workspaces).where(eq(workspaces.runId, runId)),
      run.taskId
        ? db
            .select({ number: tasks.number, title: tasks.title })
            .from(tasks)
            .where(eq(tasks.id, run.taskId))
        : Promise.resolve([]),
      run.runKind === "scratch"
        ? db
            .select({
              baseBranch: scratchRuns.baseBranch,
              targetBranch: scratchRuns.targetBranch,
              dialogStatus: scratchRuns.dialogStatus,
            })
            .from(scratchRuns)
            .where(eq(scratchRuns.runId, runId))
        : Promise.resolve([]),
    ],
  );

  return {
    run,
    project: projectRows[0] ?? null,
    workspace: workspaceRows[0] ?? null,
    task: (taskRows[0] ?? null) as { number: number; title: string } | null,
    scratch: (scratchRows[0] ?? null) as {
      baseBranch: string | null;
      targetBranch: string | null;
      dialogStatus: string | null;
    } | null,
  };
}

export async function loadGitState(args: {
  runId: string;
  viewerUserId: string;
  // The request origin — the PR body's run link (no public-URL setting exists).
  origin: string;
  db?: Db;
}): Promise<GitStateResponse> {
  const db = args.db ?? getDb();
  const { run, project, workspace, task, scratch } = await loadRows(
    db,
    args.runId,
  );
  const warnings: GitStateWarning[] = [];
  const read = async <T>(
    field: GitStateWarning,
    fn: () => Promise<T>,
  ): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      log.warn(
        {
          runId: args.runId,
          field,
          err: err instanceof Error ? err.message : String(err),
        },
        "git-state sub-read degraded",
      );
      if (!warnings.includes(field)) warnings.push(field);

      return null;
    }
  };

  const addressed = workspace?.ownershipKind === "host_owned";
  const legacyWorkspace = addressed ? null : workspace;
  const status =
    addressed && workspace.executionWorkspaceId && !workspace.removedAt
      ? await read("workspaceStatus", () =>
          readAddressedWorkspaceStatus(db, workspace),
        )
      : null;
  const facts = await loadWorkbenchGitFacts({
    db,
    run: {
      id: run.id,
      runKind: run.runKind,
      agentKind: run.agentKind,
      status: run.status,
      scratchDialogStatus: scratch?.dialogStatus ?? null,
      workspaceMode: run.workspaceMode,
      agentWorkspace: run.agentWorkspace,
      rootRunId: run.rootRunId,
      parentRunId: run.parentRunId,
    },
    workspace: legacyWorkspace,
  });

  for (const field of facts.degraded) warnings.push(field);

  const actions = deriveWorkbenchGitActions({
    ...facts.policy,
    ...(addressed
      ? {
          addressedWorkspace: true,
          hasWorkspace: true,
          promotionState: workspace.promotionState,
          prUrl: workspace.prNumber === null ? null : workspace.prUrl,
          prState: prStateOf(workspace.prState),
          updateSupported:
            facts.policy.updateSupported &&
            !facts.hasActiveAssignment &&
            status?.workspace.mode === "ownWorktree",
          workspaceRemoved: workspace.removedAt !== null,
          worktreePresent:
            status?.workspace.mode === "ownWorktree" ||
            (workspace.lifecycleOperationName === "archive" &&
              workspace.lifecycleOperationState === "claiming"),
          busy:
            facts.hasActiveAssignment ||
            facts.hasLiveSharedSibling ||
            (workspace.lifecycleOperationName !== "archive" &&
              workbenchClaimHoldsTree(workspace)),
        }
      : {}),
    viewerUserId: args.viewerUserId,
  });
  const mainBranch: string = project?.mainBranch ?? "main";
  // D3: scratch base/target live on `scratch_runs` (the workspace row has none).
  const targetBranch: string =
    run.runKind === "scratch"
      ? (scratch?.targetBranch ?? scratch?.baseBranch ?? mainBranch)
      : (workspace?.targetBranch ?? mainBranch);
  const publicBranch: string | null = workspace?.publishedBranch ?? null;
  const publishedRemote: string | null = workspace?.publishedRemote ?? null;
  // ADR-181 D9: an update's ahead/behind is counted against the very ref that
  // update applies onto (`resolveSyncRef` — null where it would refuse). A
  // scratch run cannot update, so it keeps its `scratch_runs` refs (D3).
  const countRef = (
    onto: SyncOnto,
    scratchRef: string | null,
  ): string | null => {
    if (run.runKind === "scratch" || legacyWorkspace === null)
      return scratchRef;
    try {
      return resolveSyncRef(onto, run.id, legacyWorkspace, project).ref;
    } catch {
      return null;
    }
  };
  const baseRef = countRef("base", scratch?.baseBranch ?? null);
  const targetRef = countRef("target", targetBranch);
  const publishedRef = countRef(
    "published",
    publicBranch && publishedRemote
      ? `refs/remotes/${publishedRemote}/${publicBranch}`
      : null,
  );
  const remotes = facts.remotes ?? [];
  const usable =
    legacyWorkspace !== null &&
    legacyWorkspace.removedAt === null &&
    facts.worktreePresent;
  const taskKey =
    task && project?.taskKey ? `${project.taskKey}-${task.number}` : null;

  const empty = {
    upstream: null as BranchUpstream | null,
    head: null as string | null,
    targetHead: null as string | null,
    dirty: null as { tracked: number; untracked: number } | null,
    base: null as GitAheadBehind,
    target: null as GitAheadBehind,
    published: null as GitAheadBehind,
    trackingHead: null as string | null,
    publishedRemoteHead: null as string | null,
    remoteReachable: true,
    rescueRefs: [] as RescueRef[],
  };
  const git = { ...empty };
  if (
    addressed &&
    project &&
    run.runKind !== "scratch" &&
    status?.workspace.mode === "ownWorktree"
  ) {
    const observe = (
      branch: string,
      field: "targetHead" | "publishedRemoteHead",
    ) =>
      read(field, async () => {
        const target = await readAddressedWorkspacePublicationTarget(
          db,
          workspace,
          {
            remoteId: project.id,
            targetRef: "refs/heads/" + branch,
          },
        );
        if (target.workspaceHead !== status.workspace.observedCommit)
          throw new MaisterError(
            "CONFLICT",
            "The workspace changed during publication preview",
            {
              details: { reason: "review_source_changed" },
            },
          );
        return target;
      });
    const target = await observe(targetBranch, "targetHead");
    git.remoteReachable = target !== null;
    git.targetHead = target?.priorTarget ?? null;
    if (publicBranch && publishedRemote === "origin") {
      const published =
        publicBranch === targetBranch
          ? target
          : await observe(publicBranch, "publishedRemoteHead");
      git.remoteReachable &&= published !== null;
      git.publishedRemoteHead = published?.priorTarget ?? null;
    }
  }

  let unpushedCommits: number | null = null;

  if (
    addressed &&
    status?.workspace.mode === "ownWorktree" &&
    git.remoteReachable &&
    status.workspace.observedCommit
  ) {
    const comparedHead =
      publicBranch && publishedRemote === "origin"
        ? git.publishedRemoteHead
        : publicBranch === null
          ? git.targetHead
          : null;
    if (
      comparedHead &&
      comparedHead.toLowerCase() === status.workspace.observedCommit.toLowerCase()
    ) {
      unpushedCommits = 0;
    }
  }

  if (legacyWorkspace) {
    const repo: string = legacyWorkspace.parentRepoPath;
    const wt: string = legacyWorkspace.worktreePath;

    const [upstream, targetHead, rescueRefs, trackingHead] = await Promise.all([
      read("upstream", () => branchUpstream(repo, legacyWorkspace.branch)),
      read("targetHead", () =>
        localBranchHead({ projectRepoPath: repo, branch: targetBranch }),
      ),
      read("rescueRefs", () =>
        listRescueRefs({ projectRepoPath: repo, runId: run.id }),
      ),
      publicBranch && publishedRemote
        ? read("aheadBehind.published", () =>
            remoteTrackingBranchHead({
              projectRepoPath: repo,
              remote: publishedRemote,
              branch: publicBranch,
            }),
          )
        : null,
    ]);

    git.upstream = upstream;
    git.targetHead = targetHead;
    git.rescueRefs = (rescueRefs ?? []).slice().reverse();
    git.trackingHead = trackingHead;

    if (usable) {
      const [head, porcelain, base, target, published] = await Promise.all([
        read("head", () => headCommit({ worktreePath: wt })),
        read("dirty", () => statusPorcelain({ worktreePath: wt })),
        baseRef
          ? read("aheadBehind.base", () =>
              aheadBehindCounts(wt, baseRef, "HEAD"),
            )
          : null,
        targetRef
          ? read("aheadBehind.target", () =>
              aheadBehindCounts(wt, targetRef, "HEAD"),
            )
          : null,
        trackingHead && publishedRef
          ? read("aheadBehind.published", () =>
              aheadBehindCounts(wt, publishedRef, "HEAD"),
            )
          : null,
      ]);

      git.head = head;
      git.dirty = porcelain === null ? null : dirtyCounts(porcelain);
      git.base = base;
      git.target = target;
      git.published = published;
    }

    // Keep the tracking comparison for Sync. Pinned pushes use a temporary
    // remote and may leave that tracking ref absent or stale. Cleanup needs
    // the actual publication, and unknown must stay distinct from zero.
    if (publicBranch && publishedRemote) {
      const source = legacyWorkspace.branchDelivery?.publishedSource;

      try {
        const remoteHead = await remoteBranchHead({
          projectRepoPath: repo,
          remote: publishedRemote,
          branch: publicBranch,
          repositoryDigest: source?.repositoryDigest,
        });

        git.publishedRemoteHead = remoteHead;
        const localHead = git.head;

        if (localHead && remoteHead) {
          unpushedCommits = remoteHead === localHead
            ? 0
            : (await read("unpushedCommits", () => aheadBehindCounts(wt, remoteHead, localHead)))?.ahead ?? null;
        }
      } catch (err) {
        // Legacy publications still expose their local tracking comparison
        // while offline. Consumers must respect remoteReachable as well.
        if (!source) unpushedCommits = git.published?.ahead ?? null;
        git.remoteReachable = false;
        warnings.push("publishedRemoteHead");
        log.warn(
          {
            runId: args.runId,
            remote: publishedRemote,
            err: err instanceof Error ? err.message : String(err),
          },
          "git-state ls-remote failed; degrading",
        );
      }
    }
  }

  let suggestedPublicBranch: string | null = null;
  const pending = legacyWorkspace?.branchDelivery?.pendingCreation;

  if (legacyWorkspace) {
    const remote =
      pending?.remote ??
      publishedRemote ??
      (remotes.includes("origin") ? "origin" : (remotes[0] ?? "origin"));

    try {
      suggestedPublicBranch = resolveWorkspacePublishName({
        executionWitness: run.executionWitness,
        runId: run.id,
        workspace: legacyWorkspace,
        remote,
        requested: null,
        project,
        task,
        upstream: git.upstream,
      }).name;
    } catch (err) {
      log.warn(
        {
          runId: args.runId,
          err: err instanceof Error ? err.message : String(err),
        },
        "git-state: no public name resolves (the publish needs a branchName)",
      );
    }
  }

  const newestRescue = git.rescueRefs[0] ?? null;
  const publicationReviews: { remote: string; token: string }[] = [];

  if (legacyWorkspace && git.head && run.executionWitness?.predecessorHandoff &&
      !legacyWorkspace.branchDelivery?.continuationWitness && !pending) {
    for (const remote of remotes) {
      const token = await read("remotes", () => correctionPublicationReview({
        runId: run.id, remote, workspace: legacyWorkspace, project, task, head: git.head!,
      }));

      if (token) publicationReviews.push({ remote, token });
    }
  }

  const continuationWitness =
    workspace?.branchDelivery?.continuationWitness ?? null;
  const continuationReceipt =
    workspace?.branchDelivery?.continuationReceipt ?? null;
  let branchContinuation: GitStateResponse["branchContinuation"] = null;

  if (continuationWitness) {
    let liveContinuationHead: string | null = null;

    if (legacyWorkspace) {
      const repo = legacyWorkspace.parentRepoPath;
      const [publishedHead, integrationHead] = await Promise.all([
        read("publishedRemoteHead", () => remoteBranchHead({
          projectRepoPath: repo,
          remote: continuationWitness.published.remote,
          branch: continuationWitness.published.branch,
        })),
        read("targetHead", () => remoteBranchHead({
          projectRepoPath: repo,
          remote: continuationWitness.target.remote,
          branch: continuationWitness.target.branch,
        })),
      ]);

      liveContinuationHead = publishedHead;
      git.targetHead = integrationHead;
    } else if (addressed && workspace) {
      const obs = await readAddressedWorkspacePublicationTarget(db, workspace, {
        remoteId: run.projectId,
        targetRef: continuationWitness.published.ref,
      }).catch((err: unknown) => {
        log.warn(
          {
            runId: args.runId,
            workspaceId: workspace.id,
            targetRef: continuationWitness.published.ref,
            err: err instanceof Error ? err.message : String(err),
          },
          "git-state addressed continuation target probe failed; degrading",
        );

        return null;
      });

      liveContinuationHead = obs?.priorTarget ?? null;
    }

    const headDrifted =
      (continuationReceipt?.state !== "verified" || run.status === "Review") &&
      liveContinuationHead !== null &&
      liveContinuationHead.toLowerCase() !==
        continuationWitness.published.expectedPriorHead.toLowerCase();
    // A confirmed push with an outstanding PR read can be retried safely only
    // while the exact checkout and remote are still at this attempt's SHA.
    const observedCheckoutHead = addressed
      ? (status?.workspace.observedCommit ?? null)
      : git.head;
    const matchingLocalAttempt =
      !!legacyWorkspace &&
      continuationReceipt?.commandId === null &&
      continuationReceipt.promotionAttemptId === workspace.promotionAttemptId &&
      (continuationReceipt.state === "claiming" ||
        continuationReceipt.state === "verified" ||
        continuationReceipt.state === "pushed_unverified_pr" ||
        continuationReceipt.state === "indeterminate") &&
      observedCheckoutHead === continuationReceipt.expectedNewHead;
    const matchingAddressedClaimingAttempt =
      addressed &&
      !!workspace &&
      workspace.promotionState === "claiming" &&
      !!continuationReceipt?.commandId &&
      continuationReceipt.promotionAttemptId === workspace.promotionAttemptId &&
      (continuationReceipt.state === "claiming" ||
        // Older writers could stop after verification, before finalization.
        continuationReceipt.state === "verified" ||
        continuationReceipt.state === "pushed_unverified_pr" ||
        continuationReceipt.state === "indeterminate") &&
      observedCheckoutHead === continuationReceipt.expectedNewHead;
    const matchingAddressedIndeterminateFailure =
      addressed &&
      !!workspace &&
      workspace.promotionState === "failed" &&
      !!continuationReceipt?.commandId &&
      continuationReceipt.promotionAttemptId === workspace.promotionAttemptId &&
      continuationReceipt.state === "indeterminate" &&
      observedCheckoutHead === continuationReceipt.expectedNewHead;
    const matchingAttempt =
      matchingLocalAttempt || matchingAddressedClaimingAttempt;
    const retryVerification =
      matchingAttempt &&
      liveContinuationHead === continuationReceipt.expectedNewHead;
    const retryUpdate =
      ((matchingLocalAttempt &&
        continuationReceipt.state === "indeterminate") ||
        (matchingAddressedClaimingAttempt &&
          (continuationReceipt.state === "claiming" ||
            continuationReceipt.state === "indeterminate")) ||
        matchingAddressedIndeterminateFailure) &&
      liveContinuationHead === continuationReceipt.expectedPriorHead;
    // An addressed command records conflict only after a definitive refusal.
    // Allow a fresh target review while the destination lease still holds.
    const canReviewRefusedUpdate =
      addressed && run.status === "Review" &&
      workspace.promotionState === "failed" &&
      continuationReceipt?.state === "conflict" &&
      !!continuationReceipt.commandId &&
      continuationReceipt.promotionAttemptId === workspace.promotionAttemptId &&
      continuationReceipt.expectedPriorHead === continuationWitness.published.expectedPriorHead &&
      liveContinuationHead === continuationWitness.published.expectedPriorHead &&
      git.targetHead !== null && targetBranch === continuationWitness.target.branch;
    const hasConflict =
      !retryVerification && !retryUpdate &&
      (headDrifted ||
        (continuationReceipt?.state === "conflict" && !canReviewRefusedUpdate) ||
        (continuationReceipt?.state === "verified" && run.status === "Review") ||
        continuationReceipt?.state === "pushed_unverified_pr" ||
        continuationReceipt?.state === "indeterminate");

    let reviewedSource = legacyWorkspace && git.head
      ? localContinuationReviewSource(git.head, continuationWitness, continuationReceipt)
      : null;

    if (
      addressed &&
      workspace &&
      status?.workspace.observedCommit &&
      status.workingTree === "clean"
    ) {
      const reviewSource = await readAddressedReviewSource({
        db,
        workspace,
        signal: AbortSignal.timeout(8_000),
      }).catch((err: unknown) => {
        log.warn(
          {
            runId: args.runId,
            workspaceId: workspace.id,
            err: err instanceof Error ? err.message : String(err),
          },
          "git-state addressed continuation review-source read failed; degrading",
        );

        return null;
      });

      if (reviewSource) {
        reviewedSource = {
          head: status.workspace.observedCommit,
          fingerprint: reviewSource.fingerprint,
        };
      }
    }

    branchContinuation = {
      predecessorRunId: continuationWitness.predecessor.runId,
      preparationRef: continuationWitness.preparation.ref,
      preparationCommitSha: continuationWitness.preparation.commitSha,
      remote: continuationWitness.published.remote,
      remoteBranch: continuationWitness.published.branch,
      expectedPriorHead: continuationWitness.published.expectedPriorHead,
      targetBranch: continuationWitness.target.branch,
      expectedTargetCommit: continuationWitness.target.expectedTargetCommit,
      originalPr: continuationWitness.predecessor.pr,
      receipt: continuationReceipt
        ? {
            state: continuationReceipt.state,
            observedHead: continuationReceipt.observedHead,
            confirmedPrUrl: continuationReceipt.confirmedPrUrl,
            confirmedPrNumber: continuationReceipt.confirmedPrNumber,
            error: continuationReceipt.error,
          }
        : null,
      liveRemoteHead: liveContinuationHead,
      hasConflict,
      ...(reviewedSource ? { reviewedSource } : {}),
    };
  }

  const state: GitStateResponse = {
    runId: run.id,
    runKind: run.runKind,
    runStatus: run.status,
    internalBranch: legacyWorkspace?.branch ?? null,
    publicBranch,
    publishedRemote,
    publishedAt: workspace?.publishedAt
      ? new Date(workspace.publishedAt).toISOString()
      : null,
    handoffBranch: workspace?.handoffBranch ?? facts.handoffBranch,
    handoffRemote: workspace?.handoffRemote ?? facts.handoffRemote,
    handoffAt: workspace?.handoffAt
      ? new Date(workspace.handoffAt).toISOString()
      : facts.handoffAt,
    suggestedPublicBranch,
    ...(run.executionWitness?.predecessorHandoff && legacyWorkspace && !pending ? { publicationReviews } : {}),
    ...(pending ? { pendingCreation: {
      attemptId: pending.attemptId, remote: pending.remote, branch: pending.branch, head: pending.head,
    } } : {}),
    upstream: git.upstream,
    remotes,
    worktreePresent: addressed
      ? status !== null && status.workingTree !== "nonGit"
      : facts.worktreePresent,
    workspaceRemoved: workspace?.removedAt != null,
    head: status?.workspace.observedCommit ?? git.head,
    targetHead: git.targetHead,
    dirty: git.dirty,
    ...(addressed
      ? {
          workspaceStatus: status
            ? { workingTree: status.workingTree, headState: status.headState }
            : null,
        }
      : {}),
    unpushedCommits,
    aheadBehind: {
      base: git.base,
      target: git.target,
      published: git.published,
    },
    publishedRemoteHead: git.publishedRemoteHead,
    publishedTrackingHead: git.trackingHead,
    remoteReachable: git.remoteReachable,
    pr: workspace?.prUrl
      ? {
          url: workspace.prUrl,
          number: workspace.prNumber ?? null,
          state: prStateOf(workspace.prState),
          hasConflicts: workspace.prHasConflicts ?? null,
        }
      : null,
    busy: facts.busy
      ? {
          name: facts.busy.name,
          claimedAt: facts.busy.claimedAt
            ? new Date(facts.busy.claimedAt).toISOString()
            : null,
        }
      : null,
    hasActiveAssignment: facts.hasActiveAssignment,
    hasLiveSharedSibling: facts.hasLiveSharedSibling,
    reattachSources: facts.reattachSources,
    rescueRefs: git.rescueRefs,
    actions,
    // Keep generated issue closure separate from operator-authored text.
    prDefaults: legacyWorkspace
      ? {
          ...pullRequestDefaults({
            run,
            internalBranch: workspace.branch,
            sourceBranch:
              publicBranch ?? suggestedPublicBranch ?? workspace.branch,
            targetBranch,
            taskKey,
            taskTitle: task?.title ?? null,
            origin: args.origin,
            closingReference: null,
          }),
          closingReference: project
            ? await closingReferenceForRun(db, run, project)
            : null,
          targetBranch,
        }
      : null,
    taskResolution:
      run.taskId && isPrimaryExecutionRun(run)
        ? {
            resolvesTask: snapshotResolvesTask(run.deliveryPolicySnapshot),
            frozen: isTaskResolutionFrozen(workspace),
          }
        : null,
    commands: {
      checkout:
        legacyWorkspace && publicBranch && publishedRemote
          ? [
              `git -C ${legacyWorkspace.parentRepoPath} fetch ${publishedRemote} ${publicBranch}`,
              `git -C ${legacyWorkspace.parentRepoPath} switch --track ${publishedRemote}/${publicBranch}`,
            ]
          : [],
      restoreRescue:
        legacyWorkspace && newestRescue && facts.worktreePresent
          ? rescueRestoreCommand(legacyWorkspace.worktreePath, newestRescue.ref)
          : null,
    },
    ...(branchContinuation ? { branchContinuation } : {}),
    warnings,
  };

  log.debug(
    {
      runId: args.runId,
      usable,
      publicBranch,
      warnings,
      enabled: actions.filter((a) => a.enabled).map((a) => a.id),
    },
    "git-state loaded",
  );

  return state;
}

// The project a run belongs to, for the route's authorization — before any git.
export async function gitStateProjectId(
  runId: string,
  db?: Db,
): Promise<string> {
  const rows = await (db ?? getDb())
    .select({ projectId: runs.projectId })
    .from(runs)
    .where(eq(runs.id, runId));

  if (!rows[0]?.projectId) {
    throw unavailableScratchRun();
  }

  return rows[0].projectId as string;
}
