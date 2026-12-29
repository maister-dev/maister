import "server-only";

import type { Project, Run, Workspace } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type {
  DeliveryPolicy,
  EffectivePromotionMode,
  LegacyPromotionMode,
} from "@/lib/runs/delivery-policy";
import type { ReviewedPromotionSource } from "@/lib/runs/promotion-operation";
import type { PublishedTarget } from "@/lib/workbench-git/publication";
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
import { isWorkspaceSourceRef } from "../../../../runtime/workspace-prepare";

import {
  assertAgentTaskPromotionResultReady,
  loadProject,
  loadPromotionWorkspaceForUpdate,
  markPromotionFailed,
  prBody,
  prTitle,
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
import { legacyPromotionModeFromStrategy } from "@/lib/runs/delivery-policy";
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
  } = parsed.data;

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
  const policy = resolvePromotionPolicy({
    input,
    run: promotionRun,
    workspace,
    project,
  });
  const branchDelivery = policy.strategy === "publish_branch";
  const pullRequest = policy.strategy === "pull_request";
  const publishesSource = branchDelivery || pullRequest;
  const integration =
    policy.strategy === "merge"
      ? "merge"
      : policy.strategy === "rebase_merge" ||
          policy.strategy === "ai_rebase_merge"
        ? "rebase"
        : undefined;

  if (
    (branchDelivery
      ? run.deliveryPolicySnapshot?.strategy !== "publish_branch"
      : (!integration && !pullRequest) || policy.push !== "on_success") ||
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

  if (
    workspace.promotionState === "claiming" ||
    workspace.promotionState === "done"
  ) {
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
  const remote = publishesSource
    ? (pinned?.remote ?? workspace.publishedRemote ?? "origin")
    : "origin";

  if (remote !== "origin")
    throw new MaisterError(
      "PRECONDITION",
      "The selected supervisor requires the project's approved publication remote",
    );

  const remoteBranch = publishesSource
    ? (pinned?.remoteBranch ??
      (await publicBranchForPromotion(tx, base, project, remote)))
    : policy.targetBranch;
  const targetRef = `refs/heads/${remoteBranch}`;

  if (
    !isWorkspaceSourceRef(targetRef) ||
    (publishesSource &&
      [project?.mainBranch, workspace.baseBranch, policy.targetBranch].includes(
        remoteBranch,
      ))
  )
    throw new MaisterError(
      "PRECONDITION",
      "Select a dedicated public branch for this Run",
    );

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

  if (
    targetObservation.workspaceHead !== head ||
    "sha256:" + reviewDigest !== fingerprint
  )
    stalePromotion();

  const baseRef = `refs/heads/${policy.targetBranch}`;
  const baseObservation = pullRequest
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
    const pr =
      pullRequest && canonicalTarget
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

    await tx
      .update(workspaces)
      .set({
        promotionState: "claiming",
        promotionAttemptId: attemptId,
        promotionClaimedAt: new Date(),
        promotionOwnerUserId: ctx.sessionUser.id,
        promotionMode: base.promotionMode,
        targetBranch: policy.targetBranch,
        ...(branchDelivery ? { branchDelivery: { target, error: null } } : {}),
      })
      .where(eq(workspaces.id, workspace.id));

    const fence = await nextRetainedWorkspaceFence(tx, executionHostId, handle);
    const command = await insertCommand(tx, {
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
        generation,
        fence,
        reviewDigest,
        ...(current.witness.reader.grant
          ? { grantRevision: current.witness.reader.grant }
          : {}),
        publication: pr ? "openPullRequest" : "promote",
        expected: { head, remoteId: run.projectId, targetRef, priorTarget },
        ...(integration ? { integration } : {}),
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
      },
      "reviewed publication claimed",
    );

    return {
      ...base,
      workspace: branchDelivery
        ? { ...workspace, branchDelivery: { target, error: null } }
        : workspace,
      attemptId,
      addressedCommand: command.id,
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

  if (
    !command ||
    command.runId !== claim.run.id ||
    command.kind !== "workspace.publish" ||
    command.payload.claimId !== claim.attemptId ||
    !request.success ||
    (request.data.publication === "openPullRequest") !==
      (claim.resolvedMode === "pull_request") ||
    (request.data.pullRequest
      ? request.data.pullRequest.baseRef !==
        `refs/heads/${claim.resolvedTarget}`
      : request.data.expected.targetRef !==
        `refs/heads/${request.data.integration ? claim.resolvedTarget : target?.remoteBranch}`) ||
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

    if (request.data.publication === "openPullRequest") {
      const pr = WorkspacePublishedPullRequestSchema.safeParse(
        applied.result?.pullRequest,
      );

      if (!pr.success || observed !== request.data.expected.head)
        throw new MaisterError(
          "ACP_PROTOCOL",
          "The retained publication receipt has no verified PR",
        );

      return {
        commit: observed,
        diffStat: null,
        publication: {
          remote: "origin",
          remoteBranch: request.data.expected.targetRef.slice(
            "refs/heads/".length,
          ),
        },
        pullRequest: pr.data,
      };
    }

    return {
      commit: observed,
      diffStat: claim.run.diffStat ?? null,
      ...(!request.data.integration && target ? { publication: target } : {}),
    };
  }

  const reason = applied.lastError?.details;

  await markPromotionFailed(
    db,
    claim.workspace.id,
    claim.attemptId,
    claim.resolvedMode !== "publish_branch"
      ? undefined
      : {
          target: target ?? null,
          error: "The supervisor refused Git publication",
        },
  );
  throw new MaisterError("CONFLICT", "The supervisor refused Git publication", {
    details:
      typeof reason === "object" && reason !== null
        ? (reason as Record<string, unknown>)
        : {},
  });
}
