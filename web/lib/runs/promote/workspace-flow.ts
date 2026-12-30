import "server-only";

import type { Project, Run, Workspace } from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { BranchDeliveryContinuationReceiptV1 } from "@/lib/workbench-git/branch-continuation";
import type {
  DiffStat,
  FlowClaim,
  PromoteRunContext,
  PromoteRunInput,
  PromoteRunResult,
  PromotionRun,
  WorkspaceDelivery,
} from "./types";

import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import {
  inspectAddressedPromotion,
  publishAddressedDelivery,
  reserveAddressedPromotion,
  type AddressedInspection,
  verifiedAddressedContinuation,
} from "./addressed";
import {
  captureFinalDeliveryStat,
  delegateRebaseConflictToSync,
  maybePushTargetBranch,
  promoteMergeSideEffect,
  promotionProvenance,
  publishWorkspaceDelivery,
  squashForCommitPolicy,
  squashesRunHistory,
} from "./merge-delivery";
import {
  finalizeMergedRecordedPullRequest,
  finalizePullRequest,
  promotePullRequestSideEffect,
} from "./pull-request";
import {
  executeLocalBranchContinuationUpdate,
  preserveBranchDeliveryWithWitness,
  resolveConfirmedBranchContinuation,
} from "./branch-continuation-claim";
import {
  assertAgentTaskPromotionResultReady,
  authorizePromotionEffect,
  createMergeConflictAssignment,
  loadProject,
  loadPromotionWorkspaceForUpdate,
  loadRun,
  loadRunForUpdate,
  markPromotionFailed,
  recordPromotionArtifact,
  resolvePromotionPolicy,
  resolvePromotionTarget,
} from "./queries";
import {
  assertSharedTreeClaimEligible,
  emitSettledRunEvents,
  isSharedWorktreeRun,
  revalidateSharedTreeForFinalize,
  settlePromotedRuns,
} from "./shared-tree";
import {
  assertNoLiveWorkbenchClaim,
  canReclaim,
  enginePromotion,
  isHumanPromotion,
  isUnattendedPromotion,
  log,
  resolvePromotionOwnerUserId,
} from "./types";

import { resolveAutoPromotionConfig } from "@/lib/auto-promotion/config";
import { observeCompletionCandidate } from "@/lib/auto-promotion/completion-readers";
import { recordAutonomousDecision } from "@/lib/auto-promotion/decisions";
import {
  evaluatePromotionClaim,
  readRetainedMergeClaim,
} from "@/lib/auto-promotion/promotion-claim";
import { assertNativeProjectPublication } from "@/lib/brain/knowledge-project-publication";
import { workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isLaunchedLineageRun } from "@/lib/evaluations/membership";
import { requireLegacyWorkspacePaths } from "@/lib/execution-host/legacy-workspace";
import { assertEvidenceReady } from "@/lib/flows/graph/evidence-readiness";
import { gcAgeDays } from "@/lib/instance-config";
import {
  effectivePromotionModeFromPolicy,
  legacyPromotionModeFromStrategy,
} from "@/lib/runs/delivery-policy";
import { recordPublished } from "@/lib/workbench-git/publication";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import {
  deliveryCommitStats,
  findEvidenceBoundMerge,
  findTargetMergeByRunId,
  resolveBaseCommit,
  resolveBaseRef,
} from "@/lib/worktree";

async function observeAutonomousCandidate(
  db: ExecutionDb,
  run: PromotionRun,
  workspace: Workspace,
  hosts?: Pick<ExecutionHosts, "forAssignment">,
) {
  try {
    return await observeCompletionCandidate(db, run, workspace, hosts);
  } catch (error: unknown) {
    if (!isMaisterError(error)) throw error;
    log.warn(
      { runId: run.id, code: error.code },
      "autonomous promotion candidate unavailable",
    );

    return null;
  }
}

type LocalFlowClaim = FlowClaim & {
  reviewedContinuationReceipt?: BranchDeliveryContinuationReceiptV1 | null;
};

type ClaimTxDecision =
  LocalFlowClaim | AddressedInspection | { replay: FlowClaim } | null;

