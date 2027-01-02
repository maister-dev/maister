import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { BranchDeliveryContinuationReceiptV1 } from "@/lib/workbench-git/branch-continuation";
import type { PublishedTarget } from "@/lib/workbench-git/publication";
import type {
  FlowClaim,
  PromoteRunContext,
  PromoteRunInput,
  PromoteRunResult,
  PromotionAttribution,
  WorkspaceDelivery,
} from "./types";

import { and, eq } from "drizzle-orm";

import { assertNativeProjectPublication } from "@/lib/brain/knowledge-project-publication";
import { workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { requireLegacyWorkspacePaths } from "@/lib/execution-host/legacy-workspace";
import { pushBranch, remoteBranchHead } from "@/lib/worktree";

import {
  assertOriginalPrReady,
  buildContinuationReceipt,
  confirmUpdatedPr,
  continuationPrReader,
  preserveBranchDeliveryWithWitness,
} from "./branch-continuation-pr";
import {
  evaluateContinuationReconcileState,
  verifyLocalContinuationEndpoints,
  verifyLocalWorktreeAndFastForward,
  verifyPostPushRemoteHead,
} from "./branch-continuation-resolve";
import {
  authorizePromotionEffect,
  loadProject,
  markPromotionFailed,
} from "./queries";
import { log } from "./types";

export {
  buildContinuationReceipt,
  preserveBranchDeliveryWithWitness,
} from "./branch-continuation-pr";
export { resolveConfirmedBranchContinuation } from "./branch-continuation-resolve";

/**
 * ADR-257 (P9 / T45 + T46): execute a verified local-direct existing-branch
 * continuation update with:
 *   1. clean worktree & checked-out branch verification
 *   2. fast-forward ancestry check (`merge-base --is-ancestor`)
 *   3. pre-effect live remote head + original open PR verification
 *   4. persist the claiming receipt keyed to the promotion attempt before push
 *   5. update-existing-only push (`requireExistingLeaseSha`, zero create-on-miss,
 *      zero unconditional force push, zero squash rewrite)
 *   6. post-effect remote head + original open PR confirmation (never opening a
 *      duplicate PR, reporting push vs PR verification independently)
 */
export async function executeLocalBranchContinuationUpdate(args: {
  reviewedTargetCommit: string | undefined;
  reviewedSource: PromoteRunInput["reviewedSource"];
  reviewedContinuationReceipt?: BranchDeliveryContinuationReceiptV1 | null;
  runId: string;
  db: ExecutionDb;
  claim: FlowClaim;
  ctx: PromoteRunContext;
  attribution: PromotionAttribution | null;
  finalizePr: (prArgs: {
    runId: string;
    ctx: PromoteRunContext;
    db: ExecutionDb;
    claim: FlowClaim;
    pr: { url: string; number: number | null };
    sourceHead: string;
    attribution: PromotionAttribution | null;
    publication?: PublishedTarget;
  }) => Promise<PromoteRunResult>;
  finalizeBranch: (delivery: WorkspaceDelivery) => Promise<PromoteRunResult>;
}): Promise<PromoteRunResult> {
  const { runId, db, claim, ctx, attribution } = args;
  const witness = claim.branchContinuation;

  if (!witness) {
    throw new MaisterError(
      "PRECONDITION",
      "Missing branch continuation witness on promotion claim",
      { details: { reason: "branch_continuation_witness_missing" } },
    );
  }

  const workspace = requireLegacyWorkspacePaths(claim.workspace);
  const project = await loadProject(db, claim.run.projectId);
  const target = {
    remote: witness.published.remote,
    remoteBranch: witness.published.branch,
  };

  const persistReceipt = async (
    receipt: BranchDeliveryContinuationReceiptV1,
    errorText: string | null,
    writer: ExecutionDb = db,
  ): Promise<void> => {
    const [updated] = await writer
      .update(workspaces)
      .set({
        branchDelivery: preserveBranchDeliveryWithWitness(
          workspace.branchDelivery,
          {
            target,
            error: errorText,
            continuationWitness: witness,
            continuationReceipt: receipt,
          },
        ),
        promotionClaimedAt: new Date(),
      })
      .where(
        and(
          eq(workspaces.id, workspace.id),
          eq(workspaces.promotionAttemptId, claim.attemptId),
          eq(workspaces.promotionState, "claiming"),
        ),
      )
      .returning({ id: workspaces.id });

    if (!updated) {
      log.warn(
        {
          runId,
          workspaceId: workspace.id,
          attemptId: claim.attemptId,
          receiptState: receipt.state,
        },
        "existing-branch continuation claim lost before receipt update",
      );
      throw new MaisterError(
        "CONFLICT",
        "Existing-branch continuation claim was superseded",
        { details: { reason: "stale_lease" } },
      );
    }
  };

  try {
    const { originUrl, expectedRepo, repositoryDigest } =
      await verifyLocalContinuationEndpoints({
        runId,
        attemptId: claim.attemptId,
        parentRepoPath: workspace.parentRepoPath,
        remote: target.remote,
        witness,
      });

    const { candidate, diffStat } = await verifyLocalWorktreeAndFastForward({
      runId,
      parentRepoPath: workspace.parentRepoPath,
      worktreePath: workspace.worktreePath,
      branch: workspace.branch,
      remote: target.remote,
      remoteBranch: target.remoteBranch,
      witness,
      reviewedSource: args.reviewedSource,
      reviewedContinuationReceipt:
        args.reviewedContinuationReceipt !== undefined
          ? args.reviewedContinuationReceipt
          : workspace.branchDelivery?.continuationReceipt,
    });

    const { reconcileOnly } = await evaluateContinuationReconcileState({
      parentRepoPath: workspace.parentRepoPath,
      remote: target.remote,
      remoteBranch: target.remoteBranch,
      repositoryDigest,
      expectedRepo,
      candidate,
      attemptId: claim.attemptId,
      workspacePromotionAttemptId: workspace.promotionAttemptId,
      previous: workspace.branchDelivery?.continuationReceipt,
      witness,
      persistReceipt,
    });

    const originalPr = continuationPrReader({
      witness,
      project,
      originUrl,
      parentRepoPath: workspace.parentRepoPath,
    });

    if (originalPr && !reconcileOnly) {
      await assertOriginalPrReady(originalPr, witness);
    }

    log.info(
      {
        runId,
        workspaceId: workspace.id,
        attemptId: claim.attemptId,
        reconcileOnly,
      },
      "validated existing-branch continuation attempt",
    );
    if (!reconcileOnly) {
      const expectedTargetCommit = args.reviewedTargetCommit;
      const observedTargetCommit = await remoteBranchHead({
        projectRepoPath: workspace.parentRepoPath,
        remote: witness.target.remote,
        branch: witness.target.branch,
        repositoryDigest,
      });

      if (
        !expectedTargetCommit ||
        observedTargetCommit !== expectedTargetCommit
      ) {
        throw new MaisterError(
          "CONFLICT",
          "Integration target changed since review. Review its current head before updating.",
          {
            details: {
              reason: "target_drift",
              expectedTargetCommit,
              observedTargetCommit,
            },
          },
        );
      }
    }

    let pushError: unknown = null;

    if (reconcileOnly) {
      await assertNativeProjectPublication(() => db, claim.run);
      await authorizePromotionEffect(db, claim, ctx);
    } else {
      // The receipt CAS can wait on a workspace writer. Authorize after that
      // wait and roll back an unissued receipt on denial. Git remains outside.
      await db.transaction(async (tx) => {
        await persistReceipt(
          buildContinuationReceipt({
            promotionAttemptId: claim.attemptId,
            commandId: null,
            witness,
            expectedNewHead: candidate,
            state: "claiming",
          }),
          null,
          tx,
        );
        await assertNativeProjectPublication(() => tx, claim.run);
        await authorizePromotionEffect(tx, claim, ctx);
        log.debug(
          { runId, attemptId: claim.attemptId },
          "[FIX:publication] authorized existing branch receipt",
        );
      });
      try {
        await pushBranch({
          projectRepoPath: workspace.parentRepoPath,
          remote: target.remote,
          branch: workspace.branch,
          sourceCommit: candidate,
          remoteBranch: target.remoteBranch,
          requireExistingLeaseSha: witness.published.expectedPriorHead,
          repositoryDigest,
        });
      } catch (err) {
        pushError = err;
      }
    }

    const postRemoteHead = await verifyPostPushRemoteHead({
      runId,
      attemptId: claim.attemptId,
      parentRepoPath: workspace.parentRepoPath,
      remote: target.remote,
      remoteBranch: target.remoteBranch,
      repositoryDigest,
      candidate,
      witness,
      initialPushError: pushError,
      persistReceipt,
    });

    const confirmedPr = originalPr
      ? await confirmUpdatedPr({
          originalPr,
          runId,
          attemptId: claim.attemptId,
          witness,
          candidate,
          observedHead: postRemoteHead,
          persistReceipt,
        })
      : null;

    const verifiedReceipt = buildContinuationReceipt({
      promotionAttemptId: claim.attemptId,
      commandId: null,
      witness,
      expectedNewHead: candidate,
      observedHead: postRemoteHead,
      confirmedPrUrl: confirmedPr?.url ?? null,
      confirmedPrNumber: confirmedPr?.number ?? null,
      state: "verified",
    });

    await persistReceipt(verifiedReceipt, null);

    const publishedTarget: PublishedTarget = {
      remote: target.remote,
      remoteBranch: target.remoteBranch,
      source: {
        remote: target.remote,
        branch: target.remoteBranch,
        head: postRemoteHead,
        repositoryDigest,
      },
    };

    log.info(
      {
        runId,
        workspaceId: workspace.id,
        attemptId: claim.attemptId,
        predecessorRunId: witness.predecessor.runId,
        remote: target.remote,
        remoteBranch: target.remoteBranch,
        observedHead: postRemoteHead,
        confirmedPrNumber: confirmedPr?.number ?? null,
      },
      "existing-branch continuation receipt verified and applied",
    );

    if (confirmedPr) {
      return args.finalizePr({
        runId,
        ctx,
        db,
        claim,
        pr: confirmedPr,
        sourceHead: candidate,
        attribution,
        publication: publishedTarget,
      });
    }

    return args.finalizeBranch({
      commit: candidate,
      diffStat,
      publication: publishedTarget,
    });
  } catch (err) {
    // No local Git process is still running. Release the lease on transient
    // failures as well, retaining the receipt for an immediate manual retry.
    await markPromotionFailed(db, workspace.id, claim.attemptId, {
      target,
      error: isMaisterError(err)
        ? err.message
        : "Existing-branch continuation failed",
      continuationWitness: witness,
      // markPromotionFailed retains the receipt under the workspace lock.
    });
    throw err;
  }
}
