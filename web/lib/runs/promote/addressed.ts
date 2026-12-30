import "server-only";

import type { Project, Run, Workspace } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type {
  DeliveryPolicy,
  EffectivePromotionMode,
  LegacyPromotionMode,
} from "@/lib/runs/delivery-policy";
import type { ReviewedPromotionSource } from "@/lib/runs/promotion-operation";
import { requiresNewPublication, type PublishedTarget } from "@/lib/workbench-git/publication";
import type { BranchContinuationWitnessV1 } from "@/lib/workbench-git/branch-continuation";
import type {
  FlowClaim,
  PromoteRunContext,
  PromoteRunInput,
  PromotionRun,
  WorkspaceDelivery,
} from "./types";

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { and, desc, eq, sql } from "drizzle-orm";

import { GIT_OBJECT_ID } from "../../../../runtime/wait-head";
import { normalizePublicationOrigin } from "../../../../runtime/workspace-publication";
import { isWorkspaceSourceRef } from "../../../../runtime/workspace-prepare";

import {
  assertAgentTaskPromotionResultReady,
  loadProject,
  loadPromotionWorkspaceForUpdate,
  markPromotionFailed,
  prBody,
  prTitle,
  assertDedicatedPublicBranch,
  publicBranchForPromotion,
  resolvePromotionPolicy,
} from "./queries";
import {
  assertNoLiveWorkbenchClaim,
  isHumanPromotion,
  isUnattendedPromotion,
  log,
} from "./types";

