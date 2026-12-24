import "server-only";

import type {
  ArchiveWorkbenchResult,
  DropWorkbenchResult,
  LifecycleContext,
  WorkbenchLifecycleDeps,
  WorkbenchLifecycleOptions,
} from "./types";

import {
  addressedArchiveResult,
  disposeAddressedWorkbench,
  findAddressedWorkbench,
  prepareWorkspaceRemoval,
  removeAddressedWorkbench,
} from "./addressed-disposal";
import { markLifecycleClaimFailed } from "./claims";
import {
  authorizeLifecycleRun,
  isReplayableRemoval,
  loadAuthorizedContextForUser,
  loadTokenScopedContext,
  requireActionAllowed,
  requireWorkspaceRecord,
  throwRemovedWorkspaceConflict,
} from "./context";
import { db } from "./db";
import { depsFromOptions } from "./deps";
import { log } from "./types";

import { MaisterError } from "@/lib/errors";
import { requireRunProjectId } from "@/lib/runs/run-kind-invariants";
import { assertScratchRunVisibleForActor } from "@/lib/scratch-runs/visibility";

export async function archiveWorkbench(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<ArchiveWorkbenchResult> {
  const deps = depsFromOptions(options);

  const sessionUser = await deps.requireActiveSession();

  if (!options?.deps) {
    const client = db();
    const addressed = await findAddressedWorkbench(client, runId);

    if (addressed) {
      await authorizeLifecycleRun(
        deps,
        runId,
        requireRunProjectId(addressed.projectId, runId),
        "recoverRun",
        sessionUser.id,
      );

      const receipt = await disposeAddressedWorkbench(client, addressed, {
        kind: "archive",
        actorUserId: sessionUser.id,
      });

      return addressedArchiveResult(runId, receipt);
    }
  }

  const ctx = await loadAuthorizedContextForUser(
    deps,
    runId,
    "recoverRun",
    sessionUser.id,
  );

  return archiveWorkbenchForCtx(runId, ctx, deps, {
    allowPausedBudgetRun: options?.allowPausedBudgetRun,
  });
}

export async function archiveWorkbenchForCtx(
  runId: string,
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
  options?: { allowPausedBudgetRun?: boolean },
): Promise<ArchiveWorkbenchResult> {
  const workspaceRecord = requireWorkspaceRecord(ctx);

  if (workspaceRecord.removedAt !== null) {
    if (isReplayableRemoval(workspaceRecord, "archive")) {
      return {
        ok: true,
        runId,
        operation: "archive",
        runStatus: ctx.run.status,
        workspaceRemoved: true,
        idempotent: true,
        preservationOutcome: workspaceRecord.preservationOutcome,
        archived: workspaceRecord.preservationOutcome !== "not_needed",
        archivedBranch: workspaceRecord.archivedBranch,
        snapshotted: workspaceRecord.preservationOutcome === "snapshot_created",
      };
    }

    return throwRemovedWorkspaceConflict(workspaceRecord);
  }

  requireActionAllowed(ctx, "archive", options);

  const workspace = workspaceRecord;

  log.info(
    {
      runId,
      workspaceId: workspace.id,
      operation: "archive",
      expectedRunStatus: ctx.run.status,
    },
    "workbench lifecycle removal started",
  );
  const claim = await deps.claimLifecycleOperation({
    runId,
    workspaceId: workspace.id,
    operation: "archive",
    expectedRunStatus: ctx.run.status,
    actorUserId: ctx.viewerUserId ?? null,
  });

  try {
    const removal = await prepareWorkspaceRemoval({
      runId,
      ctx,
      workspace,
      attemptId: claim.attemptId,
      deps,
    });

    await deps.assertWorkspaceRemovalAllowed({
      run: ctx.run,
      workspace,
    });

    await deps.renewLifecycleOperationLease({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
    });

    if (removal.worktreePresent) {
      await deps.removeOwnedWorktree({
        projectRepoPath: workspace.parentRepoPath,
        worktreePath: workspace.worktreePath,
        allowedRoot: deps.worktreesRoot(),
        force: true,
      });
    } else {
      log.info(
        { runId, workspaceId: workspace.id, operation: "archive" },
        "workbench lifecycle finalized removal after filesystem recovery",
      );
    }

    const removedAt = new Date();

    await deps.recordDrop({
      runId,
      runKind: ctx.run.runKind,
      workspaceId: workspace.id,
      removedAt,
      expectedRunStatus: ctx.run.status,
      nextRunStatus: null,
      archivedBranch: removal.preservation.archivedBranch,
      archivedAt: removal.preservation.archivedAt,
      archivedCommit: removal.preservation.archivedCommit,
      preservationOutcome: removal.preservation.preservationOutcome,
      removalKind: "archive",
      attemptId: claim.attemptId,
    });

    log.info(
      {
        runId,
        workspaceId: workspace.id,
        operation: "archive",
        attemptId: claim.attemptId,
        preservationOutcome: removal.preservation.preservationOutcome,
      },
      "workbench lifecycle removal completed",
    );

    return {
      ok: true,
      runId,
      operation: "archive",
      runStatus: ctx.run.status,
      workspaceRemoved: true,
      idempotent: false,
      preservationOutcome: removal.preservation.preservationOutcome,
      archived: removal.preservation.preservationOutcome !== "not_needed",
      archivedBranch: removal.preservation.archivedBranch,
      snapshotted:
        removal.preservation.preservationOutcome === "snapshot_created",
    };
  } catch (err) {
    log.warn(
      {
        runId,
        workspaceId: workspace.id,
        operation: "archive",
        attemptId: claim.attemptId,
        errorCode: err instanceof MaisterError ? err.code : "unknown",
      },
      "workbench lifecycle removal failed",
    );
    await markLifecycleClaimFailed({
      deps,
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      err,
    });

    throw err;
  }
}

export async function dropWorkbench(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<DropWorkbenchResult> {
  return removeWorkbench(runId, "drop", options);
}

export async function discardWorkbench(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<DropWorkbenchResult> {
  return removeWorkbench(runId, "discard", options);
}

async function removeWorkbench(
  runId: string,
  operation: "drop" | "discard",
  options?: WorkbenchLifecycleOptions,
): Promise<DropWorkbenchResult> {
  const deps = depsFromOptions(options);

  const sessionUser = await deps.requireActiveSession();

  if (!options?.deps) {
    const client = db();
    const addressed = await findAddressedWorkbench(client, runId);

    if (addressed) {
      await authorizeLifecycleRun(
        deps,
        runId,
        requireRunProjectId(addressed.projectId, runId),
        "recoverRun",
        sessionUser.id,
      );

      return removeAddressedWorkbench(
        client,
        addressed,
        operation,
        sessionUser.id,
      );
    }
  }

  const ctx = await loadAuthorizedContextForUser(
    deps,
    runId,
    "recoverRun",
    sessionUser.id,
  );

  return removeWorkbenchForCtx(runId, ctx, deps, operation);
}

export async function removeWorkbenchForCtx(
  runId: string,
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
  operation: "drop" | "discard",
): Promise<DropWorkbenchResult> {
  const workspaceRecord = requireWorkspaceRecord(ctx);

  if (workspaceRecord.removedAt !== null) {
    if (isReplayableRemoval(workspaceRecord, operation)) {
      return {
        ok: true,
        runId,
        operation,
        runStatus: ctx.run.status,
        workspaceRemoved: true,
        idempotent: true,
        preservationOutcome: workspaceRecord.preservationOutcome,
        archivedBranch: workspaceRecord.archivedBranch,
      };
    }

    return throwRemovedWorkspaceConflict(workspaceRecord);
  }

  requireActionAllowed(ctx, "drop");

  // T7.4: a direct drop of a flow orchestrator (no preceding stop) cascades the
  // sub-tree first. After a stop (stopThenDrop) this is an idempotent no-op.
  await deps.cascadeOrchestratorIfNeeded(ctx.run);

  const workspace = workspaceRecord;

  log.info(
    {
      runId,
      workspaceId: workspace.id,
      operation,
      expectedRunStatus: ctx.run.status,
    },
    "workbench lifecycle removal started",
  );
  const claim = await deps.claimLifecycleOperation({
    runId,
    workspaceId: workspace.id,
    operation,
    expectedRunStatus: ctx.run.status,
    actorUserId: ctx.viewerUserId ?? null,
  });

  try {
    const removal = await prepareWorkspaceRemoval({
      runId,
      ctx,
      workspace,
      attemptId: claim.attemptId,
      deps,
    });

    await deps.assertWorkspaceRemovalAllowed({
      run: ctx.run,
      workspace,
    });

    await deps.renewLifecycleOperationLease({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
    });

    if (removal.worktreePresent) {
      await deps.removeOwnedWorktree({
        projectRepoPath: workspace.parentRepoPath,
        worktreePath: workspace.worktreePath,
        allowedRoot: deps.worktreesRoot(),
        force: true,
      });
    } else {
      log.info(
        { runId, workspaceId: workspace.id, operation },
        "workbench lifecycle finalized removal after filesystem recovery",
      );
    }

    const nextRunStatus = ctx.run.status === "Done" ? null : "Abandoned";
    const removedAt = new Date();

    await deps.recordDrop({
      runId,
      runKind: ctx.run.runKind,
      workspaceId: workspace.id,
      removedAt,
      expectedRunStatus: ctx.run.status,
      nextRunStatus,
      archivedBranch: removal.preservation.archivedBranch,
      archivedAt: removal.preservation.archivedAt,
      archivedCommit: removal.preservation.archivedCommit,
      preservationOutcome: removal.preservation.preservationOutcome,
      removalKind: operation,
      attemptId: claim.attemptId,
    });

    log.info(
      {
        runId,
        workspaceId: workspace.id,
        operation,
        attemptId: claim.attemptId,
        preservationOutcome: removal.preservation.preservationOutcome,
      },
      "workbench lifecycle removal completed",
    );

    return {
      ok: true,
      runId,
      operation,
      runStatus: nextRunStatus ?? ctx.run.status,
      workspaceRemoved: true,
      idempotent: false,
      preservationOutcome: removal.preservation.preservationOutcome,
      archivedBranch: removal.preservation.archivedBranch,
    };
  } catch (err) {
    log.warn(
      {
        runId,
        workspaceId: workspace.id,
        operation,
        attemptId: claim.attemptId,
        errorCode: err instanceof MaisterError ? err.code : "unknown",
      },
      "workbench lifecycle removal failed",
    );
    await markLifecycleClaimFailed({
      deps,
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      err,
    });

    throw err;
  }
}

// ADR-034 amendment: the token-authority twin of `discardWorkbench`, for
// `POST /api/v1/ext/runs/{runId}/discard`. Same removal path, same
// `requireActionAllowed(ctx, "drop")` policy gate, same preserve-then-prune —
// only the caller's identity differs.
export async function discardWorkbenchForToken(
  runId: string,
  args: { projectId: string; ownerUserId?: string | null },
  options?: WorkbenchLifecycleOptions,
): Promise<DropWorkbenchResult> {
  const deps = depsFromOptions(options);

  if (!options?.deps) {
    const client = db();
    const addressed = await findAddressedWorkbench(client, runId);

    if (addressed) {
      if (addressed.projectId !== args.projectId)
        throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
      await assertScratchRunVisibleForActor(
        client,
        runId,
        args.ownerUserId ?? null,
      );

      return removeAddressedWorkbench(client, addressed, "discard", null);
    }
  }
  const ctx = await loadTokenScopedContext(deps, runId, args, options);

  return removeWorkbenchForCtx(runId, ctx, deps, "discard");
}
