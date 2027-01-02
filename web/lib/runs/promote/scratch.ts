import "server-only";

import type { ScratchRun, Workspace } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { LegacyPromotionMode } from "@/lib/runs/delivery-policy";
import type {
  DiffStat,
  FlowClaim,
  PromoteRunContext,
  PromoteRunInput,
  PromoteRunResult,
  PromotionRun,
} from "./types";

import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import {
  captureFinalDeliveryStat,
  promoteMergeSideEffect,
  promotionProvenance,
} from "./merge-delivery";
import {
  finalizeMergedRecordedPullRequest,
  promotePullRequestSideEffect,
} from "./pull-request";
import {
  assertCurrentDeliveryPolicy,
  createMergeConflictAssignment,
  loadProject,
  loadRun,
  loadRunForUpdate,
  loadWorkspaceForUpdate,
  markPromotionFailed,
  scratchPromotionTarget,
} from "./queries";
import {
  assertNoLiveWorkbenchClaim,
  canReclaim,
  isHumanPromotion,
  log,
} from "./types";

import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import { assertNativeProjectPublication } from "@/lib/brain/knowledge-project-publication";
import { runs, scratchRuns, workspaces } from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { requireLegacyWorkspacePaths } from "@/lib/execution-host/legacy-workspace";
import { assertEvidenceReady } from "@/lib/flows/graph/evidence-readiness";
import { gcAgeDays } from "@/lib/instance-config";
import {
  assertDeliveryPolicyRestrictions,
  deliveryPolicyFromLegacyPromotionMode,
  strategyFromLegacyPromotionMode,
} from "@/lib/runs/delivery-policy";
import {
  assertScratchRunVisibleForActor,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import {
  branchExists,
  deliveryCommitStats,
  findTargetMergeByRunId,
  resolveBaseCommit,
} from "@/lib/worktree";

type ScratchClaim = {
  attemptId: string;
  mode: LegacyPromotionMode;
  run: PromotionRun;
  workspace: Workspace & {
    worktreePath: string;
    parentRepoPath: string;
    branch: string;
    projectId: string;
  };
  scratch: ScratchRun;
  targetBranch: string;
};

async function claimScratchPromotion(
  runId: string,
  input: PromoteRunInput,
  ctx: PromoteRunContext,
  db: ExecutionDb,
): Promise<ScratchClaim> {
  return db.transaction(async (tx) => {
    const run = await loadRun(tx, runId);

    await assertScratchRunVisibleForActor(
      tx,
      runId,
      isHumanPromotion(ctx) ? ctx.sessionUser.id : null,
    );
    await ctx.authorize(run.projectId);

    // ADR-181 D13: a scratch run promotes in the three modes a promotion knows —
    // still target-locked (below). Anything else is refused before a claim.
    const mode = input.mode;

    if (
      mode !== "local_merge" &&
      mode !== "rebase_merge" &&
      mode !== "pull_request"
    ) {
      throw new MaisterError(
        "PRECONDITION",
        `${input.mode} promotion is not supported for scratch runs`,
      );
    }

    const rawWorkspace = await loadWorkspaceForUpdate(tx, runId);

    if (rawWorkspace.ownershipKind === "host_owned")
      throw new MaisterError(
        "PRECONDITION",
        "Scratch promotion requires a local worktree",
        { details: { reason: "workspace_protocol_unsupported" } },
      );

    const workspace = requireLegacyWorkspacePaths(rawWorkspace);
    const current = await loadRunForUpdate(tx, runId);

    await assertNativeProjectPublication(() => tx, current);

    const scratchRows = await tx
      .select()
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId));
    const scratch = scratchRows[0];

    if (!scratch) {
      throw unavailableScratchRun();
    }

    if (scratch.dialogStatus !== "Review") {
      throw new MaisterError(
        "PRECONDITION",
        `scratch run must be Review before promotion: ${scratch.dialogStatus}`,
      );
    }

    const targetBranch = scratchPromotionTarget(scratch, input.targetBranch);
    const project = await loadProject(tx, current.projectId);

    assertDeliveryPolicyRestrictions({
      policy: {
        strategy: strategyFromLegacyPromotionMode(mode),
        push: "never",
        trigger: "manual",
        targetBranch,
      },
      projectMainBranch: project?.mainBranch ?? targetBranch,
      projectRestrictions: project?.deliveryPolicyRestrictions ?? null,
    });

    // M15 merge-readiness guard on scratch promote: refuse a not-ready scratch
    // run BEFORE minting the claim — no claim, no git on a not-ready verdict.
    const readiness = await assertEvidenceReady(runId, "merge", tx);

    if (!readiness.ready) {
      throw new MaisterError(
        "PRECONDITION",
        `merge refused: evidence not ready — ${readiness.reasons.join("; ")}`,
      );
    }

    // C26 for a scratch tree too: a rebase or a PR push is a second writer.
    assertNoLiveWorkbenchClaim(workspace);

    if (!canReclaim(workspace)) {
      throw new MaisterError(
        "CONFLICT",
        "promotion already in progress for this run",
      );
    }

    const attemptId = randomUUID();

    await tx
      .update(workspaces)
      .set({
        promotionState: "claiming",
        promotionAttemptId: attemptId,
        promotionClaimedAt: new Date(),
        promotionOwnerUserId: ctx.sessionUser.id,
        promotionMode: mode,
        targetBranch,
      })
      .where(eq(workspaces.id, workspace.id));

    return { attemptId, mode, run: current, workspace, scratch, targetBranch };
  });
}