import { assertNativeProjectPublication } from "@/lib/brain/knowledge-project-publication";
import { retryDigest } from "@/lib/agents/retry-digest";
import { assertRetainedBranchUpdateSupported } from "@/lib/execution-host/branch-update-authority";
import {
  buildContinuationReceipt,
  preserveBranchDeliveryWithWitness,
  resolveConfirmedBranchContinuation,
} from "./branch-continuation-claim";
import { pgErrorOf } from "@/lib/db/pg-error";
import {
  executionCommands,
  runPublications,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { getAssignmentById } from "@/lib/execution-host/assignments";
import { getCommand, insertCommand } from "@/lib/execution-host/commands";
import { closingReferenceForRun } from "@/lib/tasks/external-source/service";
import {
  readAddressedWorkspacePublicationTarget,
  readAddressedWorkspacePullRequest,
  readAddressedWorkspaceStatus,
} from "@/lib/execution-host/workspace-preparation";
import {
  RetainedWorkspacePublishSchema,
  WorkspacePublishedPullRequestSchema,
} from "@/lib/execution-host/workspace-prepare-schema";
import {
  nextRetainedWorkspaceFence,
  settleRetainedWorkspaceCommand,
} from "@/lib/execution-host/workspace-retained-operation";
import { requireWorkspaceReadOwner } from "@/lib/execution-host/workspace-read-authority";
import { assertEvidenceReady } from "@/lib/flows/graph/evidence-readiness";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { deliveryPolicyForRequest, legacyPromotionModeFromStrategy } from "@/lib/runs/delivery-policy";
import { readAddressedReviewFingerprint } from "@/lib/runs/review-source";
import { mergedPullRequestBehind } from "@/lib/workbench-git/pull-request";

export type AddressedFlowBase = {
  run: PromotionRun;
  workspace: Workspace;
  resolvedMode: EffectivePromotionMode;
  responseMode: LegacyPromotionMode | EffectivePromotionMode;
  promotionMode: LegacyPromotionMode | "publish_branch";
  policy: DeliveryPolicy;
  resolvedTarget: string;
  baseCommit: string | null;
};

export type AddressedInspection = {
  witness: {
    reader: Awaited<ReturnType<typeof requireWorkspaceReadOwner>>;
    publication: Awaited<ReturnType<typeof latestWorkspacePublication>>;
    policy: DeliveryPolicy;
    workspace: Workspace;
    assignmentId: string;
    epoch: number;
    runId: string;
    taskId: string;
    review: Date | null;
    hold: Run["promotionHold"];
    targetRef: string;
    projectId: string;
    mainBranch: string | undefined;
    actor: string;
  };
  assignment: NonNullable<Awaited<ReturnType<typeof getAssignmentById>>>;
  run: PromotionRun;
  workspace: Workspace;
  project: Project | null;
  base: AddressedFlowBase;
  integration: "merge" | "rebase" | undefined;
  targetRef: string;
  policy: DeliveryPolicy;
  branchDelivery: boolean;
  pullRequest: boolean;
  remote: string;
  remoteBranch: string;
  reviewed: ReviewedPromotionSource;
  executionHostId: string;
  handle: string;
  generation: number;
  branchContinuation: BranchContinuationWitnessV1 | null;
};

export type AddressedInspectionResult =
  { replay: FlowClaim } | AddressedInspection;

export function stalePromotion(): never {
  throw new MaisterError(
    "CONFLICT",
    "The reviewed workspace or its publication authority changed during preflight",
    {
      details: { reason: "review_source_changed" },
    },
  );
}

export function previousPayloadMatches(
  payload: Record<string, unknown>,
  reviewed: ReviewedPromotionSource,
  integration: "merge" | "rebase" | undefined,
  pullRequest: boolean,
  input: PromoteRunInput,
): boolean {
  const parsed = RetainedWorkspacePublishSchema.safeParse(payload);

  if (!parsed.success) return false;
  const {
    expected,
    publication,
    integration: observedIntegration,
    pullRequest: pr,
    updateExisting,
  } = parsed.data;

  if (updateExisting !== undefined) {
    return (
      expected.head === reviewed.head &&
      (parsed.data.reviewDigest === undefined ||
        "sha256:" + parsed.data.reviewDigest === reviewed.fingerprint) &&
      publication === "push" &&
      input.confirmExistingBranchUpdate !== undefined &&
      updateExisting.predecessorRunId ===
        input.confirmExistingBranchUpdate.predecessorRunId &&
      updateExisting.expectedPriorHead.toLowerCase() ===
        input.confirmExistingBranchUpdate.expectedPriorHead.toLowerCase()
    );
  }

  return (
    expected.head === reviewed.head &&
    (parsed.data.reviewDigest === undefined ||
      "sha256:" + parsed.data.reviewDigest === reviewed.fingerprint) &&
    publication === (pullRequest ? "openPullRequest" : "promote") &&
    observedIntegration === integration &&
    ((!integration && !pullRequest) ||
      input.allowTargetDrift === true ||
      (pr?.baseCommit ?? expected.priorTarget) === input.reviewedTargetCommit)
  );
}

export async function latestWorkspacePublication(
  db: ExecutionDb,
  workspaceId: string,
) {
  const [publication] = await db
    .select({
      id: runPublications.id,
      generation: runPublications.generation,
      phase: runPublications.phase,
    })
    .from(runPublications)
    .where(eq(runPublications.workspaceId, workspaceId))
    .orderBy(desc(runPublications.generation))
    .limit(1);

  return publication;
}

export async function requireReleasedPublicationOwner(
  db: ExecutionDb,
  run: Run,
  workspace: Workspace,
): Promise<void> {
  const assignment = run.executionAssignmentId
    ? await getAssignmentById(db, run.executionAssignmentId)
    : null;

  if (
    assignment?.state !== "released" ||
    assignment.runId !== run.id ||
    assignment.executionHostId !== workspace.executionHostId ||
    assignment.executionWorkspaceId !== workspace.executionWorkspaceId
  )
    throw new MaisterError(
      "CONFLICT",
      "The retained workspace's original execution has not retired",
    );
}

export async function parkedPullRequestOwner(
  db: ExecutionDb,
  run: Run,
  workspace: Workspace,
  targetBranch: string,
) {
  const {
    executionHostId,
    executionWorkspaceId: handle,
    workspaceGeneration: generation,
    prNumber,
    prUrl,
  } = workspace;

  if (
    !executionHostId ||
    !handle ||
    !generation ||
    !prNumber ||
    !prUrl ||
    !run.projectId
  )
    throw new MaisterError("PRECONDITION", "An exact recorded PR is required", {
      details: { reason: "pr_missing" },
    });

  const reader = await requireWorkspaceReadOwner(db, executionHostId, {
    operation: "getWorkspacePullRequest",
    arguments: [
      handle,
      {
        generation,
        remoteId: run.projectId,
        number: prNumber,
        url: prUrl,
        baseRef: "refs/heads/" + targetBranch,
      },
    ],
  });
  const publication = await latestWorkspacePublication(db, workspace.id);

  return { reader, publication };
}

export async function readRetainedParkedPullRequestHead(
  db: ExecutionDb,
  run: Run,
  workspace: Workspace,
  targetBranch: string,
): Promise<string> {
  const { prNumber, prUrl } = workspace;

  if (!prNumber || !prUrl || !run.projectId)
    throw new MaisterError("PRECONDITION", "An exact recorded PR is required", {
      details: { reason: "pr_missing" },
    });

  await requireReleasedPublicationOwner(db, run, workspace);

  const { state, prHead, workspaceHead } =
    await readAddressedWorkspacePullRequest(db, workspace, {
      remoteId: run.projectId,
      number: prNumber,
      url: prUrl,
      baseRef: `refs/heads/${targetBranch}`,
    });

  if (state === "closed")
    throw new MaisterError(
      "PRECONDITION",
      "The recorded pull request is closed",
      {
        details: { reason: "pr_closed" },
      },
    );

  if (prHead !== workspaceHead)
    throw state === "merged"
      ? mergedPullRequestBehind({
          runId: run.id,
          prNumber,
          prHead,
          head: workspaceHead,
        })
      : new MaisterError(
          "PRECONDITION",
          "The recorded PR does not carry the retained workspace HEAD",
          {
            details: { reason: "publish_stale" },
          },
        );

  return workspaceHead;
}

export async function inspectAddressedPromotion(
  tx: ExecutionDb,
  observedRun: Run,
  workspace: Workspace,
  input: PromoteRunInput,
  ctx: PromoteRunContext,
): Promise<AddressedInspectionResult> {
  // Legacy callers lock the workspace first. Refuse contention instead of
  // waiting on a Run lock held by another lifecycle operation.
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, observedRun.id))
    .for("no key update", { noWait: true })
    .catch((cause: unknown) => {
      if (pgErrorOf(cause)?.code === "55P03")
        throw new MaisterError(
          "CONFLICT",
          "The Run is being changed by another operation",
          { cause },
        );
      throw cause;
    });

  if (
    !run?.projectId ||
    !run.taskId ||
    (run.status !== "Review" && run.status !== "Done") ||
    run.workspaceMode === "shared"
  )
    throw new MaisterError(
      "PRECONDITION",
      "The selected worktree requires a project task in Review",
    );

  const promotionRun: PromotionRun = { ...run, projectId: run.projectId };

  await ctx.authorize(promotionRun.projectId);
  await assertNativeProjectPublication(() => tx, promotionRun);
  assertNoLiveWorkbenchClaim(workspace);

  const project = await loadProject(tx, promotionRun.projectId);
  // Reconcile the exact previously claimed command after policy changes.
  // Its first send (including recovery) separately enforces live restrictions.
  const replay = workspace.promotionState === "claiming" || workspace.promotionState === "done";
  const policy = resolvePromotionPolicy({
    input,
    run: promotionRun,
    workspace,
    project: replay && project ? { ...project, deliveryPolicyRestrictions: null } : project,
  });
  const branchDelivery = policy.strategy === "publish_branch";
  const pullRequest = policy.strategy === "pull_request";
  const publishesSource = branchDelivery || pullRequest;
  const branchContinuationResolved = resolveConfirmedBranchContinuation({
    workspace,
    project,
    policy,
    input,
    ctx,
  });
  const branchContinuation = branchContinuationResolved?.witness ?? null;

  const integration =
    policy.strategy === "merge"
      ? "merge"
      : policy.strategy === "rebase_merge" ||
          policy.strategy === "ai_rebase_merge"
        ? "rebase"
        : undefined;

  if (
    (!branchContinuation &&
      (branchDelivery
        ? run.deliveryPolicySnapshot?.strategy !== "publish_branch"
        : (!integration && !pullRequest) || policy.push !== "on_success")) ||
    !isHumanPromotion(ctx) ||
    isUnattendedPromotion(input)
  )
    throw new MaisterError(
      "PRECONDITION",
      "Choose a manual delivery that publishes to the approved remote",
      {
        details: { reason: "workspace_protocol_unsupported" },
      },
    );

  const {
    executionHostId,
    executionWorkspaceId: handle,
    workspaceGeneration: generation,
  } = workspace;

  if (!executionHostId || !handle || !generation || !run.executionAssignmentId)
    throw new MaisterError(
      "PRECONDITION",
      "The Run has no retained addressed checkout",
    );

  // ADR-257 (T45a / EDGE-XRB-01): refuse hosts lacking workspace.retained.branch-update.v1
  // BEFORE any promotion claim or execution_commands insertion!
  if (branchContinuation) {
    await assertRetainedBranchUpdateSupported(tx, executionHostId);
  }

  const reviewed = input.reviewedSource;

  if (!reviewed)
    throw new MaisterError(
      "PRECONDITION",
      "Open Review and confirm the current source before publishing",
      { details: { reason: "review_source_required" } },
    );

  if (!branchDelivery && !input.reviewedTargetCommit)
    throw new MaisterError(
      "PRECONDITION",
      "Confirm the target commit from Review",
      {
        details: { reason: "reviewed_target_required" },
      },
    );

  const [previous] = await tx
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.kind, "workspace.publish"),
        eq(executionCommands.runId, run.id),
        eq(executionCommands.executionHostId, executionHostId),
        eq(executionCommands.targetSessionId, handle),
      ),
    )
    .orderBy(desc(sql`(${executionCommands.payload}->>'fence')::bigint`))
    .limit(1);

  const base: AddressedFlowBase = {
    run: promotionRun,
    workspace,
    resolvedMode: policy.strategy,
    responseMode: input.mode ?? policy.strategy,
    promotionMode: branchDelivery
      ? "publish_branch"
      : legacyPromotionModeFromStrategy(policy.strategy),
    policy,
    resolvedTarget: policy.targetBranch,
    baseCommit: workspace.baseCommit,
  };

  if (replay) {
    if (
      !previous ||
      previous.payload.claimId !== workspace.promotionAttemptId ||
      !workspace.promotionAttemptId ||
      workspace.promotionOwnerUserId !== ctx.sessionUser.id ||
      !previousPayloadMatches(
        previous.payload,
        reviewed,
        integration,
        pullRequest,
        input,
      ) ||
      workspace.targetBranch !== policy.targetBranch ||
      (branchDelivery && !workspace.branchDelivery?.target)
    )
      throw new MaisterError(
        "CONFLICT",
        "A different operation owns the addressed promotion",
      );

    return {
      replay: {
        ...base,
        attemptId: workspace.promotionAttemptId,
        addressedCommand: previous.id,
        ...(branchContinuation ? { branchContinuation } : {}),
      },
    };
  }

  if (run.status !== "Review")
    throw new MaisterError(
      "PRECONDITION",
      "Only a Run in Review can be published",
    );

  await assertAgentTaskPromotionResultReady(tx, promotionRun);

  const readiness = await assertEvidenceReady(run.id, "review", tx);

  if (!readiness.ready)
    throw new MaisterError(
      "PRECONDITION",
      "Required review evidence is incomplete",
      {
        details: { reasons: readiness.reasons },
      },
    );

  const pinned = branchDelivery ? workspace.branchDelivery?.target : null;
  const remote = branchContinuation
    ? branchContinuation.published.remote
    : publishesSource
      ? (pinned?.remote ?? workspace.publishedRemote ?? "origin")
      : "origin";

  if (remote !== "origin")
    throw new MaisterError(
      "PRECONDITION",
      "The selected supervisor requires the project's approved publication remote",
    );

  const remoteBranch = branchContinuation
    ? branchContinuation.published.branch
    : publishesSource
      ? (pinned?.remoteBranch ??
        (await publicBranchForPromotion(tx, base, project, remote)))
      : policy.targetBranch;
  const targetRef = `refs/heads/${remoteBranch}`;

  if (!isWorkspaceSourceRef(targetRef))
    throw new MaisterError("PRECONDITION", "Invalid publication branch");
  if (publishesSource || branchContinuation)
    assertDedicatedPublicBranch(remoteBranch, project?.mainBranch, workspace.baseBranch, policy.targetBranch);

  const assignment = await getAssignmentById(tx, run.executionAssignmentId);

  if (
    !assignment ||
    assignment.executionHostId !== executionHostId ||
    assignment.executionWorkspaceId !== handle ||
    assignment.runId !== run.id ||
    assignment.state !== "released"
  )
    throw new MaisterError(
      "CONFLICT",
      "Run execution must release the original workspace before publication",
    );

  if (
    !(await lockProjectWriteGrant(
      tx,
      promotionRun.projectId,
      ctx.sessionUser.id,
      ["promoteRun", "readRepoFiles"],
    ))
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Project publication access is no longer available",
    );

  const reader = await requireWorkspaceReadOwner(tx, executionHostId, {
    operation: "getWorkspacePublicationTarget",
    arguments: [
      handle,
      { generation, remoteId: promotionRun.projectId, targetRef },
    ],
  });
  const publication = await latestWorkspacePublication(tx, workspace.id);
  const witness = {
    reader,
    publication,
    policy,
    workspace,
    assignmentId: assignment.id,
    epoch: assignment.epoch,
    runId: run.id,
    taskId: run.taskId,
    review: run.reviewEnteredAt,
    hold: run.promotionHold,
    targetRef,
    projectId: promotionRun.projectId,
    mainBranch: project?.mainBranch,
    actor: ctx.sessionUser.id,
  };

  return {
    witness,
    assignment,
    run: promotionRun,
    workspace,
    project,
    base,
    integration,
    targetRef,
    policy,
    branchDelivery,
    pullRequest,
    remote,
    remoteBranch,
    reviewed,
    executionHostId,
    handle,
    generation,
    branchContinuation,
  };
}

