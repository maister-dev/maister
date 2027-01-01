import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { PublishedTarget } from "@/lib/workbench-git/publication";
import type {
  FlowClaim,
  PromoteRunContext,
  PromoteRunInput,
  PromoteRunResult,
  WorkspaceDelivery,
} from "./types";

import { and, eq } from "drizzle-orm";

import {
  authorizePromotionEffect,
  loadProject,
  markPromotionFailed,
  rejectFreshBranchPromotion,
  assertDedicatedPublicBranch,
  publicBranchForPromotion,
} from "./queries";
import { log, syncActorForPromotion } from "./types";

import { workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { getCommand } from "@/lib/execution-host/commands";
import { requireLegacyWorkspacePaths } from "@/lib/execution-host/legacy-workspace";
import { RetainedWorkspacePublishSchema } from "@/lib/execution-host/workspace-prepare-schema";
import { commitsFromSnapshot } from "@/lib/runs/execution-policy";
import { syncRunTarget } from "@/lib/runs/sync-target";
import {
  createFreshPublication,
  defaultPublicationRemote,
  requiresNewPublication,
  updateCorrectionPublication,
  verifyPublishedSource,
} from "@/lib/workbench-git/publication";
import {
  deliveryHistoryStats,
  listRemotes,
  promoteLocalMerge,
  promoteRebaseMerge,
  pushBranch,
  remoteBranchHead,
  resolveBaseCommit,
  squashRunBranch,
  statusPorcelain,
} from "@/lib/worktree";
import { GitPushRejectedError } from "@/lib/worktree/remotes";
import { readWorktreeProvenanceForPromotion } from "@/lib/worktree-provenance";

// Whether the run's commit policy collapses base..HEAD pre-promotion (C2). This
// is the RETRY-STABLE force-push signal for PR mode: it derives from the
// IMMUTABLE execution-policy snapshot, NOT from a per-attempt squash result. A
// transient push failure leaves the local branch already rewritten and the claim
// retryable; on the reclaim the squash is a no-op (≤1 commit), so a result-based
// force decision would drop to a non-forced push and hit a non-fast-forward
// against the un-updated remote. The policy predicate keeps the reclaim forcing.
export function squashesRunHistory(claim: FlowClaim): boolean {
  if (claim.branchContinuation) return false;
  if (claim.run.runKind !== "flow" || !claim.baseCommit) return false;
  const commitPolicy = commitsFromSnapshot(claim.run.executionPolicy);

  return (
    commitPolicy === "squash_rework" || commitPolicy === "squash_on_promote"
  );
}

// C2 (execution-policy commits): collapse the run branch's history (base..HEAD)
// into one commit pre-promotion for flow runs whose policy is squash_rework /
// squash_on_promote. Tree-preserving inside squashRunBranch; any drift/failure
// silently keeps the original history (keep_all). Applies to BOTH merge and PR
// promotions. Idempotent: a no-op (≤1 commit) on a reclaim after a prior attempt
// already squashed. Skipped for keep_all/defer + legacy rows lacking a base
// commit. The PR force-push decision is the policy predicate (squashesRunHistory),
// NOT this op's result, so it survives a transient-push retry.
export async function squashForCommitPolicy(
  claim: FlowClaim,
  runId: string,
  baseCommit: string,
): Promise<void> {
  if (!squashesRunHistory(claim)) return;
  const workspace = requireLegacyWorkspacePaths(claim.workspace);
  const commitPolicy = commitsFromSnapshot(claim.run.executionPolicy);

  try {
    const squash = await squashRunBranch({
      worktreePath: workspace.worktreePath,
      baseCommit,
      message: `maister: run ${runId} (history squashed for promote)`,
    });

    log.info(
      {
        runId,
        commitPolicy,
        squashed: squash.squashed,
        collapsed: squash.collapsed,
        reason: squash.reason,
      },
      "[squash] commit-policy applied pre-promote",
    );
  } catch (err) {
    // Squash is best-effort; never let it fail the promote (keep_all).
    log.error(
      { runId, commitPolicy, err: (err as Error).message },
      "[squash] threw — promoting original history (keep_all)",
    );
  }
}

export async function promotionProvenance(args: {
  expectedRunId: string;
  worktreePath: string;
}): Promise<{ runId: string; task?: string; flow?: string } | null> {
  const metadata = await readWorktreeProvenanceForPromotion(args.worktreePath);

  if (metadata === null) {
    log.info(
      { runId: args.expectedRunId, worktreePath: args.worktreePath },
      "[FIX:legacy-provenance] promoting legacy worktree without trailer recovery",
    );

    return null;
  }

  if (metadata.runId !== args.expectedRunId) {
    throw new MaisterError(
      "PRECONDITION",
      `managed provenance Run ID conflicts with promotion root: expected ${args.expectedRunId}`,
    );
  }

  return metadata;
}

export async function promoteMergeSideEffect(args: {
  mode: "local_merge" | "rebase_merge";
  projectRepoPath: string;
  sourceBranch: string;
  sourceWorktreePath: string;
  targetBranch: string;
  provenance?: { runId: string; task?: string; flow?: string };
  expected?: { head: string; base: string; runId: string; attemptId: string };
}): Promise<string> {
  if (args.mode === "rebase_merge") {
    return promoteRebaseMerge({
      projectRepoPath: args.projectRepoPath,
      sourceBranch: args.sourceBranch,
      targetBranch: args.targetBranch,
      worktreePath: args.sourceWorktreePath,
    });
  }

  return promoteLocalMerge({
    projectRepoPath: args.projectRepoPath,
    sourceBranch: args.sourceBranch,
    targetBranch: args.targetBranch,
    provenance: args.provenance,
    ...(args.expected ? { expected: args.expected } : {}),
  });
}

export async function captureFinalDeliveryStat(args: {
  projectRepoPath: string;
  targetBefore: string;
  targetBranch: string;
}): Promise<{ files: number; additions: number; deletions: number }> {
  return await deliveryHistoryStats({
    worktreePath: args.projectRepoPath,
    baseRef: args.targetBefore,
    branch: args.targetBranch,
  });
}

export async function maybePushTargetBranch(args: {
  db: ExecutionDb;
  claim: FlowClaim;
  commit: string;
  ctx: PromoteRunContext;
}): Promise<void> {
  if (args.claim.policy.push !== "on_success") return;

  const workspace = requireLegacyWorkspacePaths(args.claim.workspace);

  try {
    await authorizePromotionEffect(args.db, args.claim, args.ctx);
    await pushBranch({
      projectRepoPath: workspace.parentRepoPath,
      remote: "origin",
      branch: args.claim.resolvedTarget,
    });
    log.info(
      {
        runId: args.claim.run.id,
        projectId: args.claim.run.projectId,
        mode: args.claim.resolvedMode,
        targetBranch: args.claim.resolvedTarget,
        commit: args.commit,
      },
      "flow run target branch pushed after promotion",
    );
  } catch (err) {
    await markPromotionFailed(
      args.db,
      args.claim.workspace.id,
      args.claim.attemptId,
    );
    log.warn(
      {
        runId: args.claim.run.id,
        projectId: args.claim.run.projectId,
        mode: args.claim.resolvedMode,
        targetBranch: args.claim.resolvedTarget,
        command: `git push origin ${args.claim.resolvedTarget}`,
        parentRepoPath: workspace.parentRepoPath,
        err: (err as Error).message,
      },
      "flow run promotion degraded to manual after push failure",
    );
    throw err;
  }
}

export async function delegateRebaseConflictToSync(args: {
  db: ExecutionDb;
  runId: string;
  claim: FlowClaim;
  input: PromoteRunInput;
  ctx: PromoteRunContext;
  conflictError: unknown;
  addressedCommandId?: string;
}): Promise<PromoteRunResult> {
  const { db, runId, claim, input, ctx, conflictError, addressedCommandId } =
    args;

  if (addressedCommandId) {
    const command = await getCommand(db, addressedCommandId);
    const pinned = RetainedWorkspacePublishSchema.parse(
      command?.payload,
    ).expected;

    if (!pinned.priorTarget) throw conflictError;

    const result = await syncRunTarget({
      db,
      runId,
      strategy: "rebase",
      agent: true,
      push: false,
      actor: syncActorForPromotion(ctx, input),
      autoFinalize: input.autoFinalize,
      approvedPromotion: {
        head: pinned.head,
        targetBranch: claim.resolvedTarget,
        targetSha: pinned.priorTarget,
      },
    });

    if (result.outcome !== "agent_launched") throw conflictError;

    return {
      ok: true,
      mode: "ai_rebase_merge",
      pullRequestUrl: null,
      resolverLaunched: true,
    };
  }

  // ADR-141: an `ai_rebase_merge` rebase conflict no longer dead-ends at a
  // `merge_conflict` assignment. RELEASE the promotion claim (it is NEVER held
  // across the resolver — no new promotion crash window), then delegate to the
  // sync-resolver core, which re-rebases and launches the AI resolver under the
  // SYNC lifecycle claim.
  await markPromotionFailed(db, claim.workspace.id, claim.attemptId);

  const sync = await syncRunTarget({
    runId,
    strategy: "rebase",
    agent: true,
    push: false,
    autoFinalize: input.autoFinalize ?? false,
    actor: syncActorForPromotion(ctx, input),
    // Pass the INJECTED db through — omitting it silently fell back to
    // getDb(), so the delegation escaped the caller's (and every test's) seam.
    db,
  });

  if (sync.outcome !== "agent_launched") {
    log.warn(
      { runId, attemptId: claim.attemptId, syncOutcome: sync.outcome },
      "ai_rebase_merge delegation launched no resolver — promotion not deferred",
    );
    throw conflictError;
  }

  log.info(
    { runId, attemptId: claim.attemptId, syncOutcome: sync.outcome },
    "ai_rebase_merge conflict delegated to AI sync resolver",
  );

  return {
    ok: true,
    mode: "ai_rebase_merge",
    pullRequestUrl: null,
    resolverLaunched: true,
  };
}

function verifiedCorrectionPublication(claim: FlowClaim) {
  const { workspace } = claim;
  const delivery = workspace.branchDelivery;
  const source = delivery?.publishedSource;

  return claim.run.executionWitness?.predecessorHandoff && !delivery?.pendingCreation &&
      source && source.remote === workspace.publishedRemote && source.branch === workspace.publishedBranch
    ? source
    : null;
}

export async function branchDeliveryTarget(
  db: ExecutionDb,
  claim: FlowClaim,
): Promise<PublishedTarget> {
  const workspace = requireLegacyWorkspacePaths(claim.workspace);
  // Read back a pending create at the exact reviewed destination, even if
  // an earlier promotion retained a different target. The create-only path
  // still requires the original receipt and a matching remote head.
  const correction = claim.run.executionWitness?.predecessorHandoff
    ? workspace.branchDelivery?.pendingCreation ?? verifiedCorrectionPublication(claim)
    : null;
  const pinned = correction
    ? { remote: correction.remote, remoteBranch: correction.branch }
    : workspace.branchDelivery?.target;

  const project = await loadProject(db, claim.run.projectId);
  const remote =
    pinned?.remote ??
    workspace.publishedRemote ??
    defaultPublicationRemote(
      await listRemotes({ projectRepoPath: workspace.parentRepoPath }),
    );

  if (!remote) {
    throw new MaisterError(
      "PRECONDITION",
      "configure a Git remote to publish this run",
    );
  }

  const remoteBranch =
    pinned?.remoteBranch ??
    (await publicBranchForPromotion(db, claim, project, remote));

  assertDedicatedPublicBranch(remoteBranch, project?.mainBranch, workspace.baseBranch, claim.resolvedTarget);

  return { remote, remoteBranch };
}

export async function publishWorkspaceDelivery(args: {
  runId: string;
  db: ExecutionDb;
  claim: FlowClaim;
  ctx: PromoteRunContext;
}): Promise<WorkspaceDelivery> {
  const { db, claim, runId, ctx } = args;
  const workspace = requireLegacyWorkspacePaths(claim.workspace);
  let target = workspace.branchDelivery?.target ?? null;

  try {
    const publication = await branchDeliveryTarget(db, claim);
    const [porcelain, commit, diffStat] = await Promise.all([
      statusPorcelain({ worktreePath: workspace.worktreePath }),
      resolveBaseCommit({
        projectRepoPath: workspace.parentRepoPath,
        baseRef: `refs/heads/${workspace.branch}`,
      }),
      deliveryHistoryStats({
        worktreePath: workspace.worktreePath,
        baseRef:
          workspace.baseCommit ?? workspace.baseBranch ?? claim.resolvedTarget,
        branch: workspace.branch,
      }),
    ]);

    if (porcelain.trim()) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} has uncommitted changes; commit them in the Git panel before retrying delivery`,
        { details: { reason: "dirty_worktree" } },
      );
    }

    // Persist the destination before the external write. A crash can happen
    // after Git updates the remote but before it records the local upstream.
    const [saved] = await db
      .update(workspaces)
      .set({
        branchDelivery: { ...workspace.branchDelivery, target: publication, error: null },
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

    if (!saved) {
      throw new MaisterError(
        "CONFLICT",
        "branch delivery claim was superseded",
      );
    }
    target = publication;

    // Revalidate live authority immediately before the external Git push
    // (ADR-255 EDGE-DAD-02: concurrent cancel/hold/revocation must halt before effect).
    const { remote, remoteBranch } = publication;
    const projectRepoPath = workspace.parentRepoPath;

    if (requiresNewPublication(claim.run, workspace, remote, remoteBranch)) {
      await createFreshPublication({
        database: db, workspaceId: workspace.id,
        fence: { kind: "promotion", attemptId: claim.attemptId },
        projectRepoPath, remote, branch: remoteBranch, localBranch: workspace.branch, head: commit,
        observedHead: await remoteBranchHead({ projectRepoPath, remote, branch: remoteBranch }),
        authorize: () => authorizePromotionEffect(db, claim, ctx),
        push: pushBranch,
      });
    } else if (claim.run.executionWitness?.predecessorHandoff) {
      const source = await updateCorrectionPublication({
        database: db, workspaceId: workspace.id,
        fence: { kind: "promotion", attemptId: claim.attemptId },
        projectRepoPath, remote, branch: remoteBranch, localBranch: workspace.branch,
        head: commit, prior: verifiedCorrectionPublication(claim) ?? undefined,
        authorize: () => authorizePromotionEffect(db, claim, ctx), push: pushBranch,
      });

      return { commit, diffStat, publication: { ...publication, source } };
    } else {
      await authorizePromotionEffect(db, claim, ctx);
      await pushBranch({ projectRepoPath, remote, branch: workspace.branch, remoteBranch, setUpstream: true });
    }

    const source = await verifyPublishedSource(
      workspace.parentRepoPath, publication.remote, publication.remoteBranch, commit,
    );
    return { commit, diffStat, publication: { ...publication, source } };
  } catch (error) {
    if (target && error instanceof GitPushRejectedError &&
        requiresNewPublication(claim.run, workspace, target.remote, target.remoteBranch))
      return rejectFreshBranchPromotion(db, claim, error);

    const message = isMaisterError(error)
      ? error.message
      : "Branch delivery failed";

    const occupied = isMaisterError(error) && error.details?.reason === "fresh_branch_required" &&
      !workspace.branchDelivery?.pendingCreation;

    await markPromotionFailed(db, workspace.id, claim.attemptId, {
      target: occupied ? null : target,
      error: message,
    });
    throw error;
  }
}