async function executeScratchMergeSideEffect(
  runId: string,
  claim: ScratchClaim,
  ctx: PromoteRunContext,
  db: ExecutionDb,
): Promise<{ commit: string; diffStat: DiffStat }> {
  const targetExists = await branchExists({
    projectRepoPath: claim.workspace.parentRepoPath,
    branch: claim.targetBranch,
  });

  if (!targetExists) {
    await markPromotionFailed(db, claim.workspace.id, claim.attemptId);
    throw new MaisterError(
      "PRECONDITION",
      `promotion target branch does not exist: ${claim.targetBranch}`,
    );
  }

  const targetBefore = await resolveBaseCommit({
    projectRepoPath: claim.workspace.parentRepoPath,
    baseRef: claim.targetBranch,
  });

  try {
    const provenance = await promotionProvenance({
      expectedRunId: claim.workspace.runId,
      worktreePath: claim.workspace.worktreePath,
    });

    const mergeMode =
      claim.mode === "rebase_merge" ? "rebase_merge" : "local_merge";
    // A merge commit carries the run's trailer; a rebase fast-forwards and
    // leaves none to recover by.
    const recoveredCommit =
      mergeMode === "local_merge" && provenance !== null
        ? await findTargetMergeByRunId({
            projectRepoPath: claim.workspace.parentRepoPath,
            targetBranch: claim.targetBranch,
            runId: provenance.runId,
          })
        : null;

    await assertNativeProjectPublication(() => db, claim.run);
    if (!recoveredCommit) {
      await assertCurrentDeliveryPolicy(db, claim.run.projectId, {
        strategy: strategyFromLegacyPromotionMode(claim.mode),
        push: "never",
        trigger: "manual",
        targetBranch: claim.targetBranch,
      });
      await ctx.authorize(claim.run.projectId);
    }

    const commit =
      recoveredCommit ??
      (await promoteMergeSideEffect({
        mode: mergeMode,
        projectRepoPath: claim.workspace.parentRepoPath,
        sourceBranch: claim.workspace.branch,
        sourceWorktreePath: claim.workspace.worktreePath,
        targetBranch: claim.targetBranch,
        provenance: provenance ?? undefined,
      }));

    if (recoveredCommit) {
      log.info(
        { runId, commit, targetBranch: claim.targetBranch },
        "recovered scratch target merge before promotion finalization",
      );
    }

    const diffStat = recoveredCommit
      ? await deliveryCommitStats({
          projectRepoPath: claim.workspace.parentRepoPath,
          commit,
        })
      : await captureFinalDeliveryStat({
          projectRepoPath: claim.workspace.parentRepoPath,
          targetBefore,
          targetBranch: claim.targetBranch,
        });

    return { commit, diffStat };
  } catch (err) {
    const failure = isMaisterError(err) ? err : null;
    const conflictReason =
      claim.mode === "rebase_merge" ? "rebase_conflict" : "merge_conflict";

    if (
      failure?.code === "CONFLICT" &&
      failure.details?.reason === conflictReason
    ) {
      await db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(workspaces)
          .where(eq(workspaces.id, claim.workspace.id))
          .for("update");
        const ws = rows[0];

        if (!ws || ws.promotionAttemptId !== claim.attemptId) return;

        await createMergeConflictAssignment({
          db: tx,
          run: claim.run,
          workspace: claim.workspace,
          sessionUser: ctx.sessionUser,
          targetBranch: claim.targetBranch,
        });
        await tx
          .update(workspaces)
          .set({ promotionState: "failed" })
          .where(
            and(
              eq(workspaces.id, claim.workspace.id),
              eq(workspaces.promotionAttemptId, claim.attemptId),
            ),
          );
      });
    } else if (
      failure?.code === "PRECONDITION" ||
      failure?.code === "CONFLICT" ||
      failure?.code === "UNAUTHORIZED" ||
      failure?.code === "UNAUTHENTICATED" ||
      failure?.code === "ACCOUNT_INACTIVE" ||
      failure?.code === "PASSWORD_CHANGE_REQUIRED"
    ) {
      await markPromotionFailed(db, claim.workspace.id, claim.attemptId);
      log.debug(
        { runId, attemptId: claim.attemptId, reason: failure.details?.reason },
        "[FIX:scratch-promotion] cleared claim after non-merge refusal",
      );
    }

    throw err;
  }
}

