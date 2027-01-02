import "server-only";

import type { Workspace } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type {
  FlowClaim,
  PromoteDb,
  PromoteRunContext,
  PromoteRunResult,
  PromotionAttribution,
  PromotionRun,
} from "./types";
import type { WorkspacePublicationSnapshot } from "../../../../runtime/workspace-publication";

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { and, eq } from "drizzle-orm";

import {
  parkedPullRequestOwner,
  readRetainedParkedPullRequestHead,
  requireReleasedPublicationOwner,
  stalePromotion,
  verifiedAddressedContinuation,
} from "./addressed";
import { squashForCommitPolicy, squashesRunHistory } from "./merge-delivery";
import {
  assertAgentTaskPromotionResultReady,
  authorizePromotionEffect,
  loadProject,
  loadPromotionWorkspaceForUpdate,
  loadRun,
  loadRunForUpdate,
  markPromotionFailed,
  prBody,
  prTitle,
  assertDedicatedPublicBranch,
  publicBranchForPromotion,
  recordPrArtifact,
  releaseTerminalRunMounts,
} from "./queries";
import {
  countUnsettledSharedSiblings,
  emitSettledRunEvents,
  isSharedWorktreeRun,
  revalidateSharedTreeForFinalize,
  settlePromotedRuns,
} from "./shared-tree";
import {
  asExecutionDb,
  assertNoLiveWorkbenchClaim,
  canReclaim,
  isHumanPromotion,
  log,
  PARKED_FINALIZE_STATUSES,
  resolvePromotionOwnerUserId,
} from "./types";

