import "server-only";

import { assertIndependentPublicationAllowed } from "@/lib/workbench-git/branch-continuation";

import type { Db } from "@/lib/execution-host/db";
import type { SyncRunInput, SyncRunOutcome, SyncStrategy } from "./sync-target";
import type { SyncRef } from "./sync-ref";

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import pino from "pino";

import { and, eq, max, sql } from "drizzle-orm";

import { resolveSyncRef } from "./sync-ref";
import { requireWorkspaceReadOwner } from "@/lib/execution-host/workspace-read-authority";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { isWorkspaceSourceRef } from "../../../runtime/workspace-prepare";
import {
  executionCommands,
  projects,
  runSyncAttempts,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertNativeProjectPublication } from "@/lib/brain/knowledge-project-publication";
import { loadWorkbenchGitFacts } from "@/lib/workbench-git/facts";
import { deriveWorkbenchGitActions, gitActionRefusal } from "@/lib/workbench-git/policy";
import { publishedTarget } from "@/lib/workbench-git/publication";
import { promotionClaimTimeoutSeconds } from "@/lib/instance-config";
import { getAssignmentById } from "@/lib/execution-host/assignments";
import { insertCommand } from "@/lib/execution-host/commands";
import { RetainedWorkspaceSyncSchema, WorkspaceSyncResultSchema } from "@/lib/execution-host/workspace-prepare-schema";
import { authorizeFlowConflictHandoff, recordFlowConflictClaim } from "@/lib/runs/flow-pr-conflict";
import { startAddressedSyncResolver } from "@/lib/runs/sync-addressed-resolver";
import { requireReworkClaimOwner } from "@/lib/runs/rework-claim";
import {
  readAddressedWorkspacePublicationTarget,
  readAddressedWorkspaceStatus,
} from "@/lib/execution-host/workspace-preparation";
import {
  nextRetainedWorkspaceFence,
  settleRetainedWorkspaceCommand,
} from "@/lib/execution-host/workspace-retained-operation";

const log = pino({ name: "sync-addressed-workspace" });

function changedSource(): MaisterError {
  return new MaisterError("CONFLICT", "The retained sync source or destination changed during preflight", {
    details: { reason: "review_source_changed" },
  });
}

