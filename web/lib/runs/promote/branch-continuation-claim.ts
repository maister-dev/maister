import "server-only";

import type { Project, Workspace } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { DeliveryPolicy } from "@/lib/runs/delivery-policy";
import type {
  FlowClaim,
  PromoteRunContext,
  PromoteRunInput,
  PromoteRunResult,
  PromotionAttribution,
  WorkspaceDelivery,
} from "./types";
import type {
  BranchContinuationWitnessV1,
  BranchDeliveryContinuationReceiptV1,
  ExistingBranchUpdateConfirmation,
  WorkspaceBranchDeliveryRecord,
} from "@/lib/workbench-git/branch-continuation";

import { and, eq } from "drizzle-orm";

import { normalizePublicationOrigin } from "../../../../runtime/workspace-publication";
import { retryDigest } from "@/lib/agents/retry-digest";
import { workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { requireLegacyWorkspacePaths } from "@/lib/execution-host/legacy-workspace";
import { assertNativeProjectPublication } from "@/lib/brain/knowledge-project-publication";
import {
  assertValidBranchContinuationWitness,
  localContinuationReviewSource,
  existingBranchUpdateConfirmationSchema,
} from "@/lib/workbench-git/branch-continuation";
import type { PublishedTarget } from "@/lib/workbench-git/publication";
import { readRecordedPullRequest, type RecordedPullRequest } from "@/lib/workbench-git/pull-request";
import {
  currentBranchName,
  deliveryHistoryStats,
  fetchRemote,
  getRemotePushUrls,
  getRemoteUrl,
  headCommit,
  isCommitAncestor,
  pushBranch,
  remoteBranchHead,
  statusPorcelain,
} from "@/lib/worktree";

import { authorizePromotionEffect, loadProject, markPromotionFailed } from "./queries";
import { isHumanPromotion, isUnattendedPromotion, log } from "./types";

export function preserveBranchDeliveryWithWitness(
  existing: WorkspaceBranchDeliveryRecord | null | undefined,
  patch: Partial<WorkspaceBranchDeliveryRecord>,
): WorkspaceBranchDeliveryRecord {
  return {
    target: patch.target !== undefined ? patch.target : (existing?.target ?? null),
    error: patch.error !== undefined ? patch.error : (existing?.error ?? null),
    ...(patch.continuationWitness !== undefined
      ? { continuationWitness: patch.continuationWitness }
      : existing?.continuationWitness !== undefined
        ? { continuationWitness: existing.continuationWitness }
        : {}),
    ...(patch.continuationReceipt !== undefined
      ? { continuationReceipt: patch.continuationReceipt }
      : existing?.continuationReceipt !== undefined
        ? { continuationReceipt: existing.continuationReceipt }
        : {}),
  };
}

export function buildContinuationReceipt(args: {
  promotionAttemptId: string;
  commandId: string | null;
  witness: BranchContinuationWitnessV1;
  expectedNewHead: string;
  state: BranchDeliveryContinuationReceiptV1["state"];
  observedHead?: string | null;
  confirmedPrUrl?: string | null;
  confirmedPrNumber?: number | null;
  error?: string | null;
}): BranchDeliveryContinuationReceiptV1 {
  return {
    version: 1,
    promotionAttemptId: args.promotionAttemptId,
    commandId: args.commandId,
    predecessorRunId: args.witness.predecessor.runId,
    canonicalRepository: args.witness.predecessor.repositoryIdentity,
    remote: args.witness.published.remote,
    remoteBranch: args.witness.published.branch,
    expectedPriorHead: args.witness.published.expectedPriorHead,
    expectedNewHead: args.expectedNewHead,
    observedHead: args.observedHead ?? null,
    confirmedPrUrl: args.confirmedPrUrl ?? null,
    confirmedPrNumber: args.confirmedPrNumber ?? null,
    state: args.state,
    error: args.error ?? null,
    updatedAt: new Date().toISOString(),
  };
}

type OriginalPr = {
  number: number;
  url: string;
  read: () => Promise<RecordedPullRequest>;
};

// Both observations use the same repository and original PR, even when
// the project's remote is derived from a mutable checkout.
function continuationPrReader(input: {
  witness: BranchContinuationWitnessV1;
  project: Project | null;
  originUrl: string | null;
  parentRepoPath: string;
}): OriginalPr | null {
  const { project, originUrl, witness, parentRepoPath } = input;
  const pr = witness.predecessor.pr;

  if (!pr) return null;
  const repoUrl = project?.repoUrl ?? originUrl;

  if (!repoUrl || normalizePublicationOrigin(repoUrl) !== witness.predecessor.repositoryIdentity) {
    throw new MaisterError("PRECONDITION", "The pull request repository changed since review", {
      details: { reason: "repository_identity_mismatch" },
    });
  }

  return {
    number: pr.number,
    url: pr.url,
    read: () => readRecordedPullRequest({
      project: { provider: project?.provider, repoUrl },
      parentRepoPath, prNumber: pr.number, prUrl: pr.url,
    }),
  };
}

async function assertOriginalPrReady(expectedPr: OriginalPr, witness: BranchContinuationWitnessV1): Promise<void> {
  const prePr = await expectedPr.read();
  const expectedBaseRef = witness.target.ref;
  const expectedHeadRef = witness.published.ref;

  if (prePr.state !== "open") {
    throw new MaisterError(
      "CONFLICT",
      `Original pull request #${expectedPr.number} is ${prePr.state}; cannot update a non-open PR`,
      { details: { reason: "pr_not_open", prState: prePr.state } },
    );
  }

  if (prePr.baseRef !== expectedBaseRef) {
    throw new MaisterError(
      "CONFLICT",
      `Original pull request #${expectedPr.number} base branch changed (${prePr.baseRef ?? "unknown"} !== ${expectedBaseRef})`,
      {
        details: {
          reason: "pr_base_mismatch",
          expectedBaseRef,
          observedBaseRef: prePr.baseRef,
        },
      },
    );
  }

  if (prePr.isCrossRepository !== false) {
    throw new MaisterError(
      "CONFLICT",
      `Original pull request #${expectedPr.number} is from a fork or unverified repository; cross-repository PR updates are forbidden`,
      {
        details: {
          reason: "pr_head_mismatch",
          expectedHeadRef,
          observedHeadRef: prePr.headRef ?? null,
          isCrossRepository: prePr.isCrossRepository ?? null,
        },
      },
    );
  }

  if (prePr.headRef !== expectedHeadRef) {
    throw new MaisterError(
      "CONFLICT",
      `Original pull request #${expectedPr.number} head branch changed (${prePr.headRef ?? "unknown"} !== ${expectedHeadRef})`,
      {
        details: {
          reason: "pr_head_mismatch",
          expectedHeadRef,
          observedHeadRef: prePr.headRef ?? null,
        },
      },
    );
  }

  if (
    prePr.headSha.toLowerCase() !==
    witness.published.expectedPriorHead.toLowerCase()
  ) {
    throw new MaisterError(
      "CONFLICT",
      `Original pull request #${expectedPr.number} head moved past expected head`,
      {
        details: {
          reason: "target_ref_changed",
          expectedPriorHead: witness.published.expectedPriorHead,
          observedHead: prePr.headSha,
        },
      },
    );
  }
}

// A confirmed push must remain recoverable if the provider cannot confirm
// the updated head and base. Only the verification result differs on retry.
async function confirmUpdatedPr(input: {
  originalPr: OriginalPr;
  runId: string;
  attemptId: string;
  witness: BranchContinuationWitnessV1;
  candidate: string;
  observedHead: string;
  persistReceipt: (receipt: BranchDeliveryContinuationReceiptV1, error: string | null) => Promise<void>;
}): Promise<{ url: string; number: number }> {
  const { originalPr, runId, attemptId, witness, candidate, observedHead } = input;
  const expectedBaseRef = witness.target.ref;
  const expectedHeadRef = witness.published.ref;
  let observed: RecordedPullRequest | undefined;
  let cause: unknown;

  try {
    observed = await originalPr.read();
  } catch (error) {
    cause = error;
  }
  if (
    observed?.state === "open" &&
    observed.baseRef === expectedBaseRef &&
    observed.headRef === expectedHeadRef &&
    observed.isCrossRepository === false &&
    observed.headSha.toLowerCase() === candidate.toLowerCase()
  ) {
    return { url: originalPr.url, number: originalPr.number };
  }

  const receipt = buildContinuationReceipt({
    promotionAttemptId: attemptId, commandId: null, witness,
    expectedNewHead: candidate, observedHead, state: "pushed_unverified_pr",
    error: observed
      ? "The original pull request did not confirm the updated head and base"
      : "Remote branch moved to the expected commit, but original PR verification failed",
  });

  await input.persistReceipt(receipt, receipt.error);
  log.warn(
    {
      runId,
      attemptId,
      prNumber: originalPr.number,
      observedHead,
      prState: observed?.state,
      observedHeadRef: observed?.headRef ?? null,
      isCrossRepository: observed?.isCrossRepository ?? null,
    },
    "existing-branch push confirmed but original PR verification failed",
  );
  throw new MaisterError(
    observed ? "CONFLICT" : "EXECUTOR_UNAVAILABLE",
    "Remote branch updated, but the original pull request could not be confirmed",
    {
      cause: cause instanceof Error ? cause : undefined,
      details: {
        reason: "pr_verification_unconfirmed", observedHead, prNumber: originalPr.number,
        ...(observed && {
          prState: observed.state,
          prHead: observed.headSha,
          expectedBaseRef,
          observedBaseRef: observed.baseRef,
          expectedHeadRef,
          observedHeadRef: observed.headRef ?? null,
          isCrossRepository: observed.isCrossRepository ?? null,
        }),
      },
    },
  );
}

/**
 * ADR-257 (P9 / T45 / XRB-03): validate that a workspace carrying a cross-run
 * branch continuation witness receives fresh, exact human confirmation and
 * violates no protected-branch, repository-identity, or drift invariants.
 */
export function resolveConfirmedBranchContinuation(args: {
  workspace: Pick<Workspace, "id" | "baseBranch" | "branchDelivery">;
  project: Pick<Project, "id" | "mainBranch" | "repoUrl"> | null;
  policy: DeliveryPolicy;
  input: PromoteRunInput;
  ctx: PromoteRunContext;
  canonicalRepository?: string | null;
}): Readonly<{
  witness: BranchContinuationWitnessV1;
  confirmation: ExistingBranchUpdateConfirmation;
}> | null {
  const rawWitness = args.workspace.branchDelivery?.continuationWitness;

  if (!rawWitness) {
    if (args.input.confirmExistingBranchUpdate !== undefined) {
      throw new MaisterError(
        "PRECONDITION",
        "This workspace has no verified cross-run branch continuation witness",
        { details: { reason: "branch_continuation_witness_missing" } },
      );
    }

    return null;
  }

  const witness = assertValidBranchContinuationWitness(rawWitness);

  // Manual human confirmation only — never unattended or auto-delivered.
  if (!isHumanPromotion(args.ctx) || isUnattendedPromotion(args.input)) {
    throw new MaisterError(
      "PRECONDITION",
      "Updating an existing branch across Runs requires fresh manual human confirmation",
      { details: { reason: "manual_confirmation_required" } },
    );
  }

  if (args.input.allowTargetDrift === true) {
    throw new MaisterError(
      "PRECONDITION",
      "allowTargetDrift is forbidden for verified existing-branch continuation updates",
      { details: { reason: "allow_target_drift_forbidden" } },
    );
  }

  if (!args.input.confirmExistingBranchUpdate) {
    throw new MaisterError(
      "PRECONDITION",
      `Confirm updating existing branch ${witness.published.remote}/${witness.published.branch} at ${witness.published.expectedPriorHead.slice(0, 12)} before publishing`,
      {
        details: {
          reason: "existing_branch_confirmation_required",
          remote: witness.published.remote,
          remoteBranch: witness.published.branch,
          expectedPriorHead: witness.published.expectedPriorHead,
          predecessorRunId: witness.predecessor.runId,
          expectedPrNumber: witness.predecessor.pr?.number ?? null,
        },
      },
    );
  }

  const parsed = existingBranchUpdateConfirmationSchema.safeParse(
    args.input.confirmExistingBranchUpdate,
  );

  if (!parsed.success) {
    throw new MaisterError(
      "CONFIG",
      `Invalid existing-branch update confirmation: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      { details: { reason: "existing_branch_confirmation_invalid" } },
    );
  }

  const confirmation = parsed.data;

  if (
    confirmation.predecessorRunId !== witness.predecessor.runId ||
    confirmation.remote !== witness.published.remote ||
    confirmation.remoteBranch !== witness.published.branch ||
    confirmation.expectedPriorHead.toLowerCase() !==
      witness.published.expectedPriorHead.toLowerCase()
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Existing-branch confirmation does not match the frozen continuation witness",
      { details: { reason: "existing_branch_confirmation_mismatch" } },
    );
  }

  if (witness.predecessor.pr) {
    if (confirmation.expectedPrNumber !== witness.predecessor.pr.number) {
      throw new MaisterError(
        "CONFLICT",
        "Confirmation must match the recorded original pull request number",
        { details: { reason: "pr_identity_mismatch" } },
      );
    }
  } else if (
    confirmation.expectedPrNumber !== undefined &&
    confirmation.expectedPrNumber !== null
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Branch-only continuation does not carry an original pull request",
      { details: { reason: "pr_identity_mismatch" } },
    );
  }

  if (args.policy.targetBranch !== witness.target.branch) {
    throw new MaisterError(
      "CONFLICT",
      `Integration target branch changed (${witness.target.branch} -> ${args.policy.targetBranch}); review again before continuing`,
      { details: { reason: "target_branch_changed" } },
    );
  }

  const protectedBranches = new Set(
    [
      args.project?.mainBranch,
      args.workspace.baseBranch,
      args.policy.targetBranch,
    ].filter((name): name is string => Boolean(name)),
  );

  if (protectedBranches.has(witness.published.branch)) {
    throw new MaisterError(
      "PRECONDITION",
      `Cannot publish onto protected base or integration branch ${witness.published.branch}`,
      { details: { reason: "protected_branch_forbidden" } },
    );
  }

  const observedRepo =
    args.canonicalRepository ??
    (args.project?.repoUrl
      ? normalizePublicationOrigin(args.project.repoUrl)
      : null);

  if (
    observedRepo &&
    observedRepo !== witness.predecessor.repositoryIdentity
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Repository identity changed since the branch continuation witness was captured",
      { details: { reason: "repository_identity_mismatch" } },
    );
  }

  const requiredStrategy = witness.predecessor.pr ? "pull_request" : "publish_branch";

  if (args.policy.strategy !== requiredStrategy) {
    throw new MaisterError(
      "PRECONDITION",
      `This continuation requires ${requiredStrategy} delivery to the recorded destination`,
      { details: { reason: "existing_branch_strategy_invalid" } },
    );
  }

  return { witness, confirmation };
}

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
  ): Promise<void> => {
    const [updated] = await db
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
    // Verify effective push endpoint(s) AND fetch URL against the exact
    // canonical repository identity recorded in the continuation witness.
    // Never accept mismatched pushurl, multi-pushurl remotes, or local-path
    // bypasses (ADR-257 F04).
    const [originUrl, pushUrls] = await Promise.all([
      getRemoteUrl({
        projectRepoPath: workspace.parentRepoPath,
        name: target.remote,
      }),
      getRemotePushUrls({
        projectRepoPath: workspace.parentRepoPath,
        name: target.remote,
      }),
    ]);
    const expectedRepo = witness.predecessor.repositoryIdentity;
    const repositoryDigest = retryDigest(expectedRepo);
    const normalizedFetch = originUrl
      ? normalizePublicationOrigin(originUrl)
      : null;
    const normalizedPushUrls = pushUrls.map((url) =>
      normalizePublicationOrigin(url),
    );
    const pushEndpointMatches =
      normalizedPushUrls.length === 1 &&
      normalizedPushUrls[0] === expectedRepo;
    const fetchEndpointMatches = normalizedFetch === expectedRepo;

    if (!pushEndpointMatches || !fetchEndpointMatches) {
      log.warn(
        {
          runId,
          attemptId: claim.attemptId,
          remote: target.remote,
          pushUrlCount: pushUrls.length,
          pushEndpointMatches,
          fetchEndpointMatches,
        },
        "existing-branch continuation refused: effective push endpoint mismatch",
      );
      throw new MaisterError(
        "PRECONDITION",
        "Effective Git push destination no longer matches the continuation witness",
        { details: { reason: "repository_identity_mismatch" } },
      );
    }

    const [porcelain, checkedOutBranch, candidate, diffStat] =
      await Promise.all([
        statusPorcelain({ worktreePath: workspace.worktreePath }),
        currentBranchName(workspace.worktreePath),
        headCommit({ worktreePath: workspace.worktreePath }),
        deliveryHistoryStats({
          worktreePath: workspace.worktreePath,
          baseRef: witness.preparation.commitSha,
          branch: workspace.branch,
        }),
      ]);

    if (porcelain.trim()) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} has uncommitted changes; commit them before updating ${target.remote}/${target.remoteBranch}`,
        { details: { reason: "dirty_worktree" } },
      );
    }

    if (checkedOutBranch !== workspace.branch) {
      throw new MaisterError(
        "PRECONDITION",
        "The worktree does not have its allocated Run branch checked out",
        { details: { reason: "workspace_git_identity_invalid" } },
      );
    }

    const reviewed = localContinuationReviewSource(
      candidate,
      witness,
      args.reviewedContinuationReceipt !== undefined
        ? args.reviewedContinuationReceipt
        : workspace.branchDelivery?.continuationReceipt,
    );

    if (args.reviewedSource?.head !== reviewed.head ||
        args.reviewedSource.fingerprint !== reviewed.fingerprint) {
      throw new MaisterError(
        "CONFLICT",
        "The reviewed source changed. Review the current commit before updating.",
        { details: { reason: "review_source_changed" } },
      );
    }

    // Fetch origin so ancestry and target tip are verified against live refs.
    await fetchRemote({
      projectRepoPath: workspace.parentRepoPath,
      name: target.remote,
    });

    // Strict fast-forward ancestry over expectedPriorHead (never rewrite history).
    const isFf = await isCommitAncestor({
      projectRepoPath: workspace.parentRepoPath,
      ancestor: witness.published.expectedPriorHead,
      descendant: candidate,
    });

    if (!isFf) {
      throw new MaisterError(
        "CONFLICT",
        "Successor branch is not a fast-forward descendant of the expected prior published head",
        {
          details: {
            reason: "non_fast_forward",
            expectedPriorHead: witness.published.expectedPriorHead,
            candidateHead: candidate,
          },
        },
      );
    }

    // Check the previous receipt before overwriting it. A lost provider reply
    // may leave a completed push whose only remaining effect is PR verification.
    const preRemoteHead = await remoteBranchHead({
      projectRepoPath: workspace.parentRepoPath,
      remote: target.remote,
      branch: target.remoteBranch,
      repositoryDigest,
    });

    if (!preRemoteHead) {
      throw new MaisterError(
        "CONFLICT",
        `Existing remote branch ${target.remote}/${target.remoteBranch} no longer exists (create-on-miss is forbidden)`,
        { details: { reason: "target_ref_missing" } },
      );
    }

    const previous = workspace.branchDelivery?.continuationReceipt;
    // A lost reply does not imply a push. Re-send only after matching the
    // pinned candidate and seeing the original lease still intact.
    const retryUnsent =
      previous?.state === "indeterminate" &&
      preRemoteHead === previous.expectedPriorHead;
    const reconcileOnly =
      previous != null &&
      (previous.state === "pushed_unverified_pr" ||
        previous.state === "verified" ||
        (previous.state === "indeterminate" && !retryUnsent) ||
        (previous.state === "claiming" &&
          previous.expectedNewHead !== previous.expectedPriorHead &&
          preRemoteHead === previous.expectedNewHead));

    if (
      (reconcileOnly || retryUnsent) &&
      (previous.commandId !== null ||
        previous.promotionAttemptId !== workspace.promotionAttemptId ||
        previous.predecessorRunId !== witness.predecessor.runId ||
        previous.canonicalRepository !== expectedRepo ||
        previous.remote !== target.remote ||
        previous.remoteBranch !== target.remoteBranch ||
        previous.expectedPriorHead !== witness.published.expectedPriorHead ||
        previous.expectedNewHead !== candidate ||
        (reconcileOnly && preRemoteHead !== candidate))
    ) {
      throw new MaisterError(
        "CONFLICT",
        "The recorded continuation push no longer matches this checkout and remote",
        { details: { reason: "target_ref_changed" } },
      );
    }

    if (
      !reconcileOnly &&
      preRemoteHead.toLowerCase() !==
        witness.published.expectedPriorHead.toLowerCase()
    ) {
      const conflictReceipt = buildContinuationReceipt({
        promotionAttemptId: claim.attemptId,
        commandId: null,
        witness,
        expectedNewHead: candidate,
        observedHead: preRemoteHead,
        state: "conflict",
        error: "Remote branch moved before update",
      });

      await persistReceipt(conflictReceipt, conflictReceipt.error);
      throw new MaisterError(
        "CONFLICT",
        `Remote branch ${target.remote}/${target.remoteBranch} moved past expected head ${witness.published.expectedPriorHead.slice(0, 12)}`,
        {
          details: {
            reason: "target_ref_changed",
            expectedPriorHead: witness.published.expectedPriorHead,
            observedHead: preRemoteHead,
          },
        },
      );
    }

    const originalPr = continuationPrReader({
      witness, project, originUrl, parentRepoPath: workspace.parentRepoPath,
    });

    if (originalPr && !reconcileOnly) await assertOriginalPrReady(originalPr, witness);

    log.info(
      { runId, workspaceId: workspace.id, attemptId: claim.attemptId, reconcileOnly },
      "[FIX:R02] validated existing-branch continuation attempt",
    );
    await assertNativeProjectPublication(() => db, claim.run);
    await authorizePromotionEffect(db, claim, ctx);

    // Update-existing-only Git push of the exact verified immutable candidate
    // SHA with exact expectedPriorHead lease (never push a mutable branch name).
    let pushError: unknown = null;

    if (!reconcileOnly) {
      const expectedTargetCommit = args.reviewedTargetCommit;
      const observedTargetCommit = await remoteBranchHead({
        projectRepoPath: workspace.parentRepoPath,
        remote: witness.target.remote,
        branch: witness.target.branch,
        repositoryDigest,
      });

      if (!expectedTargetCommit || observedTargetCommit !== expectedTargetCommit) {
        throw new MaisterError(
          "CONFLICT",
          "Integration target changed since review. Review its current head before updating.",
          { details: { reason: "target_drift", expectedTargetCommit, observedTargetCommit } },
        );
      }
      await persistReceipt(buildContinuationReceipt({
        promotionAttemptId: claim.attemptId,
        commandId: null,
        witness,
        expectedNewHead: candidate,
        state: "claiming",
      }), null);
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

    // Re-read remote head after push attempt (also reconciles lost reply or competing advance).
    const postRemoteHead = await remoteBranchHead({
      projectRepoPath: workspace.parentRepoPath,
      remote: target.remote,
      branch: target.remoteBranch,
      repositoryDigest,
    }).catch((readErr) => {
      // A matching commit in a substituted repository proves nothing about
      // the original push. Keep the receipt retryable at its pinned identity.
      if (isMaisterError(readErr) && readErr.details?.reason === "repository_identity_mismatch")
        pushError = readErr;
      log.error(
        {
          runId,
          attemptId: claim.attemptId,
          err: readErr instanceof Error ? readErr.message : String(readErr),
        },
        "existing-branch continuation remote readback failed after push",
      );

      return null;
    });

    if (pushError && postRemoteHead !== candidate) {
      // Never rewrite competing remote history; report exact conflict or uncertain effect.
      if (
        postRemoteHead &&
        postRemoteHead.toLowerCase() !== candidate.toLowerCase() &&
        postRemoteHead.toLowerCase() !==
          witness.published.expectedPriorHead.toLowerCase()
      ) {
        const conflictReceipt = buildContinuationReceipt({
          promotionAttemptId: claim.attemptId,
          commandId: null,
          witness,
          expectedNewHead: candidate,
          observedHead: postRemoteHead,
          state: "conflict",
          error: "Competing remote update advanced the branch",
        });

        await persistReceipt(conflictReceipt, conflictReceipt.error);
        log.warn(
          {
            runId,
            attemptId: claim.attemptId,
            expectedPriorHead: witness.published.expectedPriorHead,
            observedHead: postRemoteHead,
          },
          "existing-branch continuation hit competing remote advance",
        );
        throw new MaisterError(
          "CONFLICT",
          `Remote branch ${target.remote}/${target.remoteBranch} was updated concurrently to ${postRemoteHead.slice(0, 12)}; review the conflict without rewriting history`,
          {
            cause: pushError instanceof Error ? pushError : undefined,
            details: {
              reason: "target_ref_changed",
              expectedPriorHead: witness.published.expectedPriorHead,
              observedHead: postRemoteHead,
            },
          },
        );
      }

      const indeterminateReceipt = buildContinuationReceipt({
        promotionAttemptId: claim.attemptId,
        commandId: null,
        witness,
        expectedNewHead: candidate,
        observedHead: postRemoteHead,
        state: "indeterminate",
        error: isMaisterError(pushError)
          ? pushError.message
          : "Existing-branch push outcome could not be confirmed",
      });

      await persistReceipt(indeterminateReceipt, indeterminateReceipt.error);
      log.error(
        {
          runId,
          attemptId: claim.attemptId,
          observedHead: postRemoteHead,
          expectedNewHead: candidate,
        },
        "existing-branch continuation push failed or outcome uncertain",
      );
      throw pushError;
    }

    if (
      !postRemoteHead ||
      postRemoteHead.toLowerCase() !== candidate.toLowerCase()
    ) {
      const uncertainReceipt = buildContinuationReceipt({
        promotionAttemptId: claim.attemptId,
        commandId: null,
        witness,
        expectedNewHead: candidate,
        observedHead: postRemoteHead,
        state: "indeterminate",
        error: "Remote head after push does not confirm the expected commit",
      });

      await persistReceipt(uncertainReceipt, uncertainReceipt.error);
      log.error(
        {
          runId,
          attemptId: claim.attemptId,
          expectedNewHead: candidate,
          observedHead: postRemoteHead,
        },
        "existing-branch continuation post-push head verification mismatch",
      );
      throw new MaisterError(
        "CONFLICT",
        "Remote branch head after push does not match the expected continuation commit",
        {
          details: {
            reason: "target_ref_changed",
            expectedNewHead: candidate,
            observedHead: postRemoteHead,
          },
        },
      );
    }

    const confirmedPr = originalPr
      ? await confirmUpdatedPr({
          originalPr, runId, attemptId: claim.attemptId, witness, candidate,
          observedHead: postRemoteHead, persistReceipt,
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
    await markPromotionFailed(
      db,
      workspace.id,
      claim.attemptId,
      {
        target,
        error: isMaisterError(err)
          ? err.message
          : "Existing-branch continuation failed",
        continuationWitness: witness,
        // markPromotionFailed retains the receipt under the workspace lock.
      },
    );
    throw err;
  }
}