export async function reserveAddressedPromotion(
  db: ExecutionDb,
  before: AddressedInspection,
  input: PromoteRunInput,
  ctx: PromoteRunContext,
): Promise<FlowClaim> {
  const {
    run,
    workspace,
    targetRef,
    policy,
    reviewed,
    branchDelivery,
    pullRequest,
    branchContinuation,
  } = before;
  const status = await readAddressedWorkspaceStatus(db, workspace);
  const head = status.workspace.observedCommit;

  if (
    status.workspace.mode !== "ownWorktree" ||
    status.workingTree !== "clean" ||
    !head
  )
    throw new MaisterError(
      "PRECONDITION",
      "Commit outstanding changes before publishing the addressed worktree",
      {
        details: { reason: "dirty_worktree" },
      },
    );

  const { fingerprint } = await readAddressedReviewFingerprint(db, workspace);

  if (reviewed.head !== head || reviewed.fingerprint !== fingerprint)
    throw new MaisterError(
      "CONFLICT",
      "The workspace changed after Review. Review its current changes before publishing.",
      { details: { reason: "review_source_changed" } },
    );

  const targetObservation = await readAddressedWorkspacePublicationTarget(
    db,
    workspace,
    { remoteId: run.projectId, targetRef },
  );
  const { priorTarget, reviewDigest } = targetObservation;

  if (!branchContinuation && (branchDelivery || pullRequest) && priorTarget !== null &&
      requiresNewPublication(run, workspace, before.remote, before.remoteBranch)) {
    throw new MaisterError(
      "CONFLICT",
      "Choose a new public branch for this correction",
      { details: { reason: "fresh_branch_required" } },
    );
  }

  if (
    targetObservation.workspaceHead !== head ||
    "sha256:" + reviewDigest !== fingerprint
  )
    stalePromotion();

  if (branchContinuation) {
    if (
      !priorTarget ||
      priorTarget.toLowerCase() !==
        branchContinuation.published.expectedPriorHead.toLowerCase()
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Existing published branch moved or disappeared before update",
        {
          details: {
            reason: priorTarget ? "target_ref_changed" : "target_ref_missing",
            expectedPriorHead: branchContinuation.published.expectedPriorHead,
            observedHead: priorTarget,
          },
        },
      );
    }
  }

  const baseRef = `refs/heads/${policy.targetBranch}`;
  const baseObservation =
    pullRequest || branchContinuation
      ? await readAddressedWorkspacePublicationTarget(db, workspace, {
          remoteId: run.projectId,
          targetRef: baseRef,
        })
      : targetObservation;

  if (
    baseObservation.workspaceHead !== head ||
    baseObservation.reviewDigest !== reviewDigest
  )
    stalePromotion();

  const canonicalTarget = baseObservation.priorTarget;

  const reviewedBase = input.reviewedTargetCommit ?? branchContinuation?.target.expectedTargetCommit;

  if (branchContinuation && (!canonicalTarget || canonicalTarget !== reviewedBase)) {
    throw new MaisterError(
      "PRECONDITION",
      "The integration target branch advanced after Review",
      { details: { reason: "target_drift" } },
    );
  }

  if (
    !branchDelivery &&
    (!canonicalTarget ||
      (!input.allowTargetDrift &&
        canonicalTarget !== input.reviewedTargetCommit))
  )
    throw new MaisterError(
      "PRECONDITION",
      "The target branch advanced after Review",
      {
        details: { reason: "target_drift" },
      },
    );

  return db.transaction(async (tx) => {
    const currentWorkspace = await loadPromotionWorkspaceForUpdate(tx, run);
    const current = await inspectAddressedPromotion(
      tx,
      run,
      currentWorkspace,
      input,
      ctx,
    );

    if ("replay" in current) return current.replay;
    if (!isDeepStrictEqual(before.witness, current.witness)) stalePromotion();

    const {
      assignment,
      executionHostId,
      handle,
      generation,
      remote,
      remoteBranch,
      integration,
      base,
      project,
    } = current;
    const attemptId = randomUUID();
    const updateExistingPayload = branchContinuation && canonicalTarget
      ? {
          mode: "existing_only" as const,
          predecessorRunId: branchContinuation.predecessor.runId,
          expectedPriorHead: branchContinuation.published.expectedPriorHead,
          baseRef,
          baseCommit: canonicalTarget,
          ...(branchContinuation.predecessor.pr
            ? {
                pullRequest: {
                  number: branchContinuation.predecessor.pr.number,
                  url: branchContinuation.predecessor.pr.url,
                  baseRef: branchContinuation.target.ref,
                },
              }
            : {}),
        }
      : undefined;
    const pr =
      !updateExistingPayload && pullRequest && canonicalTarget
        ? {
            baseRef,
            baseCommit: canonicalTarget,
            title: prTitle({ ...base, attemptId }),
            body: prBody(
              { ...base, attemptId },
              await closingReferenceForRun(tx, run, project ?? {}),
            ),
            draft: false,
          }
        : undefined;
    const target = { remote, remoteBranch };

    const fence = await nextRetainedWorkspaceFence(tx, executionHostId, handle);
    // The publication trigger must see the same active claim at command insertion.
    const commandId = randomUUID();
    const nextBranchDelivery = branchContinuation
      ? preserveBranchDeliveryWithWitness(workspace.branchDelivery, {
          target,
          error: null,
          continuationWitness: branchContinuation,
          continuationReceipt: buildContinuationReceipt({
            promotionAttemptId: attemptId,
            commandId,
            witness: branchContinuation,
            expectedNewHead: head,
            state: "claiming",
          }),
        })
      : branchDelivery
        ? { target, error: null }
        : undefined;

    await tx
      .update(workspaces)
      .set({
        promotionState: "claiming",
        promotionAttemptId: attemptId,
        promotionClaimedAt: new Date(),
        promotionOwnerUserId: ctx.sessionUser.id,
        promotionMode: base.promotionMode,
        targetBranch: policy.targetBranch,
        ...(nextBranchDelivery ? { branchDelivery: nextBranchDelivery } : {}),
      })
      .where(eq(workspaces.id, workspace.id));

    const repository = normalizePublicationOrigin(project?.repoUrl ?? project?.repoPath ?? "");
    const command = await insertCommand(tx, {
      id: commandId,
      runId: run.id,
      assignmentId: assignment.id,
      hostId: executionHostId,
      assignmentEpoch: assignment.epoch,
      kind: "workspace.publish",
      targetSessionId: handle,
      maxAttempts: 3,
      driverless: true,
      payload: {
        claimId: attemptId,
        deliveryPolicy: deliveryPolicyForRequest(policy),
        repositoryDigest: repository ? retryDigest(repository) : null,
        generation,
        fence,
        reviewDigest,
        ...(current.witness.reader.grant
          ? { grantRevision: current.witness.reader.grant }
          : {}),
        publication: updateExistingPayload
          ? "push"
          : pr
            ? "openPullRequest"
            : "promote",
        expected: { head, remoteId: run.projectId, targetRef, priorTarget },
        ...(updateExistingPayload
          ? { updateExisting: updateExistingPayload }
          : {}),
        ...(!updateExistingPayload && integration ? { integration } : {}),
        ...(pr ? { pullRequest: pr } : {}),
      },
    });

    log.info(
      {
        runId: run.id,
        generation,
        fence,
        strategy: policy.strategy,
        commandId: command.id,
        existingBranchUpdate: Boolean(updateExistingPayload),
      },
      "reviewed publication claimed",
    );

    return {
      ...base,
      workspace: nextBranchDelivery
        ? { ...workspace, branchDelivery: nextBranchDelivery }
        : workspace,
      attemptId,
      addressedCommand: command.id,
      ...(branchContinuation ? { branchContinuation } : {}),
    };
  });
}