/** Sync a parked owned checkout through its durable manager claim and original supervisor. */
export async function syncAddressedWorkspace(input: {
  db: Db;
  operation: SyncRunInput;
  expectedStatus: string;
  strategy: SyncStrategy;
  target: SyncRef;
  mainBranch: string | null;
}): Promise<SyncRunOutcome> {
  const { db, operation, expectedStatus, strategy, target } = input;
  const { runId, actor, flowConflictWaitId } = operation;
  const human = actor.type === "user" ? actor.id : null;
  const flowConflict = actor.type === "system" && actor.id === null ? flowConflictWaitId : undefined;
  const wantsResolver = operation.agent ?? expectedStatus === "Review";
  if (operation.agent === true && expectedStatus !== "Review")
    throw new MaisterError(
      "PRECONDITION",
      "The sync resolver requires a Run in Review",
      { details: { reason: "agent_requires_review" } },
    );
  if (
    (!human && !flowConflict) ||
    (flowConflict && (strategy !== "merge" || operation.push !== false || !wantsResolver)) ||
    (operation.autoFinalize && !operation.approvedPromotion) ||
    (target.kind === "published" && target.remote !== "origin")
  )
    throw new MaisterError(
      "PRECONDITION",
      "Selected supervisor sync requires authority over the approved source",
      {
        details: { reason: "workspace_protocol_unsupported" },
      },
    );
  const targetRef = `refs/heads/${target.branch}`;
  if (!isWorkspaceSourceRef(targetRef))
    throw new MaisterError(
      "PRECONDITION",
      "The selected sync target is not an approved branch",
    );

  // Both database sections are short. Only the pinned owner observes Git in between.
  // Canonical lock order: workspaces FOR UPDATE -> runs FOR UPDATE.
  const inspect = async (tx: Db) => {
    const [workspace] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, runId))
      .for("update");
    const [run] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    if (
      !run?.projectId ||
      (run.runKind !== "flow" && run.runKind !== "agent") ||
      !run.executionAssignmentId ||
      run.status !== expectedStatus ||
      workspace?.ownershipKind !== "host_owned" ||
      workspace.removedAt ||
      !workspace.executionHostId ||
      !workspace.executionWorkspaceId ||
      !workspace.workspaceGeneration ||
      workspace.promotionState === "claiming" ||
      workspace.promotionState === "done"
    )
      throw new MaisterError(
        "CONFLICT",
        "The retained workspace changed before sync",
      );
    if (run.status === "HumanWorking")
      await requireReworkClaimOwner(runId, human, tx);
    const hostId = workspace.executionHostId;
    const handle = workspace.executionWorkspaceId;
    const generation = workspace.workspaceGeneration;
    const assignment = await getAssignmentById(tx, run.executionAssignmentId);
    if (
      assignment?.state !== "released" ||
      assignment.executionHostId !== hostId ||
      assignment.executionWorkspaceId !== handle ||
      assignment.runId !== runId
    )
      throw new MaisterError(
        "CONFLICT",
        "Sync requires the original workspace owner to have stopped",
      );

    // Addressed checkouts have no Web path. Keep the policy reads database-only.
    const facts = await loadWorkbenchGitFacts({ db: tx, run: { ...run, runKind: run.runKind }, workspace: null });
    const update = deriveWorkbenchGitActions({
      ...facts.policy, viewerUserId: human, addressedWorkspace: true, hasWorkspace: true,
      promotionState: workspace.promotionState,
      busy:
        facts.hasActiveAssignment ||
        facts.hasLiveSharedSibling ||
        Boolean(workspace.gitRecoveryClaim),
    }).find((action) => action.id === "update");
    if (!update?.enabled) throw gitActionRefusal(runId, "update", update?.disabledReason ?? "unsupported-status");

    const flowAuthorization = flowConflict
      ? await authorizeFlowConflictHandoff(tx, runId, flowConflict, operation.now?.() ?? new Date())
      : null;
    if (flowConflict && (!flowAuthorization || flowAuthorization.original.id !== assignment.id ||
      flowAuthorization.publication.baseRef !== targetRef ||
      flowAuthorization.publication.remoteName !== "origin"))
      throw new MaisterError("PRECONDITION", "Flow conflict sync authorization changed");

    const [project] = await tx.select({
      mainBranch: projects.mainBranch, strategy: projects.syncStrategyDefault,
      sourceRevision: projects.executionHostSourceRevision,
    }).from(projects).where(eq(projects.id, run.projectId)).for("share");
    if (!project) throw changedSource();
    const selected = resolveSyncRef(operation.onto ?? "target", runId, {
      ...workspace, targetBranch: operation.approvedPromotion?.targetBranch ?? workspace.targetBranch,
    }, project);
    if (project.mainBranch !== input.mainBranch || !isDeepStrictEqual(selected, target) ||
        strategy !== (operation.strategy ?? project.strategy ?? "rebase")) throw changedSource();
    if (human) await assertTaskLaunchUserAuthority(tx, run.projectId, human, ["promoteRun"]);
    const push = operation.push ?? (workspace.publishedBranch !== null || workspace.prUrl !== null);
    if (push) assertIndependentPublicationAllowed(workspace.branchDelivery);
    if (push) await assertNativeProjectPublication(() => tx, { ...run, projectId: run.projectId });
    if (workspace.lifecycleOperationState === "claiming") {
      const [pending] =
        workspace.lifecycleOperationName === "sync"
          ? await tx
              .select({
                command: executionCommands,
                actorId: runSyncAttempts.actorId,
              })
              .from(executionCommands)
              .innerJoin(
                runSyncAttempts,
                eq(
                  runSyncAttempts.id,
                  sql`${executionCommands.payload}->>'claimId'`,
                ),
              )
              .where(
                and(
                  eq(executionCommands.kind, "workspace.sync"),
                  eq(executionCommands.executionHostId, hostId),
                  eq(executionCommands.targetSessionId, handle),
                  eq(
                    runSyncAttempts.id,
                    workspace.lifecycleOperationAttemptId ?? "",
                  ),
                  eq(runSyncAttempts.strategy, strategy),
                  eq(runSyncAttempts.autoFinalize, operation.autoFinalize ?? false),
                  eq(runSyncAttempts.actorType, actor.type),
                  eq(executionCommands.executionAssignmentId, assignment.id),
                  eq(executionCommands.runId, runId),
                  sql`NOT (${executionCommands.payload} ? 'resolverProbeId' OR ${executionCommands.payload} ? 'resolver')`,
                  eq(runSyncAttempts.targetRef, target.label),
                ),
              )
          : [];
      const payload = pending && RetainedWorkspaceSyncSchema.parse(pending.command.payload);
      const originalIntent = payload?.resolverIntent;
      if (!workspace.branch) {
        throw new MaisterError(
          "PRECONDITION",
          "Sync requires a project workspace branch",
        );
      }
      const syncedWorkspace = { ...workspace, branch: workspace.branch };
      if (pending && pending.actorId === actor.id &&
        Boolean(originalIntent) === wantsResolver &&
        (!originalIntent || (originalIntent.runnerId === (operation.runnerId ?? null) &&
          originalIntent.flowConflictWaitId === flowConflict)) &&
        payload.generation === generation && payload.expected.targetRef === targetRef &&
        payload.expected.remoteId === run.projectId && Boolean(payload.publish) === push &&
        (!push || payload.publish?.targetRef === "refs/heads/" + publishedTarget(syncedWorkspace).remoteBranch) &&
        (!operation.approvedPromotion || (payload.expected.head === operation.approvedPromotion.head &&
          payload.expected.priorTarget === operation.approvedPromotion.targetSha && target.branch === operation.approvedPromotion.targetBranch)))
        return { pending: pending.command } as const;
      throw new MaisterError(
        "CONFLICT",
        "Another operation owns the retained workspace",
      );
    }

    const reader = await requireWorkspaceReadOwner(tx, hostId, {
      operation: "getWorkspacePublicationTarget", arguments: [handle, { generation, remoteId: run.projectId, targetRef }],
    });
    const witness = {
      reader, project, assignment: assignment.id, epoch: assignment.epoch, hostId, handle, generation,
      branch: workspace.branch, push, baseBranch: workspace.baseBranch, targetBranch: workspace.targetBranch, retainedFence: workspace.retainedFence,
      publishedRemote: workspace.publishedRemote, publishedBranch: workspace.publishedBranch, prUrl: workspace.prUrl,
      publication: flowAuthorization?.publication, promotionHold: run.promotionHold,
      policy: run.deliveryPolicySnapshot, root: run.rootRunId, parent: run.parentRunId, mode: run.workspaceMode,
    };
    return { witness, run: { ...run, projectId: run.projectId }, workspace, assignment, flowAuthorization } as const;
  };
  const snapshot = await db.transaction(inspect);
  const claim = async (before: Exclude<Awaited<ReturnType<typeof inspect>>, { pending: unknown }>) => {
    const { workspace, run, flowAuthorization } = before;
    const status = await readAddressedWorkspaceStatus(db, workspace);
    const head = status.workspace.observedCommit;
    if (
      !head ||
      status.workspace.mode !== "ownWorktree" ||
      status.workingTree !== "clean"
    )
      throw new MaisterError(
        "PRECONDITION",
        "Sync requires a clean owned workspace",
        { details: { reason: "dirty_worktree" } },
      );
    const observe = async (ref: string) => {
      const source = await readAddressedWorkspacePublicationTarget(
        db,
        workspace,
        {
          remoteId: run.projectId,
          targetRef: ref,
        },
      );
      if (source.workspaceHead !== head) throw changedSource();
      return source;
    };
    const targetObservation = await observe(targetRef);
    const observeOther = async (ref: string) => {
      if (ref === targetRef) return targetObservation;
      const other = await observe(ref);
      if (other.reviewDigest !== targetObservation.reviewDigest)
        throw changedSource();
      return other;
    };
    if (flowAuthorization) {
      const publication = flowAuthorization.publication;
      const { priorTarget: publishedHead } = await observeOther(
        publication.headRef,
      );
      if (
        publishedHead !== publication.sourceHead ||
        head !== publication.sourceHead
      )
        throw new MaisterError(
          "CONFLICT",
          "The Flow publication changed before conflict resolution",
        );
    }
    const { priorTarget } = targetObservation;
    if (!priorTarget)
      throw new MaisterError(
        "PRECONDITION",
        "The approved sync target does not exist",
        { details: { reason: "source_ref_unapproved" } },
      );
    if (operation.approvedPromotion &&
      (head !== operation.approvedPromotion.head ||
       target.branch !== operation.approvedPromotion.targetBranch ||
       priorTarget !== operation.approvedPromotion.targetSha))
      throw new MaisterError("CONFLICT", "The approved promotion source or target changed before sync",
        { details: { reason: "review_source_changed" } });
    let publish: { targetRef: string; priorTarget: string | null } | undefined;
    if (before.witness.push) {
      if (!workspace.branch)
        throw new MaisterError(
          "PRECONDITION",
          "Sync publication requires a project workspace branch",
        );
      const destination = publishedTarget({ ...workspace, branch: workspace.branch });
      const destinationRef = `refs/heads/${destination.remoteBranch}`;
      if (destination.remote !== "origin" || !isWorkspaceSourceRef(destinationRef) ||
        [input.mainBranch, workspace.baseBranch, workspace.targetBranch].includes(destination.remoteBranch))
        throw new MaisterError(
          "PRECONDITION",
          "Sync publication requires a dedicated branch on the approved remote",
          { details: { reason: "source_ref_unapproved" } },
        );
      const destinationTip = (await observeOther(destinationRef)).priorTarget;
      publish = { targetRef: destinationRef, priorTarget: destinationTip };
    }

    return db.transaction(async (tx) => {
      const current = await inspect(tx);
      if (current.pending) return current.pending;
      if (!isDeepStrictEqual(current.witness, before.witness)) throw changedSource();
      const { assignment } = current;
      const { hostId, handle, generation } = current.witness;
      const [latest] = await tx
        .select({ attempt: max(runSyncAttempts.attempt) })
        .from(runSyncAttempts)
        .where(eq(runSyncAttempts.runId, runId));
      // The wait already supplies an immutable UUID scoped to this Run.
      const claimId = flowConflict ?? randomUUID();
      if (flowConflict && (await tx.select({ id: runSyncAttempts.id }).from(runSyncAttempts)
        .where(eq(runSyncAttempts.id, claimId))).length)
        throw new MaisterError("CONFLICT", "Flow conflict sync was already claimed",
          { details: { reason: "flow_sync_already_claimed" } });
      const now = operation.now?.() ?? new Date();
      await tx.insert(runSyncAttempts).values({
        id: claimId,
        runId,
        workspaceId: workspace.id,
        attempt: (latest?.attempt ?? 0) + 1,
        strategy,
        mode: "mechanical",
        actorType: actor.type,
        actorId: human,
        autoFinalize: operation.autoFinalize ?? false,
        targetRef: target.label,
        targetSha: priorTarget,
        headShaBefore: head,
        createdAt: now,
        updatedAt: now,
      });
      if (flowAuthorization) await recordFlowConflictClaim(tx, flowAuthorization, claimId);
      await tx
        .update(workspaces)
        .set({
          lifecycleOperationState: "claiming",
          lifecycleOperationName: "sync",
          lifecycleOperationAttemptId: claimId,
          lifecycleOperationExpectedRunStatus: run.status,
          lifecycleOperationClaimedAt: now,
          lifecycleOperationLeaseExpiresAt: new Date(
            now.getTime() + promotionClaimTimeoutSeconds() * 1_000,
          ),
        })
        .where(eq(workspaces.id, workspace.id));
      return insertCommand(tx, {
        runId,
        hostId,
        targetSessionId: handle,
        assignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        kind: "workspace.sync",
        driverless: true,
        maxAttempts: 3,
        payload: {
          claimId,
          generation,
          fence: await nextRetainedWorkspaceFence(tx, hostId, handle),
          strategy,
          expected: { head, remoteId: run.projectId, targetRef, priorTarget },
          onConflict: "report",
          ...(wantsResolver ? { resolverIntent: {
            runnerId: operation.runnerId ?? null,
            ...(flowConflict ? { flowConflictWaitId: flowConflict } : {}),
          } } : {}),
          ...(publish ? { publish } : {}),
        },
      });
    });
  };
  const command = snapshot.pending ?? await claim(snapshot);
  log.info({ runId, commandId: command.id, strategy, wantsResolver, replay: !!snapshot.pending },
    "retained sync intent committed");
  const settled = await settleRetainedWorkspaceCommand(db, command);
  if (settled.state === "failed") {
    const refusal = settled.lastError as {
      code?: string;
      details?: { reason?: string };
    } | null;
    throw new MaisterError(
      refusal?.code === "CONFLICT" ? "CONFLICT" : "PRECONDITION",
      "The original supervisor refused the checkout update",
      { details: refusal?.details },
    );
  }
  const result = WorkspaceSyncResultSchema.strip().safeParse(settled.result);
  if (!result.success || typeof command.payload.claimId !== "string")
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The retained sync receipt is incomplete",
    );

  log.info({ runId, commandId: command.id, strategy, conflicts: result.data.conflictedFiles?.length ?? 0 },
    "retained sync result received");
  const resolver = await startAddressedSyncResolver(db, settled, operation);
  if (resolver) return resolver;

  return {
    attemptId: command.payload.claimId,
    outcome: result.data.conflictedFiles ? "conflict" : result.data.behind ? "synced" : "noop",
    behind: result.data.behind,
    pushed: result.data.publication !== undefined,
    conflictedFiles: result.data.conflictedFiles ?? [],
  };
}