async function claimWorkspacePromotion(args: {
  runId: string;
  input: PromoteRunInput;
  ctx: PromoteRunContext;
  db: ExecutionDb;
  request: PromoteRunContext[typeof enginePromotion];
  candidateWorkspace: Workspace | undefined;
  retained: Awaited<ReturnType<typeof readRetainedMergeClaim>>;
  witnessedMerge: string | null;
  observed: Awaited<ReturnType<typeof observeAutonomousCandidate>>;
}): Promise<ClaimTxDecision> {
  const {
    runId,
    input,
    ctx,
    db,
    request,
    candidateWorkspace,
    retained,
    witnessedMerge,
    observed,
  } = args;

  return db.transaction(async (tx): Promise<ClaimTxDecision> => {
    // Canonical lock order (workspaces -> runs): matches finalizeWorkspaceDelivery,
    // finalizePullRequest, workbench-lifecycle/claims, sync-target, and
    // cancellation/hold routes so concurrent cancel/hold + promote/finalize never
    // trigger a PostgreSQL 40P01 AB-BA deadlock (R02 / EDGE-DAD-02).
    const observedRun = await loadRun(tx, runId);
    const retainedWorkspace = await loadPromotionWorkspaceForUpdate(
      tx,
      observedRun,
    );

    if (retainedWorkspace.ownershipKind === "host_owned")
      return inspectAddressedPromotion(
        tx,
        observedRun,
        retainedWorkspace,
        input,
        ctx,
      );

    // Lock the run row after its workspace (including shared-worktree children)
    // so cancellation/hold routes and promotion claim serialize cleanly.
    const liveRun = await loadRunForUpdate(tx, runId);
    const workspace = requireLegacyWorkspacePaths(retainedWorkspace);

    if (liveRun.status !== "Review") {
      // A competing promotion can settle between observation and row lock.
      throw new MaisterError(
        observedRun.status === "Review" ? "CONFLICT" : "PRECONDITION",
        `${liveRun.runKind} run must be Review before promotion: ${liveRun.status}`,
      );
    }

    await ctx.authorize(liveRun.projectId, tx);
    if (input.freshBranchName !== undefined)
      throw new MaisterError("PRECONDITION", "Choose a local public branch in the Git panel");
    await assertNativeProjectPublication(() => tx, liveRun);
    assertNoLiveWorkbenchClaim(workspace);

    if (!canReclaim(workspace)) {
      throw new MaisterError(
        "CONFLICT",
        "promotion already in progress for this run",
      );
    }

    const run = liveRun;

    const recovery =
      witnessedMerge &&
      retained &&
      workspace.id === candidateWorkspace?.id &&
      workspace.targetBranch === candidateWorkspace.targetBranch &&
      workspace.promotionAttemptId === retained.attemptId &&
      liveRun.reviewEnteredAt?.toISOString() ===
        retained.authorization.reviewEpoch
        ? { commit: witnessedMerge, effectAttemptId: retained.effectAttemptId }
        : null;
    const authorization =
      recovery && retained
        ? retained.authorization
        : request
          ? await evaluatePromotionClaim(tx, liveRun, workspace, observed)
          : null;

    if (request && !authorization) return null;

    // ADR-126 & ADR-255 (P7/DAD-08): enforce promotionHold on EVERY unattended lane.
    if (isUnattendedPromotion(input) && liveRun.promotionHold) {
      throw new MaisterError(
        "CONFLICT",
        input.attribution?.source === "auto_promotion"
          ? "auto-promotion superseded — a promotion hold was set"
          : "automatic delivery blocked — a promotion hold is active",
        {
          details:
            input.attribution?.source === "auto_promotion"
              ? { autoPromotionSuperseded: "held" }
              : { reason: "promotion_hold_active" },
        },
      );
    }

    // ADR-126: auto-promotion-only supersede gate.
    if (input.attribution?.source === "auto_promotion") {
      const resolved = resolveAutoPromotionConfig(
        (await loadProject(tx, run.projectId)) ?? { id: run.projectId },
      );

      if (resolved.source === "invalid" || !resolved.config.enabled) {
        throw new MaisterError(
          "CONFLICT",
          "auto-promotion superseded — project lane config disabled",
          { details: { autoPromotionSuperseded: "disabled" } },
        );
      }
    }

    await assertSharedTreeClaimEligible(tx, run, ctx);

    // Always load project so mandatory deliveryPolicyRestrictions are enforced
    // even when snapshot or target overrides are already populated (ADR-255 DAD-07).
    const project = await loadProject(tx, run.projectId);

    const policy = resolvePromotionPolicy({
      input,
      run: liveRun,
      workspace,
      project,
    });
    const resolvedTarget = policy.targetBranch ?? null;

    if (!resolvedTarget) {
      throw new MaisterError(
        "PRECONDITION",
        "legacy run lacks branch metadata — relaunch to promote",
      );
    }

    const resolvedMode = effectivePromotionModeFromPolicy(policy);
    const branchContinuationResolved = resolveConfirmedBranchContinuation({
      workspace,
      project,
      policy,
      input,
      ctx,
    });
    const branchContinuation = branchContinuationResolved?.witness ?? null;

    if (
      resolvedMode === "publish_branch" &&
      !branchContinuation &&
      (run.deliveryPolicySnapshot?.strategy !== "publish_branch" || !run.taskId)
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "branch delivery must be selected when launching a task run",
      );
    }

    const promotionMode =
      resolvedMode === "publish_branch"
        ? resolvedMode
        : legacyPromotionModeFromStrategy(resolvedMode);

    if (
      resolvedMode === "publish_branch" &&
      input.autoOnReady &&
      ctx.actor?.kind === "system" &&
      policy.trigger !== "auto_on_ready"
    ) {
      throw new MaisterError(
        "CONFLICT",
        "automatic branch delivery was canceled",
      );
    }

    const directAgentAutoPublicationAllowed =
      input.autoOnReady === true &&
      input.attribution?.source !== "auto_promotion" &&
      (resolvedMode === "publish_branch" || resolvedMode === "pull_request") &&
      liveRun.deliveryPolicySnapshot?.strategy === resolvedMode &&
      liveRun.deliveryPolicySnapshot?.trigger === "auto_on_ready" &&
      policy.trigger === "auto_on_ready";

    // ADR-100/102: the orchestrator and as-plan consumer settle delegated
    // children locally. This authority never covers primary task delivery.
    const delegatedLocalMerge =
      liveRun.parentRunId !== null &&
      liveRun.executionRole !== "primary" &&
      liveRun.resultContract?.kind !== "agent_task" &&
      !isHumanPromotion(ctx) &&
      input.mode === "local_merge" &&
      resolvedMode === "merge" &&
      policy.push === "never";

    if (
      (liveRun.resultContract?.kind === "agent_task" ||
        liveRun.runKind === "agent") &&
      (input.attribution?.source === "auto_promotion" ||
        (isUnattendedPromotion(input) &&
          !directAgentAutoPublicationAllowed &&
          !delegatedLocalMerge))
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "assigned agent runs require manual promotion for merge strategies",
        { details: { reason: "delivery_policy_inconsistent" } },
      );
    }

    await assertAgentTaskPromotionResultReady(tx, liveRun);

    if (
      !recovery &&
      (run.runKind === "flow" ||
        run.executionRole === "primary" ||
        resolvedMode === "publish_branch")
    ) {
      const readiness = await assertEvidenceReady(runId, "review", tx);

      log.debug(
        {
          runId,
          ready: readiness.ready,
          reasons: readiness.reasons,
        },
        "promote readiness verdict",
      );

      if (!readiness.ready) {
        throw new MaisterError(
          "PRECONDITION",
          `promotion blocked — evidence not ready: ${readiness.reasons.join("; ")}`,
        );
      }
    }

    if (!branchContinuation && resolvedMode !== "publish_branch") {
      if (!input.autoOnReady && !input.reviewedTargetCommit) {
        throw new MaisterError(
          "PRECONDITION",
          "reviewedTargetCommit is required",
        );
      }

      const liveTip = await resolvePromotionTarget({
        projectRepoPath: workspace.parentRepoPath,
        targetBranch: resolvedTarget,
      });

      if (
        !input.autoOnReady &&
        !input.allowTargetDrift &&
        liveTip !== input.reviewedTargetCommit
      ) {
        log.debug(
          {
            runId,
            resolvedTarget,
            liveTip,
            reviewedTargetCommit: input.reviewedTargetCommit,
          },
          "promote target-drift refusal",
        );
        throw new MaisterError(
          "PRECONDITION",
          "target advanced since review — re-review or override",
          { details: { reason: "target_drift" } },
        );
      }
    }

    const previousReceipt = workspace.branchDelivery?.continuationReceipt;
    // Only reuse a completed worker's token. A stale in-flight writer must
    // remain fenced out by a new attempt, even when we can verify its push.
    const retryAttempt =
      branchContinuation &&
      workspace.promotionState === "failed" &&
      previousReceipt?.commandId === null &&
      previousReceipt.promotionAttemptId === workspace.promotionAttemptId &&
      (previousReceipt.state === "pushed_unverified_pr" ||
        previousReceipt.state === "indeterminate")
        ? previousReceipt.promotionAttemptId
        : null;
    const attemptId = retryAttempt ?? randomUUID();
    const claimedAt = new Date();
    const reclaimedStale = workspace.promotionState === "claiming";

    if (reclaimedStale && branchContinuation) {
      log.warn(
        {
          runId,
          workspaceId: workspace.id,
          priorAttemptId: workspace.promotionAttemptId,
          attemptId,
        },
        "reclaiming stale existing-branch continuation lease",
      );
    }

    const initialBranchDelivery = branchContinuation
      ? preserveBranchDeliveryWithWitness(workspace.branchDelivery, {
          target: {
            remote: branchContinuation.published.remote,
            remoteBranch: branchContinuation.published.branch,
          },
          error: null,
          continuationWitness: branchContinuation,
          // Fence the old worker and transfer its recoverable local receipt
          // in the same write. A failed fetch must not orphan a landed push.
          ...(previousReceipt?.commandId === null &&
            previousReceipt.promotionAttemptId === workspace.promotionAttemptId
            ? { continuationReceipt: { ...previousReceipt, promotionAttemptId: attemptId } }
            : {}),
        })
      : undefined;

    const promotionOwnerUserId = resolvePromotionOwnerUserId(ctx);
    const updatedWorkspace: typeof workspace = {
      ...workspace,
      promotionState: "claiming",
      promotionAttemptId: attemptId,
      promotionClaimedAt: claimedAt,
      promotionOwnerUserId,
      promotionMode,
      targetBranch: resolvedTarget,
      ...(initialBranchDelivery
        ? { branchDelivery: initialBranchDelivery }
        : {}),
    };

    await tx
      .update(workspaces)
      .set({
        promotionState: updatedWorkspace.promotionState,
        promotionAttemptId: updatedWorkspace.promotionAttemptId,
        promotionClaimedAt: updatedWorkspace.promotionClaimedAt,
        promotionOwnerUserId: updatedWorkspace.promotionOwnerUserId,
        promotionMode: updatedWorkspace.promotionMode,
        targetBranch: updatedWorkspace.targetBranch,
        ...(initialBranchDelivery
          ? { branchDelivery: initialBranchDelivery }
          : {}),
      })
      .where(eq(workspaces.id, workspace.id));

    if (authorization)
      await recordAutonomousDecision(tx, {
        projectId: authorization.projectId,
        runId,
        action: authorization.mergedPr ? "finalize_pr" : "promote",
        phase: "claimed",
        reason: recovery ? "reconcile_effect" : "evidence_gated",
        projectRevision: authorization.projectRevision,
        platformRevision: authorization.platformRevision,
        witness: {
          ...authorization,
          attemptId,
          ...(recovery ? { effectAttemptId: recovery.effectAttemptId } : {}),
        },
      });

    log.debug(
      { runId, attemptId, resolvedMode, resolvedTarget, policy },
      "promote claim minted",
    );

    return {
      attemptId,
      run,
      workspace: updatedWorkspace,
      resolvedMode,
      responseMode:
        resolvedMode === "publish_branch"
          ? resolvedMode
          : (input.mode ?? resolvedMode),
      promotionMode,
      resolvedTarget,
      policy,
      effectiveTrigger: input.autoOnReady ? "auto_on_ready" : policy.trigger,
      baseCommit: workspace.baseCommit ?? null,
      autonomous: authorization,
      recovery,
      ...(branchContinuation
        ? {
            branchContinuation,
            reviewedContinuationReceipt: previousReceipt ?? null,
          }
        : {}),
    };
  });
}

