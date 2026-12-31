import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { QueryDb } from "./db";
import type {
  LifecycleOperationClaim,
  LifecycleOperationName,
  LifecycleOperationState,
  RecordArchiveInput,
  RecordDropInput,
  WorkbenchLifecycleDeps,
} from "./types";
import type { WorkbenchRunStatus } from "@/lib/workbench-lifecycle/policy";

import { randomUUID } from "node:crypto";

import { and, eq, gt, inArray, isNull } from "drizzle-orm";

import { assertCodeDeliveryAllowed } from "@/lib/agents/operational-guard";
import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import { lockScratchPublicationSource } from "@/lib/brain/knowledge-project-publication";
import {
  runs,
  scratchRuns,
  scratchTurnCheckpoints,
  workspaces,
} from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { MaisterError } from "@/lib/errors";
import { releaseAssignmentForRun } from "@/lib/execution-host";
import { deleteRunCheckpointRefs } from "@/lib/flows/graph/workspace-checkpoint";
import { promotionClaimTimeoutSeconds } from "@/lib/instance-config";
import { emitDelegatedReviewIfChild } from "@/lib/runs/delegated-review-emit";
import { closeFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import {
  RELEASED_LIFECYCLE_CLAIM,
  canReclaimLifecycle,
  promotionClaimIsLive,
} from "@/lib/runs/lifecycle-claim";
import { requireReworkClaimOwner } from "@/lib/runs/rework-claim";
import { requireRunProjectId } from "@/lib/runs/run-kind-invariants";
import { closeOpenScratchPermissions } from "@/lib/scratch-runs/open-permissions";
import {
  closeConditionWaitsForRun,
  queuedConditionResumeExists,
} from "@/lib/waits/close";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

import { log, STOP_STATUSES } from "./types";
import { db } from "./db";

export async function markLifecycleClaimFailed(args: {
  deps: WorkbenchLifecycleDeps;
  workspaceId: string;
  attemptId: string;
  err: unknown;
}): Promise<void> {
  if (
    args.err instanceof MaisterError &&
    args.err.code === "EXECUTOR_UNAVAILABLE"
  ) {
    return;
  }

  try {
    await args.deps.finalizeLifecycleOperation({
      workspaceId: args.workspaceId,
      attemptId: args.attemptId,
      state: "failed",
    });
  } catch (finalizeErr) {
    log.warn(
      {
        workspaceId: args.workspaceId,
        attemptId: args.attemptId,
        errorCode:
          finalizeErr instanceof MaisterError ? finalizeErr.code : "unknown",
      },
      "workbench lifecycle failure finalization failed",
    );
  }
}

export async function recordArchive(args: RecordArchiveInput): Promise<void> {
  const client = args.database ?? db();
  const rows = await client
    .update(workspaces)
    .set({
      archivedBranch: args.archivedBranch,
      archivedAt: args.archivedAt,
      archivedCommit: args.archivedCommit,
      preservationOutcome: args.preservationOutcome,
    })
    .where(
      and(
        eq(workspaces.id, args.workspaceId),
        eq(workspaces.lifecycleOperationAttemptId, args.attemptId),
        eq(workspaces.lifecycleOperationState, "claiming"),
        gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
      ),
    )
    .returning({ id: workspaces.id });

  if (rows.length === 0) {
    throw new MaisterError(
      "CONFLICT",
      `lifecycle operation claim lost before preservation recording: ${args.workspaceId}`,
    );
  }
}

export async function recordDrop(
  args: RecordDropInput & { conversationId?: string },
): Promise<void> {
  const client = args.database ?? db();

  await client.transaction(async (tx) => {
    // Follow claimLifecycleOperation's workspace -> Run order. The conditional
    // write below still validates the attempt and lease after both locks.
    await tx.select({ id: workspaces.id }).from(workspaces)
      .where(and(eq(workspaces.id, args.workspaceId), eq(workspaces.runId, args.runId)))
      .for("update");
    const runRows = await tx
      .select({
        id: runs.id,
        status: runs.status,
        conversationId: runs.agentConversationId,
        agentKind: runs.agentKind,
        resultContract: runs.resultContract,
      })
      .from(runs)
      .where(eq(runs.id, args.runId))
      .for("update");
    const run = runRows[0];

    if (!run) {
      throw new MaisterError(
        "PRECONDITION",
        `run not found while dropping workbench: ${args.runId}`,
      );
    }

    if (
      (run.conversationId ?? undefined) !== args.conversationId ||
      (run.conversationId &&
        (args.removalKind !== "retention_gc" ||
          args.nextRunStatus !== null ||
          args.preservationOutcome !== "not_needed" ||
          args.archivedBranch ||
          args.archivedCommit ||
          !args.onRemoved))
    )
      throw new MaisterError(
        "PRECONDITION",
        "Private workspace removal requires both verified receipts",
      );

    if (run.status !== args.expectedRunStatus) {
      log.warn(
        {
          runId: args.runId,
          expectedRunStatus: args.expectedRunStatus,
          actualRunStatus: run.status,
        },
        "[FIX:M27] workbench drop refused stale run status update",
      );

      throw new MaisterError(
        "CONFLICT",
        `run ${args.runId} changed status while dropping workbench`,
      );
    }

    const workspaceRows = await tx
      .update(workspaces)
      .set({
        removedAt: args.removedAt,
        archivedBranch: args.archivedBranch,
        archivedAt: args.archivedAt,
        archivedCommit: args.archivedCommit,
        preservationOutcome: args.preservationOutcome,
        removalKind: args.removalKind,
        ...RELEASED_LIFECYCLE_CLAIM,
      })
      .where(
        and(
          eq(workspaces.id, args.workspaceId),
          eq(workspaces.runId, args.runId),
          isNull(workspaces.removedAt),
          eq(workspaces.lifecycleOperationState, "claiming"),
          eq(workspaces.lifecycleOperationAttemptId, args.attemptId),
          gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
        ),
      )
      .returning({
        parentRepoPath: workspaces.parentRepoPath,
        ownershipKind: workspaces.ownershipKind,
      });

    if (workspaceRows.length === 0) {
      throw new MaisterError(
        "PRECONDITION",
        `workspace not found or already removed while dropping workbench: ${args.workspaceId}`,
      );
    }

    if (args.nextRunStatus !== null) {
      const updatedRunRows = await tx
        .update(runs)
        .set({
          status: args.nextRunStatus,
          currentStepId: null,
          endedAt: args.removedAt,
          resumeRequestedAt: null,
        })
        .where(eq(runs.id, args.runId))
        .returning({
          id: runs.id,
          projectId: runs.projectId,
          taskId: runs.taskId,
          flowId: runs.flowId,
          runKind: runs.runKind,
          parentRunId: runs.parentRunId,
        });

      if (updatedRunRows.length === 0) {
        throw new MaisterError(
          "PRECONDITION",
          `run not found while updating drop status: ${args.runId}`,
        );
      }

      if (updatedRunRows[0].runKind === "flow")
        await closeFlowNodeQuestions(tx, args.runId, "workbench removed");

      if (args.runKind === "scratch") {
        const scratchRows = await tx
          .update(scratchRuns)
          .set({
            dialogStatus: "Abandoned",
            updatedAt: args.removedAt,
          })
          .where(eq(scratchRuns.runId, args.runId))
          .returning({ runId: scratchRuns.runId });

        if (scratchRows.length === 0) {
          throw new MaisterError(
            "PRECONDITION",
            `scratch run row not found while dropping workbench: ${args.runId}`,
          );
        }
        await closeOpenScratchPermissions(tx, args.runId, args.removedAt);
      }

      // Workbench targets always carry a project (ADR-097); narrow for emit.
      const eventProjectId = requireRunProjectId(
        updatedRunRows[0].projectId,
        args.runId,
      );

      if (args.nextRunStatus === "Abandoned") {
        await emitWebhookEvent({
          db: tx,
          type: "run.abandoned",
          projectId: eventProjectId,
          runId: args.runId,
          data: { source: "workbench" },
        });
        await emitDomainEvent({
          db: tx,
          kind: "run.abandoned",
          projectId: eventProjectId,
          runId: args.runId,
          taskId: updatedRunRows[0].taskId,
          actor: { type: "system", id: null },
          parentRunId: updatedRunRows[0].parentRunId,
          cause: { code: null, reason: "workbench", source: "workbench" },
          payload: {
            runId: args.runId,
            taskId: updatedRunRows[0].taskId,
            flowId: updatedRunRows[0].flowId,
            runKind: updatedRunRows[0].runKind,
            reason: "workbench",
          },
        });
      } else if (args.nextRunStatus === "Review") {
        await emitWebhookEvent({
          db: tx,
          type: "run.review",
          projectId: eventProjectId,
          runId: args.runId,
          data: { source: "workbench" },
        });
      }
    }
    await args.onRemoved?.(tx);
    // Explicit removals bypass retention GC. Keep the verified removal claim retryable until its refs are gone.
    const removed = workspaceRows[0];

    if (
      args.runKind === "scratch" &&
      args.removalKind !== "retention_gc" &&
      removed.ownershipKind === "legacy_path" &&
      removed.parentRepoPath
    ) {
      const [checkpoint] = await tx
        .select({ runId: scratchTurnCheckpoints.runId })
        .from(scratchTurnCheckpoints)
        .where(eq(scratchTurnCheckpoints.runId, args.runId))
        .limit(1);

      if (checkpoint) {
        await deleteRunCheckpointRefs(removed.parentRepoPath, args.runId, [
          "checkpoints",
        ]);
      }
    }
  });
}

export async function markRunStoppedAndCloseAssignments(args: {
  runId: string;
  endedAt: Date;
  reason: string;
  expectedRunStatus?: "Pending";
}): Promise<void> {
  await db().transaction((tx) => recordProjectRunStopped(tx, args));
}

/** Apply the shared project Flow stop-to-Review transition in the caller's owner transaction. */
export async function recordProjectRunStopped(
  tx: QueryDb,
  args: Readonly<{
    runId: string;
    endedAt: Date;
    reason: string;
    expectedRunStatus?: "Pending";
    addressedOwner?: Readonly<{
      assignmentId: string;
      status: (typeof runs.$inferSelect)["status"];
    }>;
  }>,
): Promise<void> {
  const rows = await tx
    .update(runs)
    .set({
      status: "Review",
      currentStepId: null,
      endedAt: args.endedAt,
      // ADR-126 T8: a manual-takeover return is a fresh Review entry — restart
      // the auto-promotion grace window.
      reviewEnteredAt: args.endedAt,
    })
    .where(
      and(
        eq(runs.id, args.runId),
        args.addressedOwner
          ? and(
              eq(runs.executionAssignmentId, args.addressedOwner.assignmentId),
              eq(runs.status, args.addressedOwner.status),
            )
          : args.expectedRunStatus === "Pending"
            ? and(
                eq(runs.status, args.expectedRunStatus),
                eq(runs.runKind, "flow"),
                queuedConditionResumeExists(runs.id),
              )
            : inArray(runs.status, STOP_STATUSES),
      ),
    )
    .returning({
      id: runs.id,
      projectId: runs.projectId,
      taskId: runs.taskId,
      flowId: runs.flowId,
      runKind: runs.runKind,
      parentRunId: runs.parentRunId,
    });

  if (rows.length === 0) {
    throw new MaisterError(
      "CONFLICT",
      `run ${args.runId} was not in a stoppable state`,
    );
  }

  // ADR-166 D7: the stop ends the run's driver generation.
  if (rows[0].runKind === "flow" && rows[0].projectId) {
    await closeConditionWaitsForRun(tx, args.runId, "run_stopped");
    await closeFlowNodeQuestions(tx, args.runId, args.reason);
  }
  await releaseAssignmentForRun(tx, args.runId, "stopped");

  await systemCloseActiveAssignmentsForRun({
    db: tx,
    runId: args.runId,
    reason: args.reason,
  });

  await emitWebhookEvent({
    db: tx,
    type: "run.review",
    projectId: requireRunProjectId(rows[0].projectId, args.runId),
    runId: args.runId,
    data: { source: "workbench" },
  });
  // ADR-163: an operator stop parks a delegated child in Review too, and a
  // Review nothing announces leaves its parent waiting forever. The cause
  // keeps the as-plan auto-promote from reading the stop as a completion.
  await emitDelegatedReviewIfChild(tx, {
    runId: args.runId,
    projectId: requireRunProjectId(rows[0].projectId, args.runId),
    taskId: rows[0].taskId,
    flowId: rows[0].flowId,
    runKind: rows[0].runKind,
    parentRunId: rows[0].parentRunId,
    cause: "operator_stop",
  });
}

export async function claimLifecycleOperation(args: {
  onAdmission?: (tx: ExecutionDb) => Promise<void>;
  conversationId?: string;
  database?: QueryDb;
  runId: string;
  workspaceId: string;
  operation: LifecycleOperationName;
  expectedRunStatus: WorkbenchRunStatus;
  // The acting user, whose `HumanWorking` claim must still be theirs under the
  // run lock; omitted by a system caller (GC, the reconciler recording a
  // vanished tree), which the policy never gated on the claim's owner.
  actorUserId?: string | null;
  replay?: {
    attemptId: string;
    assertOwner(tx: QueryDb): Promise<void>;
  };
}): Promise<LifecycleOperationClaim> {
  const client = args.database ?? db();

  return client.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: workspaces.id,
        removedAt: workspaces.removedAt,
        lifecycleOperationAttemptId: workspaces.lifecycleOperationAttemptId,
        lifecycleOperationName: workspaces.lifecycleOperationName,
        lifecycleOperationState: workspaces.lifecycleOperationState,
        lifecycleOperationLeaseExpiresAt:
          workspaces.lifecycleOperationLeaseExpiresAt,
        prUrl: workspaces.prUrl,
        promotionState: workspaces.promotionState,
        promotionClaimedAt: workspaces.promotionClaimedAt,
      })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.id, args.workspaceId),
          eq(workspaces.runId, args.runId),
        ),
      )
      .for("update");
    const workspace = rows[0];

    if (!workspace) {
      throw new MaisterError(
        "PRECONDITION",
        `workspace not found for lifecycle operation: ${args.workspaceId}`,
      );
    }

    if (args.operation === "prOpen" && workspace.promotionState === "done" && workspace.prUrl) {
      throw new MaisterError(
        "CONFLICT",
        "The completed promotion already has a pull request",
        { details: { reason: "promoted" } },
      );
    }

    const requiresLiveTree =
      args.operation === "exportBranch" ||
      args.operation === "snapshotCommit" ||
      args.operation === "handoffBranch" ||
      args.operation === "sync" ||
      args.operation === "discardChanges" ||
      args.operation === "prOpen";

    if (requiresLiveTree && workspace.removedAt !== null) {
      log.warn(
        {
          runId: args.runId,
          workspaceId: args.workspaceId,
          operation: args.operation,
        },
        "[FIX:ADR-228] workbench lifecycle claim refused: workspace removed",
      );

      throw new MaisterError(
        "PRECONDITION",
        `workspace for run ${args.runId} has already been removed`,
        { details: { reason: "workspace_removed" } },
      );
    }

    const sameOperation =
      args.replay &&
      workspace.lifecycleOperationAttemptId === args.replay.attemptId &&
      workspace.lifecycleOperationName === args.operation;

    if (!sameOperation && !canReclaimLifecycle(workspace)) {
      throw new MaisterError(
        "CONFLICT",
        `lifecycle operation already in progress for run ${args.runId}`,
        { details: { reason: "busy" } },
      );
    }

    // ADR-181 C26: a live PROMOTION claim owns the tree too (a rebase_merge
    // rebasing it, a PR push) — one writer per worktree, both directions.
    if (promotionClaimIsLive(workspace)) {
      throw new MaisterError(
        "CONFLICT",
        `a promotion is in progress for run ${args.runId}`,
        { details: { reason: "busy" } },
      );
    }

    // The operation was admitted on the status its caller read; decide on the
    // status under the run's own lock, or a recover that flipped `Crashed ->
    // Running` in between hands the tree to an agent AND this operation. Claim,
    // sync and recordDrop all take the workspace lock before the Run lock.
    const runRows = await tx
      .select({
        id: runs.id,
        status: runs.status,
        runKind: runs.runKind,
        conversationId: runs.agentConversationId,
        agentKind: runs.agentKind,
        resultContract: runs.resultContract,
      })
      .from(runs)
      .where(eq(runs.id, args.runId))
      .for("update");
    const runStatus = runRows[0]?.status ?? null;

    if (
      (runRows[0]?.conversationId ?? undefined) !== args.conversationId ||
      (args.conversationId &&
        (args.operation !== "retention_gc" ||
          !args.onAdmission ||
          args.actorUserId))
    )
      throw new MaisterError(
        "PRECONDITION",
        "Private workspace reclamation requires the settled turn owner",
      );

    if (
      runRows[0] &&
      args.operation !== "retention_gc" &&
      args.operation !== "reconciliation"
    )
      assertCodeDeliveryAllowed(runRows[0], args.operation);

    if (runStatus !== args.expectedRunStatus) {
      log.warn(
        {
          runId: args.runId,
          operation: args.operation,
          expectedRunStatus: args.expectedRunStatus,
          runStatus,
        },
        "workbench lifecycle claim refused: the run's status moved",
      );

      throw new MaisterError(
        "CONFLICT",
        `run ${args.runId} is ${runStatus ?? "missing"}, not ${args.expectedRunStatus} — another operation moved it`,
        { details: { reason: "busy" } },
      );
    }

    if (runStatus === "HumanWorking" && args.actorUserId !== undefined) {
      await requireReworkClaimOwner(args.runId, args.actorUserId, tx);
    }

    if (
      runRows[0]?.runKind === "scratch" &&
      (args.operation === "exportBranch" ||
        args.operation === "handoffBranch" ||
        args.operation === "prOpen")
    )
      await lockScratchPublicationSource(tx, args.runId);

    if (args.replay) await args.replay.assertOwner(tx);
    await args.onAdmission?.(tx);
    const attemptId = args.replay?.attemptId ?? randomUUID();
    const claimedAt = new Date();
    const leaseExpiresAt = new Date(
      claimedAt.getTime() + promotionClaimTimeoutSeconds() * 1000,
    );

    await tx
      .update(workspaces)
      .set({
        lifecycleOperationState: "claiming",
        lifecycleOperationClaimedAt: claimedAt,
        lifecycleOperationLeaseExpiresAt: leaseExpiresAt,
        lifecycleOperationAttemptId: attemptId,
        lifecycleOperationName: args.operation,
        lifecycleOperationExpectedRunStatus: args.expectedRunStatus,
      })
      .where(eq(workspaces.id, args.workspaceId));

    log.debug(
      {
        runId: args.runId,
        workspaceId: args.workspaceId,
        operation: args.operation,
        attemptId,
      },
      "workbench lifecycle operation claimed",
    );

    return { attemptId, leaseExpiresAt };
  });
}