export async function publishAddressedDelivery(
  db: ExecutionDb,
  claim: FlowClaim,
  commandId: string,
): Promise<WorkspaceDelivery> {
  const target: PublishedTarget | undefined =
    claim.workspace.branchDelivery?.target ?? undefined;
  const command = await getCommand(db, commandId);
  const request = RetainedWorkspacePublishSchema.safeParse(command?.payload);
  const isUpdateExisting =
    request.success && request.data.updateExisting !== undefined;

  if (
    !command ||
    command.runId !== claim.run.id ||
    command.kind !== "workspace.publish" ||
    command.payload.claimId !== claim.attemptId ||
    !request.success ||
    (isUpdateExisting
      ? request.data.publication !== "push" ||
        request.data.expected.targetRef !==
          `refs/heads/${target?.remoteBranch}`
      : (request.data.publication === "openPullRequest") !==
          (claim.resolvedMode === "pull_request") ||
        (request.data.pullRequest
          ? request.data.pullRequest.baseRef !==
            `refs/heads/${claim.resolvedTarget}`
          : request.data.expected.targetRef !==
            `refs/heads/${request.data.integration ? claim.resolvedTarget : target?.remoteBranch}`)) ||
    request.data.expected.remoteId !== claim.run.projectId ||
    request.data.generation !== claim.workspace.workspaceGeneration ||
    command.executionHostId !== claim.workspace.executionHostId ||
    command.targetSessionId !== claim.workspace.executionWorkspaceId
  )
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The retained publication claim is inconsistent",
    );

  const applied = await settleRetainedWorkspaceCommand(db, command);

  if (applied.state === "succeeded") {
    const git = applied.result?.git;
    const observed =
      typeof git === "object" && git !== null && "observedTarget" in git
        ? git.observedTarget
        : null;

    if (typeof observed !== "string" || !GIT_OBJECT_ID.test(observed))
      throw new MaisterError(
        "ACP_PROTOCOL",
        "The retained publication receipt has no verified target",
      );
    const remoteBranch = request.data.expected.targetRef.slice("refs/heads/".length);
    const published = {
      remote: "origin",
      remoteBranch,
      ...(typeof command.payload.repositoryDigest === "string"
        ? {
            source: {
              remote: "origin",
              branch: remoteBranch,
              head: observed,
              repositoryDigest: command.payload.repositoryDigest,
            },
          }
        : {}),
    };

    if (
      request.data.publication === "openPullRequest" ||
      request.data.updateExisting?.pullRequest !== undefined
    ) {
      const pr = WorkspacePublishedPullRequestSchema.safeParse(
        applied.result?.pullRequest,
      );

      if (
        !pr.success ||
        observed !== request.data.expected.head ||
        (request.data.updateExisting?.pullRequest &&
          (pr.data.number !== request.data.updateExisting.pullRequest.number ||
            pr.data.url !== request.data.updateExisting.pullRequest.url ||
            pr.data.reused !== true))
      )
        throw new MaisterError(
          "ACP_PROTOCOL",
          "The retained publication receipt has no verified PR",
        );

      if (claim.branchContinuation) {
        await db
          .update(workspaces)
          .set({
            branchDelivery: preserveBranchDeliveryWithWitness(
              claim.workspace.branchDelivery,
              {
                target: target ?? null,
                error: null,
                continuationWitness: claim.branchContinuation,
                continuationReceipt: buildContinuationReceipt({
                  promotionAttemptId: claim.attemptId,
                  commandId,
                  witness: claim.branchContinuation,
                  expectedNewHead: request.data.expected.head,
                  observedHead: observed,
                  confirmedPrUrl: pr.data.url,
                  confirmedPrNumber: pr.data.number,
                  state: "verified",
                }),
              },
            ),
          })
          .where(
            and(
              eq(workspaces.id, claim.workspace.id),
              eq(workspaces.promotionAttemptId, claim.attemptId),
            ),
          );
      }

      return {
        commit: observed,
        diffStat: null,
        publication: published,
        pullRequest: pr.data,
      };
    }

    if (claim.branchContinuation) {
      await db
        .update(workspaces)
        .set({
          branchDelivery: preserveBranchDeliveryWithWitness(
            claim.workspace.branchDelivery,
            {
              target: target ?? null,
              error: null,
              continuationWitness: claim.branchContinuation,
              continuationReceipt: buildContinuationReceipt({
                promotionAttemptId: claim.attemptId,
                commandId,
                witness: claim.branchContinuation,
                expectedNewHead: request.data.expected.head,
                observedHead: observed,
                state: "verified",
              }),
            },
          ),
        })
        .where(
          and(
            eq(workspaces.id, claim.workspace.id),
            eq(workspaces.promotionAttemptId, claim.attemptId),
          ),
        );
    }

    return {
      commit: observed,
      diffStat: claim.run.diffStat ?? null,
      ...(!request.data.integration && target ? { publication: published } : {}),
    };
  }

  const reason = applied.lastError?.details;
  const continuationFailureDelivery = claim.branchContinuation
    ? preserveBranchDeliveryWithWitness(claim.workspace.branchDelivery, {
        target: target ?? null,
        error: "The supervisor refused Git publication",
        continuationWitness: claim.branchContinuation,
        continuationReceipt: buildContinuationReceipt({
          promotionAttemptId: claim.attemptId,
          commandId,
          witness: claim.branchContinuation,
          expectedNewHead: request.data.expected.head,
          observedHead: null,
          state: "conflict",
          error: "The supervisor refused Git publication",
        }),
      })
    : claim.resolvedMode === "publish_branch"
      ? {
          target: target ?? null,
          error: "The supervisor refused Git publication",
        }
      : undefined;

  await markPromotionFailed(
    db,
    claim.workspace.id,
    claim.attemptId,
    continuationFailureDelivery,
  );
  throw new MaisterError("CONFLICT", "The supervisor refused Git publication", {
    details:
      typeof reason === "object" && reason !== null
        ? (reason as Record<string, unknown>)
        : {},
  });
}