async function executeWorkspaceMergeSideEffect(args: {
  runId: string;
  input: PromoteRunInput;
  ctx: PromoteRunContext;
  db: ExecutionDb;
  claim: FlowClaim;
  request: PromoteRunContext[typeof enginePromotion];
}): Promise<
  | { kind: "deferred"; result: PromoteRunResult }
  | { kind: "merged"; commit: string; diffStat: DiffStat }
> {
  const { runId, input, ctx, db, claim, request } = args;
  const workspace = requireLegacyWorkspacePaths(claim.workspace);

  let commit: string;
  const targetBefore = await resolveBaseCommit({
    projectRepoPath: workspace.parentRepoPath,
    baseRef: claim.resolvedTarget,
  });
  let diffStat: DiffStat;

  try {
    if (!claim.autonomous && squashesRunHistory(claim)) {
      const base = await resolveBaseRef({
        worktreePath: workspace.worktreePath,
        branch: "HEAD",
        mainBranch: targetBefore,
      });

      await squashForCommitPolicy(claim, runId, base);
    }

    const mergeMode =
      claim.promotionMode === "rebase_merge" ? "rebase_merge" : "local_merge";

    const provenance = claim.recovery
      ? null
      : await promotionProvenance({
          expectedRunId: workspace.runId,
          worktreePath: workspace.worktreePath,
        });

    const recoveredCommit =
      claim.recovery && claim.autonomous
        ? await findEvidenceBoundMerge({
            projectRepoPath: workspace.parentRepoPath,
            targetBranch: claim.resolvedTarget,
            runId,
            attemptId: claim.recovery.effectAttemptId,
            head: claim.autonomous.head,
            base: claim.autonomous.base,
          })
        : !claim.autonomous &&
            mergeMode === "local_merge" &&
            provenance !== null
          ? await findTargetMergeByRunId({
              projectRepoPath: workspace.parentRepoPath,
              targetBranch: claim.resolvedTarget,
              runId: provenance.runId,
            })
          : null;

    if (claim.recovery && recoveredCommit !== claim.recovery.commit)
      throw new MaisterError(
        "PRECONDITION",
        "The previously observed delivery is no longer on the target",
        {
          details: { reason: "target_drift" },
        },
      );

    if (!claim.recovery) {
      await assertNativeProjectPublication(() => db, claim.run);
    }

    if (claim.autonomous && !recoveredCommit) {
      const currentCandidate = await observeAutonomousCandidate(
        db,
        claim.run,
        workspace,
        request?.hosts,
      );
      const current = await db.transaction(async (tx) => {
        const ws = await loadPromotionWorkspaceForUpdate(tx, claim.run);
        const run = await loadRunForUpdate(tx, runId);

        if (
          ws.promotionAttemptId !== claim.attemptId ||
          ws.promotionState !== "claiming"
        )
          return null;

        return evaluatePromotionClaim(tx, run, ws, currentCandidate);
      });

      if (
        !current ||
        current.head !== claim.autonomous.head ||
        current.base !== claim.autonomous.base ||
        current.generation !== claim.autonomous.generation ||
        current.reviewEpoch !== claim.autonomous.reviewEpoch
      ) {
        await markPromotionFailed(db, workspace.id, claim.attemptId);
        throw new MaisterError(
          "PRECONDITION",
          "Autonomous promotion evidence changed before delivery",
          {
            details: { reason: "autonomy_evidence_refused" },
          },
        );
      }
    }

    if (!recoveredCommit) {
      try {
        await authorizePromotionEffect(db, claim, ctx);
      } catch (err) {
        await markPromotionFailed(db, workspace.id, claim.attemptId);
        throw err;
      }
    }

    commit =
      recoveredCommit ??
      (await promoteMergeSideEffect({
        mode: mergeMode,
        projectRepoPath: workspace.parentRepoPath,
        sourceBranch: workspace.branch,
        sourceWorktreePath: workspace.worktreePath,
        targetBranch: claim.resolvedTarget,
        provenance: provenance ?? undefined,
        ...(claim.autonomous
          ? {
              expected: {
                ...claim.autonomous,
                runId,
                attemptId: claim.attemptId,
              },
            }
          : {}),
      }));
    if (recoveredCommit) {
      log.info(
        { runId, commit, targetBranch: claim.resolvedTarget },
        "recovered target merge before promotion finalization",
      );
    }

    diffStat = recoveredCommit
      ? await deliveryCommitStats({
          projectRepoPath: workspace.parentRepoPath,
          commit,
        })
      : await captureFinalDeliveryStat({
          projectRepoPath: workspace.parentRepoPath,
          targetBefore,
          targetBranch: claim.resolvedTarget,
        });
  } catch (err) {
    if (isMaisterError(err) && err.code === "CONFLICT") {
      if (claim.resolvedMode === "ai_rebase_merge") {
        const result = await delegateRebaseConflictToSync({
          db,
          runId,
          claim,
          input,
          ctx,
          conflictError: err,
        });

        return { kind: "deferred", result };
      }

      await db.transaction(async (tx) => {
        const ws = await loadPromotionWorkspaceForUpdate(tx, claim.run);

        if (ws.promotionAttemptId !== claim.attemptId) return;

        if (isHumanPromotion(ctx)) {
          await createMergeConflictAssignment({
            db: tx,
            run: claim.run,
            workspace: claim.workspace,
            sessionUser: ctx.sessionUser,
            targetBranch: claim.resolvedTarget,
          });
        }
        await tx
          .update(workspaces)
          .set({ promotionState: "failed" })
          .where(
            and(
              eq(workspaces.id, workspace.id),
              eq(workspaces.promotionAttemptId, claim.attemptId),
            ),
          );
      });
    } else if (isMaisterError(err) && err.code === "PRECONDITION") {
      await markPromotionFailed(db, workspace.id, claim.attemptId);
    }

    throw err;
  }

  // Pushing the target is a FOLLOW-UP to an already-landed merge and owns its
  // degrade-to-manual handling, so it stays OUTSIDE the catch above.
  await maybePushTargetBranch({
    db,
    claim,
    commit,
    ctx,
  });

  return { kind: "merged", commit, diffStat };
}

