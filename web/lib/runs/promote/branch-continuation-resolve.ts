import "server-only";

import type { Project, Workspace } from "@/lib/db/schema";
import type { DeliveryPolicy } from "@/lib/runs/delivery-policy";
import type {
  BranchContinuationWitnessV1,
  BranchDeliveryContinuationReceiptV1,
  ExistingBranchUpdateConfirmation,
} from "@/lib/workbench-git/branch-continuation";
import type { PromoteRunContext, PromoteRunInput } from "./types";

import { normalizePublicationOrigin } from "../../../../runtime/workspace-publication";
import { retryDigest } from "@/lib/agents/retry-digest";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  assertValidBranchContinuationWitness,
  existingBranchUpdateConfirmationSchema,
  localContinuationReviewSource,
} from "@/lib/workbench-git/branch-continuation";
import {
  currentBranchName,
  deliveryHistoryStats,
  fetchRemote,
  getRemotePushUrls,
  getRemoteUrl,
  headCommit,
  isCommitAncestor,
  remoteBranchHead,
  statusPorcelain,
} from "@/lib/worktree";

import { buildContinuationReceipt } from "./branch-continuation-pr";
import { isHumanPromotion, isUnattendedPromotion, log } from "./types";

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

  if (observedRepo && observedRepo !== witness.predecessor.repositoryIdentity) {
    throw new MaisterError(
      "PRECONDITION",
      "Repository identity changed since the branch continuation witness was captured",
      { details: { reason: "repository_identity_mismatch" } },
    );
  }

  const requiredStrategy = witness.predecessor.pr
    ? "pull_request"
    : "publish_branch";

  if (args.policy.strategy !== requiredStrategy) {
    throw new MaisterError(
      "PRECONDITION",
      `This continuation requires ${requiredStrategy} delivery to the recorded destination`,
      { details: { reason: "existing_branch_strategy_invalid" } },
    );
  }

  return { witness, confirmation };
}

