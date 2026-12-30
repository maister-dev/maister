import "server-only";

import type { ReviewPanelDiff } from "@/components/runs/review-panel";
import type { Db } from "@/lib/execution-host/db";
import type { getRunDetail } from "@/lib/queries/run";
import type {
  DeliveryPolicy,
  DeliveryPolicyStrategy,
} from "@/lib/runs/delivery-policy";
import type { ReviewedPromotionSource } from "@/lib/runs/promotion-operation";
import type { ExistingBranchUpdateConfirmation } from "@/lib/workbench-git/branch-continuation";

import { eq } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { workspaces } from "@/lib/db/schema";
import {
  buildPreparedDiffCacheEntry,
  getCachedPreparedDiff,
  setCachedPreparedDiff,
} from "@/lib/diff/cache";
import { prepareDiff, prepareDiffSummary } from "@/lib/diff/prepare";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  readAddressedWorkspacePublicationTarget,
  readAddressedWorkspaceStatus,
} from "@/lib/execution-host/workspace-preparation";
import { requireLocalProjectPath } from "@/lib/project-source";
import { deliveryPolicyFromLegacyPromotionMode } from "@/lib/runs/delivery-policy";
import { readAddressedReviewSource } from "@/lib/runs/review-source";
import { assertValidBranchContinuationWitness, localContinuationReviewSource } from "@/lib/workbench-git/branch-continuation";
import {
  diffNameStatus,
  diffRange,
  remoteBranchHead,
  resolveBaseCommit,
  resolveBaseRef,
  resolveRefSha,
} from "@/lib/worktree";

const log = pino({
  name: "run-detail-layout",
  level: process.env.LOG_LEVEL ?? "info",
});

export type RunDetailForReview = NonNullable<
  Awaited<ReturnType<typeof getRunDetail>>
>;

// Resolve the ReviewPanel props for a workspace-backed run at `Review`. Legacy-row safe
// (§3.6): null branch metadata is filled from project defaults / merge-base;
// when no safe diff base can be derived the panel renders the relaunch state.
export const EMPTY_DIFF: ReviewPanelDiff = {
  files: [],
  perFile: [],
  truncated: false,
};

export type ReviewPanelData = {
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
  continuation?: ExistingBranchUpdateConfirmation;
  addressedReviewUnavailable?: boolean;
  addressedDirty?: boolean;
};

export async function buildAddressedReviewPanelData(
  detail: RunDetailForReview,
  db: Db = getDb(),
): Promise<ReviewPanelData> {
  const targetBranch = detail.targetBranch ?? detail.projectMainBranch;
  const deliveryPolicy =
    detail.deliveryPolicySnapshot ??
    deliveryPolicyFromLegacyPromotionMode({
      projectPromotionMode: detail.promotionMode,
      projectMainBranch: targetBranch,
    });
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, detail.runId));

  if (
    !workspace ||
    workspace.executionWorkspaceId !== detail.addressedCheckout?.handle
  ) {
    throw new MaisterError(
      "CONFLICT",
      "The selected workspace changed during Review",
    );
  }

  const witness = workspace.branchDelivery?.continuationWitness
    ? assertValidBranchContinuationWitness(workspace.branchDelivery.continuationWitness)
    : null;
  const promotionMode = witness
    ? witness.predecessor.pr ? "pull_request" : "publish_branch"
    : deliveryPolicy.strategy;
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
    (promotionMode === "publish_branch" && !witness) || !workspace.projectId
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

  if (!before.observedCommit || before.observedCommit !== after.observedCommit) {
    throw new MaisterError(
      "CONFLICT",
      "The selected workspace HEAD changed during Review",
    );
  }

  return {
    baseBranch: detail.baseBranch,
    baseCommit: source.baseCommit,
    targetBranch,
    reviewedTargetCommit: target?.priorTarget ?? null,
    addressedDirty: workingTree !== "clean",
    promotionMode,
    deliveryPolicy,
    ...(witness ? {
      continuation: {
        predecessorRunId: witness.predecessor.runId,
        remote: witness.published.remote,
        remoteBranch: witness.published.branch,
        expectedPriorHead: witness.published.expectedPriorHead,
        expectedPrNumber: witness.predecessor.pr?.number ?? null,
      },
    } : {}),
    diff: await prepareDiff(source.diff, source.truncated),
    driftDetected: false,
    legacyNeedsRelaunch: false,
    reviewedSource: {
      head: before.observedCommit,
      fingerprint: source.fingerprint,
    },
  };
}

export async function buildReviewPanelData(
  detail: RunDetailForReview,
  db: Db = getDb(),
): Promise<ReviewPanelData> {
  const targetBranch = detail.targetBranch ?? detail.projectMainBranch;
  const deliveryPolicy =
    detail.deliveryPolicySnapshot ??
    deliveryPolicyFromLegacyPromotionMode({
      projectPromotionMode: detail.promotionMode,
      projectMainBranch: targetBranch,
    });
  const [workspace] = await db
    .select({ branchDelivery: workspaces.branchDelivery })
    .from(workspaces)
    .where(eq(workspaces.runId, detail.runId));
  const witness = workspace?.branchDelivery?.continuationWitness
    ? assertValidBranchContinuationWitness(
        workspace.branchDelivery.continuationWitness,
      )
    : null;
  const promotionMode = witness
    ? witness.predecessor.pr
      ? "pull_request"
      : "publish_branch"
    : deliveryPolicy.strategy;

  const worktreePath = requireLocalProjectPath(
    detail.worktreePath,
    "app/(app)/runs/[runId]/layout",
  );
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

  if (witness) {
    reviewedTargetCommit = await remoteBranchHead({
      projectRepoPath: requireLocalProjectPath(detail.projectRepoPath, "run-review"),
      remote: witness.target.remote,
      branch: witness.target.branch,
    }).catch(() => {
      log.warn({ runId: detail.runId }, "could not verify the reviewed integration target");
      return null;
    });
  } else if (promotionMode !== "publish_branch") {
    try {
      reviewedTargetCommit = await resolveBaseCommit({
        projectRepoPath: requireLocalProjectPath(
          detail.projectRepoPath,
          "app/(app)/runs/[runId]/layout",
        ),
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
    ...(witness && headSha
      ? {
          reviewedSource: localContinuationReviewSource(
            headSha,
            witness,
            workspace?.branchDelivery?.continuationReceipt,
          ),
        }
      : {}),
    ...(witness
      ? {
          continuation: {
            predecessorRunId: witness.predecessor.runId,
            remote: witness.published.remote,
            remoteBranch: witness.published.branch,
            expectedPriorHead: witness.published.expectedPriorHead,
            expectedPrNumber: witness.predecessor.pr?.number ?? null,
          },
        }
      : {}),
    diff,
    driftDetected: false,
    legacyNeedsRelaunch: false,
  };
}