export async function finalizeWorkspaceDelivery(args: {
  runId: string;
  input: PromoteRunInput;
  ctx: PromoteRunContext;
  db: ExecutionDb;
  claim: FlowClaim;
  delivery: WorkspaceDelivery;
}): Promise<PromoteRunResult> {
  const { runId, input, ctx, db, claim, delivery } = args;
  const { commit, diffStat, publication } = delivery;

  // ---- Finalize tx: assert the attempt token still matches (§3.2 step 3).
  const result = await db.transaction(async (tx) => {
    const ws = await loadPromotionWorkspaceForUpdate(tx, claim.run);
    const current: Run | null = claim.addressedCommand
      ? await loadRunForUpdate(tx, runId)
      : null;

    if (
      current &&
      current.status === "Done" &&
      current.promotedHeadSha === commit &&
      current.executionAssignmentId === claim.run.executionAssignmentId &&
      ws.promotionState === "done" &&
      ws.promotionAttemptId === claim.attemptId
    )
      return {
        ok: true as const,
        mode: claim.responseMode,
        deliveryPolicy: claim.policy,
        commit,
        pullRequestUrl: null,
        prNumber: null,
        ...(publication ? { publication } : {}),
      };

    if (
      current &&
      (current.status !== "Review" ||
        current.executionAssignmentId !== claim.run.executionAssignmentId)
    )
      throw new MaisterError(
        "CONFLICT",
        "The Run changed after its addressed publication was reserved",
      );

    if (
      ws.promotionState !== "claiming" ||
      ws.promotionAttemptId !== claim.attemptId
    ) {
      log.warn(
        {
          runId,
          minted: claim.attemptId,
          observed: ws.promotionAttemptId,
          state: ws.promotionState,
        },
        "promote finalize superseded by a newer attempt",
      );
      throw new MaisterError(
        "CONFLICT",
        "promotion superseded by a newer attempt",
      );
    }

    const now = new Date();
    const scheduledRemovalAt = new Date(
      now.getTime() + gcAgeDays() * 86_400_000,
    );
    const isSharedTree = isSharedWorktreeRun(claim.run);

    if (isSharedTree) {
      const ok = await revalidateSharedTreeForFinalize({
        tx,
        runId,
        claim,
        ctx,
        unsettledLogMessage:
          "shared-tree finalize aborted — a sibling left Review during the merge window",
        failureTerminalLogMessage:
          "shared-tree auto-promote aborted — a sibling reached a failure-terminal status during the merge window",
      });

      if (!ok) return { aborted: true as const };
    }

    const settledChildren = await settlePromotedRuns({
      tx,
      runId,
      claim,
      now,
      includeTargetRunOutsideReview: false,
      rootHeadSha: commit,
      mergeCommitSha: claim.promotionMode === "local_merge" ? commit : null,
      diffStat,
    });

    if (publication) {
      await recordPublished({
        database: tx,
        workspaceId: claim.workspace.id,
        remote: publication.remote,
        branch: publication.remoteBranch,
        source: publication.source,
        at: now,
        fence: { kind: "promotion", attemptId: claim.attemptId },
      });
    }

    await tx
      .update(workspaces)
      .set({
        promotionState: "done",
        branchDelivery: verifiedAddressedContinuation(claim, commit),
        promotedAt: now,
        scheduledRemovalAt,
        // ADR-126 T11: the "auto" glyph datum (null for human/scratch callers).
        promotionLane: input.attribution?.laneClass ?? null,
      })
      .where(
        and(
          eq(workspaces.id, claim.workspace.id),
          eq(workspaces.promotionAttemptId, claim.attemptId),
        ),
      );

    if (claim.autonomous)
      await recordAutonomousDecision(tx, {
        projectId: claim.autonomous.projectId,
        runId,
        action: "promote",
        phase: "observed",
        reason: "evidence_gated",
        projectRevision: claim.autonomous.projectRevision,
        platformRevision: claim.autonomous.platformRevision,
        witness: {
          ...claim.autonomous,
          attemptId: claim.attemptId,
          ...(claim.recovery
            ? { effectAttemptId: claim.recovery.effectAttemptId }
            : {}),
          deliveredCommit: commit,
        },
      });

    await emitWebhookEvent({
      db: tx,
      type: "run.promoted",
      projectId: claim.run.projectId,
      runId,
      data: {
        mode: claim.responseMode,
        target: publication?.remoteBranch ?? claim.resolvedTarget,
        ...(publication ? { publication } : {}),
        deliveryPolicy: claim.policy,
        pullRequestUrl: null,
      },
    });

    await emitSettledRunEvents({
      tx,
      projectId: claim.run.projectId,
      settledChildren,
    });

    log.info(
      {
        runId,
        rootRunId: claim.run.rootRunId ?? null,
        settledChildIds: settledChildren.map((c) => c.id),
        mode: claim.responseMode,
        commit,
        targetBranch: claim.resolvedTarget,
        deliveryPolicy: claim.policy,
      },
      isSharedTree
        ? "shared tree promoted to Done (all settled children)"
        : "workspace run promoted to Done",
    );

    return {
      ok: true as const,
      mode: claim.responseMode,
      deliveryPolicy: claim.policy,
      commit,
      pullRequestUrl: null,
      prNumber: null,
      ...(publication ? { publication } : {}),
    };
  });

  if ("aborted" in result) {
    throw new MaisterError(
      "CONFLICT",
      "shared-tree promote aborted — a sibling re-opened (rework) during the merge; retry after it re-settles",
    );
  }

  // ---- Artifact AFTER the finalize commit.
  if (!claim.addressedCommand)
    await recordPromotionArtifact({
      db,
      run: claim.run,
      workspace: claim.workspace,
      baseCommit: claim.baseCommit,
    });

  return result;
}