export async function verifyLocalContinuationEndpoints(args: {
  runId: string;
  attemptId: string;
  parentRepoPath: string;
  remote: string;
  witness: BranchContinuationWitnessV1;
}): Promise<{
  originUrl: string | null;
  expectedRepo: string;
  repositoryDigest: string;
}> {
  const { runId, attemptId, parentRepoPath, remote, witness } = args;
  // Verify effective push endpoint(s) AND fetch URL against the exact
  // canonical repository identity recorded in the continuation witness.
  // Never accept mismatched pushurl, multi-pushurl remotes, or local-path
  // bypasses (ADR-257 F04).
  const [originUrl, pushUrls] = await Promise.all([
    getRemoteUrl({ projectRepoPath: parentRepoPath, name: remote }),
    getRemotePushUrls({ projectRepoPath: parentRepoPath, name: remote }),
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
    normalizedPushUrls.length === 1 && normalizedPushUrls[0] === expectedRepo;
  const fetchEndpointMatches = normalizedFetch === expectedRepo;

  if (!pushEndpointMatches || !fetchEndpointMatches) {
    log.warn(
      {
        runId,
        attemptId,
        remote,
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

  return { originUrl, expectedRepo, repositoryDigest };
}

export async function verifyLocalWorktreeAndFastForward(args: {
  runId: string;
  parentRepoPath: string;
  worktreePath: string;
  branch: string;
  remote: string;
  remoteBranch: string;
  witness: BranchContinuationWitnessV1;
  reviewedSource: PromoteRunInput["reviewedSource"];
  reviewedContinuationReceipt:
    | BranchDeliveryContinuationReceiptV1
    | null
    | undefined;
}) {
  const {
    runId,
    parentRepoPath,
    worktreePath,
    branch,
    remote,
    remoteBranch,
    witness,
    reviewedSource,
    reviewedContinuationReceipt,
  } = args;
  const [porcelain, checkedOutBranch, candidate, diffStat] = await Promise.all([
    statusPorcelain({ worktreePath }),
    currentBranchName(worktreePath),
    headCommit({ worktreePath }),
    deliveryHistoryStats({
      worktreePath,
      baseRef: witness.preparation.commitSha,
      branch,
    }),
  ]);

  if (porcelain.trim()) {
    throw new MaisterError(
      "PRECONDITION",
      `run ${runId} has uncommitted changes; commit them before updating ${remote}/${remoteBranch}`,
      { details: { reason: "dirty_worktree" } },
    );
  }

  if (checkedOutBranch !== branch) {
    throw new MaisterError(
      "PRECONDITION",
      "The worktree does not have its allocated Run branch checked out",
      { details: { reason: "workspace_git_identity_invalid" } },
    );
  }

  const reviewed = localContinuationReviewSource(
    candidate,
    witness,
    reviewedContinuationReceipt,
  );

  if (
    reviewedSource?.head !== reviewed.head ||
    reviewedSource.fingerprint !== reviewed.fingerprint
  ) {
    throw new MaisterError(
      "CONFLICT",
      "The reviewed source changed. Review the current commit before updating.",
      { details: { reason: "review_source_changed" } },
    );
  }

  // Fetch origin so ancestry and target tip are verified against live refs.
  await fetchRemote({ projectRepoPath: parentRepoPath, name: remote });

  // Strict fast-forward ancestry over expectedPriorHead (never rewrite history).
  const isFf = await isCommitAncestor({
    projectRepoPath: parentRepoPath,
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

  return { candidate, diffStat };
}

export async function evaluateContinuationReconcileState(args: {
  parentRepoPath: string;
  remote: string;
  remoteBranch: string;
  repositoryDigest: string;
  expectedRepo: string;
  candidate: string;
  attemptId: string;
  workspacePromotionAttemptId: string | null;
  previous: BranchDeliveryContinuationReceiptV1 | null | undefined;
  witness: BranchContinuationWitnessV1;
  persistReceipt: (
    receipt: BranchDeliveryContinuationReceiptV1,
    error: string | null,
  ) => Promise<void>;
}): Promise<{ reconcileOnly: boolean }> {
  const {
    parentRepoPath,
    remote,
    remoteBranch,
    repositoryDigest,
    expectedRepo,
    candidate,
    attemptId,
    workspacePromotionAttemptId,
    previous,
    witness,
    persistReceipt,
  } = args;

  // Check the previous receipt before overwriting it. A lost provider reply
  // may leave a completed push whose only remaining effect is PR verification.
  const preRemoteHead = await remoteBranchHead({
    projectRepoPath: parentRepoPath,
    remote,
    branch: remoteBranch,
    repositoryDigest,
  });

  if (!preRemoteHead) {
    throw new MaisterError(
      "CONFLICT",
      `Existing remote branch ${remote}/${remoteBranch} no longer exists (create-on-miss is forbidden)`,
      { details: { reason: "target_ref_missing" } },
    );
  }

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
      previous.promotionAttemptId !== workspacePromotionAttemptId ||
      previous.predecessorRunId !== witness.predecessor.runId ||
      previous.canonicalRepository !== expectedRepo ||
      previous.remote !== remote ||
      previous.remoteBranch !== remoteBranch ||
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
      promotionAttemptId: attemptId,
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
      `Remote branch ${remote}/${remoteBranch} moved past expected head ${witness.published.expectedPriorHead.slice(0, 12)}`,
      {
        details: {
          reason: "target_ref_changed",
          expectedPriorHead: witness.published.expectedPriorHead,
          observedHead: preRemoteHead,
        },
      },
    );
  }

  return { reconcileOnly };
}

export async function verifyPostPushRemoteHead(args: {
  runId: string;
  attemptId: string;
  parentRepoPath: string;
  remote: string;
  remoteBranch: string;
  repositoryDigest: string;
  candidate: string;
  witness: BranchContinuationWitnessV1;
  initialPushError: unknown;
  persistReceipt: (
    receipt: BranchDeliveryContinuationReceiptV1,
    error: string | null,
  ) => Promise<void>;
}): Promise<string> {
  const {
    runId,
    attemptId,
    parentRepoPath,
    remote,
    remoteBranch,
    repositoryDigest,
    candidate,
    witness,
    persistReceipt,
  } = args;
  let pushError = args.initialPushError;

  // Re-read remote head after push attempt (also reconciles lost reply or competing advance).
  const postRemoteHead = await remoteBranchHead({
    projectRepoPath: parentRepoPath,
    remote,
    branch: remoteBranch,
    repositoryDigest,
  }).catch((readErr) => {
    // A matching commit in a substituted repository proves nothing about
    // the original push. Keep the receipt retryable at its pinned identity.
    if (
      isMaisterError(readErr) &&
      readErr.details?.reason === "repository_identity_mismatch"
    ) {
      pushError = readErr;
    }
    log.error(
      {
        runId,
        attemptId,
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
        promotionAttemptId: attemptId,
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
          attemptId,
          expectedPriorHead: witness.published.expectedPriorHead,
          observedHead: postRemoteHead,
        },
        "existing-branch continuation hit competing remote advance",
      );
      throw new MaisterError(
        "CONFLICT",
        `Remote branch ${remote}/${remoteBranch} was updated concurrently to ${postRemoteHead.slice(0, 12)}; review the conflict without rewriting history`,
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
      promotionAttemptId: attemptId,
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
        attemptId,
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
      promotionAttemptId: attemptId,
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
        attemptId,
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

  return postRemoteHead;
}