import { recordAutonomousDecision } from "@/lib/auto-promotion/decisions";
import { evaluatePromotionClaim } from "@/lib/auto-promotion/promotion-claim";
import { assertNativeProjectPublication } from "@/lib/brain/knowledge-project-publication";
import { scratchRuns, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { requireLegacyWorkspacePaths } from "@/lib/execution-host/legacy-workspace";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { gcAgeDays } from "@/lib/instance-config";
import { deliveryPolicyFromLegacyPromotionMode } from "@/lib/runs/delivery-policy";
import { assertPushKeepsPublication } from "@/lib/runs/publication-guard";
import { assertScratchRunVisibleForActor } from "@/lib/scratch-runs/visibility";
import { closingReferenceForRun } from "@/lib/tasks/external-source/service";
import {
  createFreshPublication,
  recordPublished,
  requiresNewPublication,
  updateCorrectionPublication,
  verifyPublishedSource,
  type PublishedTarget,
} from "@/lib/workbench-git/publication";
import {
  createPublicationPullRequest,
  mergedPullRequestBehind,
  preflightedPrAdapter,
  readRecordedPullRequest,
  type RecordedPullRequest,
} from "@/lib/workbench-git/pull-request";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import {
  currentBranchName,
  fetchRemote,
  headCommit,
  inspectDeliveryBase,
  pushBranch,
  remoteBranchHead,
  resolveBaseCommit,
  resolveBaseRef,
  setBranchUpstream,
} from "@/lib/worktree";
import { publicationRepositoryDigest } from "@/lib/worktree/remotes";

// ADR-181 (C): read the PR branch's head once and ask the publication guard
// whether a forced update would drop commits only it has. A refusal releases
// the claim (terminal: nothing moved, the operator updates onto the
// publication first); a transient read leaves it `claiming` for the retry.
async function guardForcedPrPush(
  claim: FlowClaim,
  runId: string,
  publicBranch: string,
): Promise<{ leaseSha: string | null }> {
  const workspace = requireLegacyWorkspacePaths(claim.workspace);
  const leaseSha = await remoteBranchHead({
    projectRepoPath: workspace.parentRepoPath,
    remote: "origin",
    branch: publicBranch,
  });

  await assertPushKeepsPublication({
    runId,
    repo: workspace.parentRepoPath,
    localBranch: workspace.branch,
    remote: "origin",
    remoteBranch: publicBranch,
    remoteHead: leaseSha,
    keptRefs: [
      claim.resolvedTarget,
      `refs/remotes/origin/${claim.resolvedTarget}`,
    ],
    fetchRemotes: ["origin"],
  });

  return { leaseSha };
}

// ADR-181 (Codex F4): the adapters find only OPEN pull requests, so a recorded
// PR the provider already merged would be pushed to (squashed first) and a
// second PR attempted. A merged PR IS the delivery, finalized as it stands at
// the head it carries, which must be the worktree's HEAD, or the commits after
// it would read as delivered (refused, the claim released). Null: the ordinary
// PR path applies (no PR recorded, or open or closed on the provider).
export async function finalizeMergedRecordedPullRequest(args: {
  runId: string;
  ctx: PromoteRunContext;
  db: ExecutionDb;
  claim: FlowClaim;
  attribution: PromotionAttribution | null;
}): Promise<PromoteRunResult | null> {
  const { runId, db, claim } = args;
  const prNumber: number | null = claim.workspace.prNumber ?? null;

  if (prNumber === null) return null;

  const workspace = requireLegacyWorkspacePaths(claim.workspace);
  let pr: RecordedPullRequest;

  try {
    pr = await readRecordedPullRequest({
      project: await loadProject(db, claim.run.projectId),
      parentRepoPath: workspace.parentRepoPath,
      prNumber,
      prUrl: workspace.prUrl,
    });
  } catch (err) {
    if (claim.workspace.prState !== "merged" &&
        isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE") return null;
    // Transient: the claim stays `claiming` for the retry, as a push does.
    if (!(isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE")) {
      await markPromotionFailed(db, claim.workspace.id, claim.attemptId);
    }
    throw err;
  }

  if (pr.state !== "merged") return null;

  const expectedBaseRef = `refs/heads/${claim.resolvedTarget}`;

  if (pr.baseRef !== expectedBaseRef) {
    log.info(
      {
        runId,
        prNumber,
        prBaseRef: pr.baseRef,
        expectedBaseRef,
      },
      "promotion refused — the recorded merged PR targeted a different base branch",
    );
    await markPromotionFailed(db, claim.workspace.id, claim.attemptId);
    throw new MaisterError(
      "PRECONDITION",
      `pull request #${prNumber} was merged into ${pr.baseRef}, not ${expectedBaseRef}`,
      {
        details: {
          reason: "pr_base_mismatch",
          expectedBaseRef,
          observedBaseRef: pr.baseRef,
        },
      },
    );
  }

  const head = await headCommit({
    worktreePath: workspace.worktreePath,
  });

  if (pr.headSha !== head) {
    log.info(
      { runId, prNumber, prHead: pr.headSha, head },
      "promotion refused — the recorded PR was merged without the worktree's HEAD",
    );
    await markPromotionFailed(db, claim.workspace.id, claim.attemptId);
    throw mergedPullRequestBehind({
      runId,
      prNumber,
      prHead: pr.headSha,
      head,
    });
  }

  if (!claim.workspace.prUrl) {
    await markPromotionFailed(db, claim.workspace.id, claim.attemptId);
    throw new MaisterError(
      "PRECONDITION",
      `no pull request is recorded for run ${runId}`,
      { details: { reason: "pr_missing" } },
    );
  }

  log.info(
    { runId, prNumber, headSha: head },
    "recorded PR already merged on the provider — finalized as it stands",
  );

  return finalizePullRequest({
    runId,
    ctx: args.ctx,
    db,
    claim,
    pr: { url: claim.workspace.prUrl, number: prNumber, state: pr.state },
    sourceHead: head,
    attribution: args.attribution,
  });
}

// PR-mode side-effect (§3.2 step 4/5): preflight → push → createOrUpdatePr →
// finalize. Classification mirrors the table in §3.2:
//   - preflight / unsupported-provider → PRECONDITION: terminal-config, the
//     claim is CAS'd to `failed` (token-scoped, reclaimable), run stays Review.
//   - non-fast-forward push → CONFLICT: release the claim so the branch can be
//     synchronized before retrying.
//   - transport failure / PR-API 5xx → EXECUTOR_UNAVAILABLE: transient, the claim is
//     LEFT `claiming` (a same-attempt retry / stale reclaim resumes), no pr_url.
export async function promotePullRequestSideEffect(args: {
  runId: string;
  ctx: PromoteRunContext;
  db: ExecutionDb;
  claim: FlowClaim;
  // ADR-126 T11: threaded to finalize for the workspaces.promotion_lane write.
  attribution: PromotionAttribution | null;
}): Promise<PromoteRunResult> {
  const { runId, ctx, db, claim } = args;
  const workspace = requireLegacyWorkspacePaths(claim.workspace);

  try {
    const project = await loadProject(db, claim.run.projectId);
    const { parentRepoPath, worktreePath } = workspace;
    const correction = claim.run.executionWitness?.predecessorHandoff;
    const repositoryDigest = await publicationRepositoryDigest(parentRepoPath, "origin");

    if (!repositoryDigest)
      throw new MaisterError("PRECONDITION", "A pull request requires one verifiable Git destination", {
        details: { reason: "repository_identity_mismatch" },
      });

    // ADR-181 D11: the ONE provider resolution, shared with the git panel's
    // Open PR.
    const adapter = await preflightedPrAdapter({
      project,
      parentRepoPath,
      repositoryDigest,
    });

    await fetchRemote({ projectRepoPath: parentRepoPath, name: "origin" });
    const [head, target, checkedOutBranch] = await Promise.all([
      headCommit({ worktreePath }),
      resolveBaseCommit({
        projectRepoPath: parentRepoPath,
        baseRef: `refs/remotes/origin/${claim.resolvedTarget}`,
      }),
      currentBranchName(worktreePath),
    ]);

    if (checkedOutBranch !== workspace.branch) {
      throw new MaisterError(
        "PRECONDITION",
        "The worktree does not have the run branch checked out",
        {
          details: { reason: "workspace_git_identity_invalid" },
        },
      );
    }

    const delivery = await inspectDeliveryBase({ worktreePath, head, target });

    if (delivery.alreadyInTarget) {
      log.info(
        { runId, head, target },
        "PR publication skipped: changes already in target",
      );
      throw new MaisterError(
        "PRECONDITION",
        "Changes are already in the target branch",
        {
          details: { reason: "already_in_target" },
        },
      );
    }

    // An existing upstream outranks the template. Check the resolved name
    // before any squash, then use this same name for the lease and the push.
    const publicBranch = await publicBranchForPromotion(db, claim, project);

    assertDedicatedPublicBranch(publicBranch, project?.mainBranch, workspace.baseBranch, claim.resolvedTarget);
    const createOnly = requiresNewPublication(claim.run, workspace, "origin", publicBranch);
    const forcedPr = !createOnly && squashesRunHistory(claim)
      ? await guardForcedPrPush(claim, runId, publicBranch)
      : null;

    await squashForCommitPolicy(claim, runId, delivery.base);

    // Push then open/update the PR. Transport failures leave the claim retryable.
    const sourceHead = await headCommit({ worktreePath });
    const publicationBase = await resolveBaseRef({
      worktreePath,
      branch: sourceHead,
      mainBranch: target,
    });

    if (publicationBase !== delivery.base) {
      throw new MaisterError(
        "CONFLICT",
        "The PR base changed during preparation",
        {
          details: { reason: "publication_base_changed" },
        },
      );
    }

    const authorize = async (): Promise<void> => {
      await assertNativeProjectPublication(() => db, claim.run);
      await authorizePromotionEffect(db, claim, ctx);
    };
    const projectRepoPath = workspace.parentRepoPath;

    let source: PublishedTarget["source"];

    if (createOnly) {
      await createFreshPublication({
        database: db, workspaceId: workspace.id,
        fence: { kind: "promotion", attemptId: claim.attemptId },
        projectRepoPath, remote: "origin", branch: publicBranch, localBranch: workspace.branch, head: sourceHead,
        expectedRepositoryDigest: repositoryDigest,
        observedHead: await remoteBranchHead({ projectRepoPath, remote: "origin", branch: publicBranch, repositoryDigest }),
        authorize, push: pushBranch,
      });
      source = await verifyPublishedSource(projectRepoPath, "origin", publicBranch, sourceHead);
    } else if (correction) {
      source = await updateCorrectionPublication({
        database: db, workspaceId: workspace.id,
        fence: { kind: "promotion", attemptId: claim.attemptId },
        projectRepoPath, remote: "origin", branch: publicBranch, localBranch: workspace.branch,
        head: sourceHead, prior: workspace.branchDelivery?.publishedSource, authorize, push: pushBranch,
      });
    } else {
      await authorize();
      await pushBranch({
        projectRepoPath,
        remote: "origin",
        branch: workspace.branch,
        remoteBranch: publicBranch,
        sourceCommit: sourceHead,
        repositoryDigest,
        ...(forcedPr ? { force: true, leaseSha: forcedPr.leaseSha } : {}),
      });
      source = await verifyPublishedSource(projectRepoPath, "origin", publicBranch, sourceHead);
    }
    if (!source || source.repositoryDigest !== repositoryDigest)
      throw new MaisterError("CONFLICT", "The pull request publication destination changed", {
        details: { reason: "repository_identity_mismatch" },
      });
    // Pinned Git pushes address an ephemeral remote by commit. Keep the
    // upstream on the verified, durable alias rather than that temporary name.
    if (!correction) await setBranchUpstream(projectRepoPath, workspace.branch, {
      remote: "origin", branch: publicBranch,
    });
    await recordPublished({
      database: db,
      workspaceId: workspace.id,
      remote: "origin",
      branch: publicBranch,
      source,
      at: new Date(),
      fence: { kind: "promotion", attemptId: claim.attemptId },
    });

    // A promotion opens a ready PR; a draft is the panel's Open PR choice.
    const closingReference = await closingReferenceForRun(
      db,
      claim.run,
      project ?? {},
    );
    const body = prBody(claim, closingReference);

    if (claim.run.runKind === "scratch")
      await assertNativeProjectPublication(() => db, claim.run);

    await authorizePromotionEffect(db, claim, ctx);

    const pr = await createPublicationPullRequest({
      adapter, source, authorize, project,
      run: claim.run, closingReference,
      database: db, workspaceId: workspace.id, worktreePath,
      fence: { kind: "promotion", attemptId: claim.attemptId },
      request: {
        repoPath: parentRepoPath,
        remote: "origin",
        sourceBranch: publicBranch,
        targetBranch: claim.resolvedTarget,
        title: prTitle(claim),
        body,
        draft: false,
      },
    });

    return finalizePullRequest({
      runId,
      ctx,
      db,
      claim,
      pr: { ...pr, state: "open" },
      sourceHead,
      attribution: args.attribution,
    });
  } catch (err) {
    if (isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE") {
      // Transient: leave the claim `claiming`; do NOT mark failed, do NOT write
      // pr_url. A same-attempt retry resumes; a stale claim is reclaimed later.
      throw err;
    }

    // Actionable refusals release the claim so the operator can act and retry.
    await markPromotionFailed(db, workspace.id, claim.attemptId);
    throw err;
  }
}

async function verifyHostOwnedPullRequestFinalize(args: {
  tx: ExecutionDb;
  runId: string;
  ws: Workspace;
  claim: FlowClaim;
  pr: { url: string; number: number | null };
}): Promise<{ replayed: true } | null> {
  const { tx, runId, ws, claim, pr } = args;
  const current = await loadRunForUpdate(tx, runId);

  if (
    ws.executionHostId !== claim.workspace.executionHostId ||
    ws.executionWorkspaceId !== claim.workspace.executionWorkspaceId ||
    ws.workspaceGeneration !== claim.workspace.workspaceGeneration ||
    current.executionAssignmentId !== claim.run.executionAssignmentId ||
    ws.promotionAttemptId !== claim.attemptId ||
    ws.removedAt !== null
  )
    throw new MaisterError("CONFLICT", "The retained PR ownership changed");

  if (
    ws.promotionState === "done" &&
    current.status === "Done" &&
    ws.prUrl === pr.url &&
    ws.prNumber === pr.number
  )
    return { replayed: true };

  if (
    current.status !== claim.run.status ||
    ws.prUrl !== claim.workspace.prUrl ||
    ws.prNumber !== claim.workspace.prNumber ||
    ws.prState === "closed"
  )
    throw new MaisterError(
      "CONFLICT",
      "The Run or its recorded PR changed during finalization",
    );

  return null;
}

// ADR-181 D12: ONE finalize for a PR-backed run, reached from a `pull_request`
// promotion (Review) and from the parked finalize (Crashed | Failed |
// Abandoned). It is DB-only and keyed on the promotion claim's attempt token.
export async function finalizePullRequest(args: {
  runId: string;
  ctx: PromoteRunContext;
  db: ExecutionDb;
  claim: FlowClaim;
  pr: { url: string; number: number | null; state?: "open" | "merged" };
  sourceHead: string;
  attribution: PromotionAttribution | null;
  autonomousObservation?: WorkspacePublicationSnapshot | null;
  publication?: PublishedTarget;
}): Promise<PromoteRunResult> {
  const { runId, ctx, db, claim, pr, sourceHead, attribution } = args;
  const promotionLane =
    attribution?.source === "auto_promotion" ? attribution.laneClass : null;

  const result = await db.transaction(async (tx) => {
    const ws = await loadPromotionWorkspaceForUpdate(tx, claim.run);

    if (ws.ownershipKind === "host_owned") {
      const replay = await verifyHostOwnedPullRequestFinalize({
        tx,
        runId,
        ws,
        claim,
        pr,
      });

      if (replay) return replay;
    }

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
        "promote PR finalize superseded by a newer attempt",
      );
      throw new MaisterError(
        "CONFLICT",
        "promotion superseded by a newer attempt",
      );
    }

    if (claim.autonomous) {
      const run = await loadRunForUpdate(tx, runId);
      const current = await evaluatePromotionClaim(
        tx,
        run,
        ws,
        args.autonomousObservation ?? null,
      );
      const prior = claim.autonomous;

      if (
        !current?.mergedPr ||
        current.mergedPr.observationId !== prior.mergedPr?.observationId ||
        current.head !== prior.head ||
        current.base !== prior.base ||
        current.generation !== prior.generation ||
        current.reviewEpoch !== prior.reviewEpoch
      ) {
        await markPromotionFailed(tx, ws.id, claim.attemptId);

        return { evidenceRefused: true as const };
      }
    }

    if (isSharedWorktreeRun(claim.run)) {
      const ok = await revalidateSharedTreeForFinalize({
        tx,
        runId,
        claim,
        ctx,
        unsettledLogMessage:
          "[FIX:shared-pr] finalize aborted — a sibling left Review during PR dispatch",
      });

      if (!ok) return { aborted: true as const };
    }

    const now = new Date();
    const scheduledRemovalAt = new Date(
      now.getTime() + gcAgeDays() * 86_400_000,
    );

    const settledChildren = await settlePromotedRuns({
      tx,
      runId,
      claim,
      now,
      includeTargetRunOutsideReview: true,
      rootHeadSha: sourceHead,
      mergeCommitSha: null,
      diffStat: null,
    });

    // ADR-181 D13: a scratch run's dialog settles with it, onto the target the
    // PR was opened against.
    if (claim.run.runKind === "scratch") {
      const scratchSettlement: Partial<typeof scratchRuns.$inferInsert> & {
        supervisorSessionId: null;
      } = {
        dialogStatus: "Done",
        targetBranch: claim.resolvedTarget,
        supervisorSessionId: null,
        updatedAt: now,
      };

      await tx
        .update(scratchRuns)
        .set(scratchSettlement)
        .where(eq(scratchRuns.runId, runId));
    }

    // Provider observations belong to one PR. A replacement must enter the scan
    // even when the previous Workbench PR was already closed.
    const changedPr = ws.prNumber !== pr.number || ws.prUrl !== pr.url;
    // The scanner owns merge evidence and the exactly-once completion event.
    // Re-arm a stale closed observation even when the PR already merged again.
    const rescan = changedPr || (ws.prState === "closed" && pr.state !== undefined);

    if (changedPr && ws.prUrl)
      log.info(
        { runId, previousPrNumber: ws.prNumber, prNumber: pr.number },
        "tracking replacement pull request",
      );
    if (args.publication) {
      await recordPublished({
        database: tx,
        workspaceId: ws.id,
        remote: args.publication.remote,
        branch: args.publication.remoteBranch,
        source: args.publication.source,
        at: now,
        fence: { kind: "promotion", attemptId: claim.attemptId },
      });
    }

    await tx
      .update(workspaces)
      .set({
        promotionState: "done",
        branchDelivery: verifiedAddressedContinuation(claim, sourceHead, pr),
        promotedAt: now,
        scheduledRemovalAt,
        prUrl: pr.url,
        prNumber: pr.number,
        ...(rescan || args.publication ? { prState: pr.state === "merged" ? null : "open" as const } : {}),
        ...(rescan ? { prHasConflicts: null, prMergedAt: null, prMergeCommitSha: null } : {}),
        // ADR-126 T11: the "auto" glyph datum (null for human/scratch callers).
        promotionLane,
      })
      .where(
        and(
          eq(workspaces.id, claim.workspace.id),
          eq(workspaces.promotionAttemptId, claim.attemptId),
        ),
      );

    await emitWebhookEvent({
      db: tx,
      type: "run.promoted",
      projectId: claim.run.projectId,
      runId,
      data: {
        mode: claim.responseMode,
        target: claim.resolvedTarget,
        deliveryPolicy: claim.policy,
        pullRequestUrl: pr.url,
        // C5: only a parked finalize carries a source — no readiness was
        // asserted, the operator's click was the decision.
        ...(attribution?.source === "pr_finalize"
          ? { source: attribution.source }
          : {}),
      },
    });
    if (claim.autonomous?.mergedPr)
      await recordAutonomousDecision(tx, {
        projectId: claim.autonomous.projectId,
        runId,
        action: "finalize_pr",
        phase: "observed",
        reason: "confirmed_merged_pr",
        projectRevision: claim.autonomous.projectRevision,
        platformRevision: claim.autonomous.platformRevision,
        witness: {
          ...claim.autonomous,
          attemptId: claim.attemptId,
          deliveredCommit: claim.autonomous.mergedPr.mergeCommit,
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
        settledChildIds: settledChildren.map((child) => child.id),
        mode: claim.responseMode,
        prUrl: pr.url,
        prNumber: pr.number,
        targetBranch: claim.resolvedTarget,
        source: attribution?.source ?? null,
      },
      "workspace run promoted to Done via pull request",
    );

    return {
      ok: true as const,
      mode: claim.responseMode,
      deliveryPolicy: claim.policy,
      pullRequestUrl: pr.url,
      prNumber: pr.number,
      ...(claim.autonomous?.mergedPr
        ? { commit: claim.autonomous.mergedPr.mergeCommit }
        : {}),
    };
  });

  if ("evidenceRefused" in result) {
    throw new MaisterError(
      "PRECONDITION",
      "Autonomous PR completion evidence changed",
      {
        details: { reason: "autonomy_evidence_refused" },
      },
    );
  }
  if ("aborted" in result) {
    throw new MaisterError(
      "CONFLICT",
      "shared-tree PR finalize aborted — a sibling changed during dispatch",
    );
  }
  if ("replayed" in result)
    return {
      ok: true,
      mode: claim.responseMode,
      deliveryPolicy: claim.policy,
      pullRequestUrl: pr.url,
      prNumber: pr.number,
    };

  // PR artifact AFTER the finalize commit — same decoupling as the diff artifact.
  await recordPrArtifact({
    db,
    run: claim.run,
    workspace: claim.workspace,
    pr,
  });

  return result;
}

type ParkedInspection = {
  workspace: Workspace;
  liveRun: PromotionRun;
  resolvedTarget: string;
  prUrl: string;
  reader: Awaited<ReturnType<typeof parkedPullRequestOwner>> | null;
};

type ParkedClaim = FlowClaim & { verifiedHead: string; prUrl: string };

async function inspectParkedPullRequest(
  tx: ExecutionDb,
  runId: string,
  ctx: PromoteRunContext,
): Promise<ParkedInspection> {
  const run = await loadRun(tx, runId);

  if (run.runKind === "scratch") {
    await assertScratchRunVisibleForActor(
      tx,
      runId,
      isHumanPromotion(ctx) ? ctx.sessionUser.id : null,
    );
  }

  const workspace = await loadPromotionWorkspaceForUpdate(tx, run);

  if (workspace.ownershipKind !== "host_owned")
    requireLegacyWorkspacePaths(workspace);

  await ctx.authorize(run.projectId);
  assertNoLiveWorkbenchClaim(workspace);

  if (!canReclaim(workspace)) {
    throw new MaisterError(
      "CONFLICT",
      "promotion already in progress for this run",
    );
  }

  // The status the caller admitted may have moved: read it under the run's
  // own lock, the one a recover holds while it flips `Crashed -> Running`.
  // Workspace then run, as the lifecycle and sync claims take them, and only
  // once the tree is known free.
  const liveRun = await loadRunForUpdate(tx, runId);

  await assertNativeProjectPublication(() => tx, liveRun);
  await assertAgentTaskPromotionResultReady(tx, liveRun);

  if (!PARKED_FINALIZE_STATUSES.has(liveRun.status)) {
    throw new MaisterError(
      "PRECONDITION",
      `${run.runKind} run ${runId} is ${liveRun.status}; a parked finalize needs Crashed, Failed or Abandoned`,
      { details: { reason: "unsupported_status" } },
    );
  }
  if (!workspace.prUrl) {
    throw new MaisterError(
      "PRECONDITION",
      `no pull request is recorded for run ${runId}`,
      { details: { reason: "pr_missing" } },
    );
  }
  if (workspace.prState === "closed") {
    throw new MaisterError(
      "PRECONDITION",
      `the pull request of run ${runId} is closed`,
      { details: { reason: "pr_closed" } },
    );
  }
  if (isSharedWorktreeRun(run) && run.rootRunId) {
    const unsettled = await countUnsettledSharedSiblings(tx, run.rootRunId);

    if (unsettled > 0) {
      throw new MaisterError(
        "CONFLICT",
        `shared-tree finalize blocked — ${unsettled} shared sibling(s) of the tree still writable`,
        { details: { reason: "busy" } },
      );
    }
  }

  const project = await loadProject(tx, run.projectId);
  const resolvedTarget: string =
    workspace.targetBranch ?? project?.mainBranch ?? "main";

  if (
    workspace.ownershipKind === "host_owned" &&
    (!isHumanPromotion(ctx) ||
      !(await lockProjectWriteGrant(tx, liveRun.projectId, ctx.sessionUser.id, [
        "promoteRun",
      ])))
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Project publication access is no longer available",
    );

  const reader =
    workspace.ownershipKind === "host_owned"
      ? await parkedPullRequestOwner(tx, liveRun, workspace, resolvedTarget)
      : null;

  return {
    workspace,
    liveRun,
    resolvedTarget,
    prUrl: workspace.prUrl,
    reader,
  };
}

async function mintParkedPullRequestClaim(
  tx: ExecutionDb,
  runId: string,
  ctx: PromoteRunContext,
  snapshot: ParkedInspection,
  verifiedHead?: string,
): Promise<ParkedClaim> {
  const { workspace, liveRun, resolvedTarget, prUrl } = snapshot;

  if (!verifiedHead)
    throw new MaisterError(
      "PRECONDITION",
      "The parked PR has no verified source commit",
    );

  const attemptId = randomUUID();

  await tx
    .update(workspaces)
    .set({
      promotionState: "claiming",
      promotionAttemptId: attemptId,
      promotionClaimedAt: new Date(),
      promotionOwnerUserId: resolvePromotionOwnerUserId(ctx),
      promotionMode: "pull_request",
      targetBranch: resolvedTarget,
    })
    .where(eq(workspaces.id, workspace.id));

  log.info(
    {
      runId,
      attemptId,
      runStatus: liveRun.status,
      targetBranch: resolvedTarget,
    },
    "parked PR finalize claim minted",
  );

  return {
    attemptId,
    run: liveRun,
    workspace,
    resolvedMode: "pull_request",
    responseMode: "pull_request",
    promotionMode: "pull_request",
    resolvedTarget,
    policy: deliveryPolicyFromLegacyPromotionMode({
      projectPromotionMode: "pull_request",
      projectMainBranch: resolvedTarget,
    }),
    baseCommit: workspace.baseCommit ?? null,
    verifiedHead,
    prUrl,
  };
}

// ADR-181 D12 — finalize a PR-backed run parked OUTSIDE Review (Crashed |
// Failed | Abandoned). There is no graph readiness to assert: the operator's
// click is the decision. The promotion claim is minted as a promotion mints it
// — fenced against a live workbench claim, a concurrent promotion and an
// unsettled shared tree, all under the workspace row lock — and then the ONE PR
// finalize runs, attributed `pr_finalize`. The selected supervisor proves
// the recorded provider head for an addressed checkout under this claim.
export async function finalizeParkedPullRequest(args: {
  runId: string;
  ctx: PromoteRunContext;
  localObservation?: { url: string; number: number; baseRef: string | null; head: string };
  db?: PromoteDb;
}): Promise<PromoteRunResult> {
  const { runId, ctx, localObservation } = args;
  const db = asExecutionDb(args.db);

  const first = await db.transaction(async (tx) => {
    const snapshot = await inspectParkedPullRequest(tx, runId, ctx);

    if (snapshot.reader) return { snapshot } as const;
    if (!localObservation || localObservation.url !== snapshot.prUrl ||
        localObservation.number !== snapshot.workspace.prNumber) {
      throw new MaisterError("CONFLICT", "The recorded pull request changed during verification", {
        details: { reason: "pr_missing" },
      });
    }
    if (localObservation.baseRef !== `refs/heads/${snapshot.resolvedTarget}`) {
      throw new MaisterError("PRECONDITION", "The pull request does not target the reviewed branch", {
        details: { reason: "pr_base_mismatch" },
      });
    }

    return { claim: await mintParkedPullRequestClaim(tx, runId, ctx, snapshot, localObservation.head) } as const;
  });

  const reserve = async (before: ParkedInspection): Promise<ParkedClaim> => {
    const verifiedHead = await readRetainedParkedPullRequestHead(
      db,
      before.liveRun,
      before.workspace,
      before.resolvedTarget,
    );

    return db.transaction(async (tx) => {
      const current = await inspectParkedPullRequest(tx, runId, ctx);

      if (!isDeepStrictEqual(before, current)) stalePromotion();
      await requireReleasedPublicationOwner(
        tx,
        current.liveRun,
        current.workspace,
      );

      return mintParkedPullRequestClaim(tx, runId, ctx, current, verifiedHead);
    });
  };

  const claim = first.claim ?? (await reserve(first.snapshot));

  const result = await finalizePullRequest({
    runId,
    ctx,
    db,
    claim,
    pr: {
      url: claim.prUrl,
      number: claim.workspace.prNumber ?? null,
    },
    sourceHead: claim.verifiedHead,
    attribution: { source: "pr_finalize" },
  });

  await releaseTerminalRunMounts(runId, db);

  return result;
}