export async function promoteWorkspaceRun(
  runId: string,
  input: PromoteRunInput,
  ctx: PromoteRunContext,
  db: ExecutionDb,
): Promise<PromoteRunResult> {
  const request = ctx[enginePromotion];
  const candidate = request ? await loadRun(db, runId) : null;
  const [candidateWorkspace] = request
    ? await db.select().from(workspaces).where(eq(workspaces.runId, runId))
    : [];
  const retained =
    candidate && candidateWorkspace && canReclaim(candidateWorkspace)
      ? await readRetainedMergeClaim(db, candidate, candidateWorkspace)
      : null;
  const witnessedMerge =
    retained &&
    candidateWorkspace?.targetBranch &&
    candidateWorkspace.parentRepoPath
      ? await findEvidenceBoundMerge({
          projectRepoPath: candidateWorkspace.parentRepoPath,
          targetBranch: candidateWorkspace.targetBranch,
          runId,
          attemptId: retained.effectAttemptId,
          head: retained.authorization.head,
          base: retained.authorization.base,
        })
      : null;
  const observed =
    !witnessedMerge && candidate && candidateWorkspace
      ? await observeAutonomousCandidate(
          db,
          candidate,
          candidateWorkspace,
          request?.hosts,
        )
      : null;

  // ADR-150: launched-lineage runs never auto-promote.
  if (isUnattendedPromotion(input) && (await isLaunchedLineageRun(db, runId))) {
    throw new MaisterError(
      "PRECONDITION",
      "launched-lineage run cannot auto-promote — decide the study and promote the winner explicitly",
      { details: { launchedLineage: true } },
    );
  }

  const decision = await claimWorkspacePromotion({
    runId,
    input,
    ctx,
    db,
    request,
    candidateWorkspace,
    retained,
    witnessedMerge,
    observed,
  });

  const claim: FlowClaim | null =
    decision === null
      ? null
      : "witness" in decision
        ? await reserveAddressedPromotion(db, decision, input, ctx)
        : "replay" in decision
          ? decision.replay
          : decision;

  if (!claim)
    throw new MaisterError(
      "PRECONDITION",
      "Autonomous promotion requires current evidence",
      {
        details: { reason: "autonomy_evidence_refused" },
      },
    );

  if (claim.resolvedMode === "ai_rebase_merge") {
    log.info(
      {
        runId,
        projectId: claim.run.projectId,
        attemptId: claim.attemptId,
        targetBranch: claim.resolvedTarget,
      },
      "ai_rebase_merge promotion attempt started",
    );
  }

  const reviewedContinuationReceipt: BranchDeliveryContinuationReceiptV1 | null | undefined =
    decision !== null && "reviewedContinuationReceipt" in decision
      ? decision.reviewedContinuationReceipt
      : undefined;

  if (claim.branchContinuation && !claim.addressedCommand) {
    return executeLocalBranchContinuationUpdate({
      reviewedTargetCommit: input.reviewedTargetCommit,
      reviewedSource: input.reviewedSource,
      reviewedContinuationReceipt,
      runId,
      db,
      claim,
      ctx,
      attribution: input.attribution ?? null,
      finalizePr: (prArgs) => finalizePullRequest(prArgs),
      finalizeBranch: (delivery) =>
        finalizeWorkspaceDelivery({
          runId,
          input,
          ctx,
          db,
          claim,
          delivery,
        }),
    });
  }

  if (claim.addressedCommand && claim.resolvedMode === "pull_request") {
    const delivery = await publishAddressedDelivery(
      db,
      claim,
      claim.addressedCommand,
    );

    if (!delivery.pullRequest || !delivery.publication)
      throw new MaisterError(
        "ACP_PROTOCOL",
        "The addressed PR has no verified delivery",
      );

    return finalizePullRequest({
      runId,
      ctx,
      db,
      claim,
      pr: delivery.pullRequest,
      sourceHead: delivery.commit,
      attribution: input.attribution ?? null,
      publication: delivery.publication,
    });
  }

  if (claim.resolvedMode === "pull_request") {
    if (claim.autonomous) {
      const merged = claim.autonomous.mergedPr;

      if (!merged)
        throw new MaisterError(
          "PRECONDITION",
          "Current merged PR evidence is required",
        );

      return finalizePullRequest({
        runId,
        ctx,
        db,
        claim,
        pr: { url: merged.url, number: merged.number, state: "merged" },
        attribution: null,
        sourceHead: claim.autonomous.head,
        autonomousObservation: await observeAutonomousCandidate(
          db,
          claim.run,
          claim.workspace,
          request?.hosts,
        ),
      });
    }

    const delivered = await finalizeMergedRecordedPullRequest({
      runId,
      ctx,
      db,
      claim,
      attribution: input.attribution ?? null,
    });

    if (delivered !== null) return delivered;

    return promotePullRequestSideEffect({
      runId,
      ctx,
      db,
      claim,
      attribution: input.attribution ?? null,
    });
  }

  if (claim.addressedCommand || claim.resolvedMode === "publish_branch") {
    let delivery: WorkspaceDelivery;

    try {
      delivery = claim.addressedCommand
        ? await publishAddressedDelivery(db, claim, claim.addressedCommand)
        : await publishWorkspaceDelivery({
            runId,
            db,
            claim,
            ctx,
          });
    } catch (error) {
      if (
        !claim.addressedCommand ||
        claim.resolvedMode !== "ai_rebase_merge" ||
        !isMaisterError(error) ||
        error.details?.reason !== "sync_conflict"
      )
        throw error;

      return delegateRebaseConflictToSync({
        db,
        runId,
        claim,
        input,
        ctx,
        conflictError: error,
        addressedCommandId: claim.addressedCommand,
      });
    }

    return finalizeWorkspaceDelivery({
      runId,
      input,
      ctx,
      db,
      claim,
      delivery,
    });
  }

  const outcome = await executeWorkspaceMergeSideEffect({
    runId,
    input,
    ctx,
    db,
    claim,
    request,
  });

  if (outcome.kind === "deferred") return outcome.result;

  return finalizeWorkspaceDelivery({
    runId,
    input,
    ctx,
    db,
    claim,
    delivery: { commit: outcome.commit, diffStat: outcome.diffStat },
  });
}