async function finalizeScratchMerge(
  runId: string,
  claim: ScratchClaim,
  commit: string,
  diffStat: DiffStat,
  db: ExecutionDb,
): Promise<PromoteRunResult> {
  return db.transaction(async (tx) => {
    const ws = await loadWorkspaceForUpdate(tx, runId);

    if (
      ws.promotionState !== "claiming" ||
      ws.promotionAttemptId !== claim.attemptId
    ) {
      throw new MaisterError(
        "CONFLICT",
        "promotion superseded by a newer attempt",
      );
    }

    const now = new Date();
    const scheduledRemovalAt = new Date(
      now.getTime() + gcAgeDays() * 86_400_000,
    );

    const scratchSettlement: Partial<typeof scratchRuns.$inferInsert> & {
      supervisorSessionId: null;
    } = {
      dialogStatus: "Done",
      targetBranch: claim.targetBranch,
      supervisorSessionId: null,
      updatedAt: now,
    };

    await tx
      .update(scratchRuns)
      .set(scratchSettlement)
      .where(eq(scratchRuns.runId, runId));
    await tx
      .update(runs)
      .set({
        status: "Done",
        currentStepId: null,
        endedAt: now,
        promotedHeadSha: commit,
        // A rebase fast-forwards the target: no merge commit (as a flow run's).
        mergeCommitSha: claim.mode === "local_merge" ? commit : null,
        diffStat,
      })
      .where(eq(runs.id, runId));
    await tx
      .update(workspaces)
      .set({
        promotionState: "done",
        promotedAt: now,
        scheduledRemovalAt,
      })
      .where(
        and(
          eq(workspaces.id, claim.workspace.id),
          eq(workspaces.promotionAttemptId, claim.attemptId),
        ),
      );
    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "run promoted to Done",
    });
    await emitWebhookEvent({
      db: tx,
      type: "run.promoted",
      projectId: claim.run.projectId,
      runId,
      data: {
        mode: claim.mode,
        target: claim.targetBranch,
        pullRequestUrl: null,
      },
    });
    await emitWebhookEvent({
      db: tx,
      type: "run.done",
      projectId: claim.run.projectId,
      runId,
      data: {},
    });
    await emitDomainEvent({
      db: tx,
      kind: "run.done",
      projectId: claim.run.projectId,
      runId,
      taskId: claim.run.taskId ?? null,
      actor: { type: "system", id: null },
      parentRunId: claim.run.parentRunId,
      payload: {
        runId,
        taskId: claim.run.taskId ?? null,
        flowId: claim.run.flowId ?? null,
        runKind: claim.run.runKind,
      },
    });

    return {
      ok: true as const,
      mode: claim.mode,
      commit,
      pullRequestUrl: null,
      prNumber: null,
    };
  });
}

export async function promoteScratchRun(
  runId: string,
  input: PromoteRunInput,
  ctx: PromoteRunContext,
  db: ExecutionDb,
): Promise<PromoteRunResult> {
  const claim = await claimScratchPromotion(runId, input, ctx, db);

  // D13: a scratch PR is the workspace run's — the same publish and open cores
  // and the ONE PR finalize (its scratch arm settles the dialog).
  if (claim.mode === "pull_request") {
    const prClaim: FlowClaim = {
      attemptId: claim.attemptId,
      run: claim.run,
      workspace: claim.workspace,
      resolvedMode: "pull_request",
      responseMode: "pull_request",
      promotionMode: "pull_request",
      resolvedTarget: claim.targetBranch,
      policy: deliveryPolicyFromLegacyPromotionMode({
        projectPromotionMode: "pull_request",
        projectMainBranch: claim.targetBranch,
      }),
      baseCommit: claim.scratch.baseCommit ?? null,
    };
    const delivered = await finalizeMergedRecordedPullRequest({
      runId,
      ctx,
      db,
      claim: prClaim,
      attribution: null,
    });

    if (delivered !== null) return delivered;

    return promotePullRequestSideEffect({
      runId,
      ctx,
      db,
      claim: prClaim,
      attribution: null,
    });
  }

  const { commit, diffStat } = await executeScratchMergeSideEffect(
    runId,
    claim,
    ctx,
    db,
  );

  return finalizeScratchMerge(runId, claim, commit, diffStat, db);
}