export async function renewLifecycleOperationLease(args: {
  database?: QueryDb;
  workspaceId: string;
  attemptId: string;
}): Promise<LifecycleOperationClaim> {
  const client = args.database ?? db();
  const leaseExpiresAt = new Date(
    Date.now() + promotionClaimTimeoutSeconds() * 1000,
  );
  const rows = await client
    .update(workspaces)
    .set({ lifecycleOperationLeaseExpiresAt: leaseExpiresAt })
    .where(
      and(
        eq(workspaces.id, args.workspaceId),
        eq(workspaces.lifecycleOperationState, "claiming"),
        eq(workspaces.lifecycleOperationAttemptId, args.attemptId),
        gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
      ),
    )
    .returning({ id: workspaces.id });

  if (rows.length === 0) {
    throw new MaisterError(
      "CONFLICT",
      `lifecycle operation lease lost for workspace ${args.workspaceId}`,
    );
  }

  return { attemptId: args.attemptId, leaseExpiresAt };
}

export async function finalizeLifecycleOperation(args: {
  database?: QueryDb;
  workspaceId: string;
  attemptId: string;
  state: LifecycleOperationState;
  handoff?: {
    branch: string;
    remote: string;
    at: Date;
  };
}): Promise<void> {
  const client = args.database ?? db();
  const update =
    args.state === "done"
      ? {
          ...RELEASED_LIFECYCLE_CLAIM,
          ...(args.handoff
            ? {
                handoffBranch: args.handoff.branch,
                handoffRemote: args.handoff.remote,
                handoffAt: args.handoff.at,
              }
            : {}),
        }
      : {
          lifecycleOperationState: "failed",
          lifecycleOperationClaimedAt: null,
          lifecycleOperationLeaseExpiresAt: null,
          lifecycleOperationAttemptId: args.attemptId,
        };

  const rows = await client
    .update(workspaces)
    .set(update)
    .where(
      and(
        eq(workspaces.id, args.workspaceId),
        eq(workspaces.lifecycleOperationAttemptId, args.attemptId),
        ...(args.state === "done"
          ? [
              eq(workspaces.lifecycleOperationState, "claiming"),
              gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
            ]
          : []),
      ),
    )
    .returning({ id: workspaces.id });

  if (rows.length === 0) {
    throw new MaisterError(
      "CONFLICT",
      `lifecycle operation claim lost for workspace ${args.workspaceId}`,
    );
  }

  log.debug(
    {
      workspaceId: args.workspaceId,
      attemptId: args.attemptId,
      state: args.state,
    },
    "workbench lifecycle operation finalized",
  );
}
