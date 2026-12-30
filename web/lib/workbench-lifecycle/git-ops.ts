import "server-only";

import type { ZodType } from "zod";
import type {
  CreateWorkbenchHandoffBranchInput,
  CreateWorkbenchHandoffBranchResult,
  ExportWorkbenchBranchInput,
  ExportWorkbenchBranchResult,
  HandoffMetadataResult,
  LifecycleWorkspace,
  SnapshotWorkbenchCommitInput,
  SnapshotWorkbenchCommitResult,
  WorkbenchLifecycleDeps,
  WorkbenchLifecycleOptions,
} from "./types";

import { markLifecycleClaimFailed } from "./claims";
import {
  loadAuthorizedSessionContext,
  requireActionAllowed,
  requireWorkspace,
} from "./context";
import { db } from "./db";
import { depsFromOptions } from "./deps";
import { log } from "./types";

import { assertNativeProjectPublication } from "@/lib/brain/knowledge-project-publication";
import { MaisterError } from "@/lib/errors";
import {
  assertDedicatedPublicBranch,
  defaultPublicationRemote,
  requiresNewPublication,
  resolveWorkspacePublishName,
} from "@/lib/workbench-git/publication";
import {
  branchNameSchema,
  GitPushRejectedError,
  remoteNameSchema,
} from "@/lib/worktree";

function validateInput<T>(
  schema: ZodType<T>,
  value: unknown,
  fieldName: string,
): T {
  const parsed = schema.safeParse(value);

  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => issue.message)
      .join("; ");

    throw new MaisterError("PRECONDITION", `Invalid ${fieldName}: ${message}`);
  }

  return parsed.data;
}

function requireCommitMessage(commitMessage: string): string {
  const trimmed = commitMessage.trim();

  if (trimmed.length === 0 || trimmed.includes("\0")) {
    throw new MaisterError(
      "PRECONDITION",
      "commitMessage is required and must not contain NUL",
    );
  }

  return trimmed;
}

async function dirtyState(
  workspace: LifecycleWorkspace,
  deps: WorkbenchLifecycleDeps,
): Promise<boolean> {
  const porcelain = await deps.statusPorcelain({
    worktreePath: workspace.worktreePath,
  });

  return porcelain.trim() !== "";
}

function suggestedHandoffBranch(runId: string): string {
  return `maister/handoff/${runId}`;
}

function checkoutCommands(args: {
  projectRepoPath: string;
  remote: string;
  branch: string;
}): string[] {
  return [
    `git -C ${args.projectRepoPath} fetch ${args.remote} ${args.branch}`,
    `git -C ${args.projectRepoPath} switch --track ${args.remote}/${args.branch}`,
  ];
}

export async function getWorkbenchHandoffMetadata(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<HandoffMetadataResult> {
  const deps = depsFromOptions(options);
  const { ctx } = await loadAuthorizedSessionContext(deps, runId, "promoteRun");

  requireActionAllowed(ctx, "exportBranch", {
    allowPausedBudgetRun: options?.allowPausedBudgetRun,
  });

  const workspace = requireWorkspace(ctx);
  const [dirty, remotes] = await Promise.all([
    dirtyState(workspace, deps),
    deps.listRemotes({ projectRepoPath: workspace.parentRepoPath }),
  ]);
  const defaultRemote = defaultPublicationRemote(remotes);
  const suggestedBranch = suggestedHandoffBranch(runId);

  log.info(
    {
      runId,
      projectId: ctx.run.projectId,
      dirty,
      remoteCount: remotes.length,
      defaultRemote,
    },
    "workbench handoff metadata resolved",
  );

  return {
    ok: true,
    runId,
    branch: workspace.branch,
    dirty,
    remotes,
    defaultRemote,
    suggestedHandoffBranch: suggestedBranch,
    checkoutCommands: defaultRemote
      ? checkoutCommands({
          projectRepoPath: workspace.parentRepoPath,
          remote: defaultRemote,
          branch: suggestedBranch,
        })
      : [],
  };
}

export async function snapshotWorkbenchCommit(
  runId: string,
  args: SnapshotWorkbenchCommitInput & WorkbenchLifecycleOptions,
): Promise<SnapshotWorkbenchCommitResult> {
  const deps = depsFromOptions(args);
  const { ctx } = await loadAuthorizedSessionContext(deps, runId, "promoteRun");

  // Its own id, as the panel shows it: a commit is local, and the publish id
  // (`exportBranch`) refuses a repo with no remote.
  requireActionAllowed(ctx, "snapshotCommit", {
    allowPausedBudgetRun: args.allowPausedBudgetRun,
  });

  const workspace = requireWorkspace(ctx);
  const commitMessage = requireCommitMessage(args.commitMessage);
  const dirty = await dirtyState(workspace, deps);

  if (!dirty) {
    throw new MaisterError(
      "PRECONDITION",
      `worktree is clean for run ${runId}`,
      { details: { reason: "clean_worktree", runId } },
    );
  }

  const claim = await deps.claimLifecycleOperation({
    runId,
    workspaceId: workspace.id,
    operation: "snapshotCommit",
    expectedRunStatus: ctx.run.status,
    actorUserId: ctx.viewerUserId ?? null,
  });

  try {
    const snapshotCreated = await deps.snapshotDirtyWorktree({
      worktreePath: workspace.worktreePath,
      commitMessage,
    });
    const commit = await deps.headCommit({
      worktreePath: workspace.worktreePath,
    });

    await deps.renewLifecycleOperationLease({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
    });
    await deps.finalizeLifecycleOperation({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      state: "done",
    });

    log.info(
      {
        runId,
        projectId: ctx.run.projectId,
        branch: workspace.branch,
        commit,
        snapshotCreated,
      },
      "workbench snapshot commit completed",
    );

    return {
      ok: true,
      runId,
      branch: workspace.branch,
      commit,
      snapshotCreated,
    };
  } catch (err) {
    await markLifecycleClaimFailed({
      deps,
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      err,
    });

    throw err;
  }
}

export async function createWorkbenchHandoffBranch(
  runId: string,
  args: CreateWorkbenchHandoffBranchInput & WorkbenchLifecycleOptions,
): Promise<CreateWorkbenchHandoffBranchResult> {
  const deps = depsFromOptions(args);
  const { ctx } = await loadAuthorizedSessionContext(deps, runId, "promoteRun");

  await assertNativeProjectPublication(db, ctx.run);
  requireActionAllowed(ctx, "exportBranch", {
    allowPausedBudgetRun: args.allowPausedBudgetRun,
  });

  const workspace = requireWorkspace(ctx);

  // S18 / ADR-257: block handoff branch bypass on unconfirmed existing-branch continuations.
  if (
    workspace.branchDelivery?.continuationWitness &&
    !workspace.publishedBranch
  ) {
    const witness = workspace.branchDelivery.continuationWitness;

    log.warn(
      {
        runId,
        workspaceId: workspace.id,
        remote: witness.published.remote,
        remoteBranch: witness.published.branch,
        reason: "existing_branch_confirmation_required",
      },
      "refusing handoff-branch bypass on existing-branch continuation",
    );
    throw new MaisterError(
      "PRECONDITION",
      `Confirm updating existing branch ${witness.published.remote}/${witness.published.branch} at ${witness.published.expectedPriorHead.slice(0, 12)} through the continuation confirmation flow`,
      {
        details: {
          reason: "existing_branch_confirmation_required",
          remote: witness.published.remote,
          remoteBranch: witness.published.branch,
          expectedPriorHead: witness.published.expectedPriorHead,
        },
      },
    );
  }

  const remote = validateInput(remoteNameSchema, args.remote, "remote");
  const handoffBranch = validateInput(
    branchNameSchema,
    args.handoffBranch,
    "branch",
  );
  assertDedicatedPublicBranch(
    handoffBranch,
    ctx.project.mainBranch,
    workspace.baseBranch,
    workspace.targetBranch,
  );
  const dirty = await dirtyState(workspace, deps);

  if (dirty) {
    throw new MaisterError(
      "PRECONDITION",
      `commit dirty work before handoff for run ${runId}`,
    );
  }

  const remotes = await deps.listRemotes({
    projectRepoPath: workspace.parentRepoPath,
  });

  if (!remotes.includes(remote)) {
    throw new MaisterError(
      "PRECONDITION",
      `remote does not exist for run ${runId}: ${remote}`,
    );
  }

  const head = await deps.headCommit({
    worktreePath: workspace.worktreePath,
  });
  const localHead = await deps.localBranchHead({
    projectRepoPath: workspace.parentRepoPath,
    branch: handoffBranch,
  });

  if (localHead !== null && localHead !== head) {
    throw new MaisterError(
      "CONFLICT",
      `local branch already exists at a different commit: ${handoffBranch}`,
    );
  }

  if (localHead === head) {
    log.info(
      {
        runId,
        projectId: ctx.run.projectId,
        handoffBranch,
        headCommit: head,
      },
      "[FIX:M27] workbench handoff local branch already matches head; reusing",
    );
  }

  const remoteHead = await deps.remoteBranchHead({
    projectRepoPath: workspace.parentRepoPath,
    remote,
    branch: handoffBranch,
  });

  if (remoteHead !== null && remoteHead !== head) {
    throw new MaisterError(
      "CONFLICT",
      `remote branch already exists at a different commit: ${remote}/${handoffBranch}`,
    );
  }

  if (remoteHead === head) {
    log.info(
      {
        runId,
        projectId: ctx.run.projectId,
        handoffBranch,
        remote,
        headCommit: head,
      },
      "[FIX:M27] workbench handoff remote branch already matches head; reusing",
    );
  }

  log.debug(
    {
      runId,
      workspaceId: workspace.id,
      remote,
      handoffBranch,
    },
    "[workbench-lifecycle.handoff] claiming lifecycle slot",
  );

  const claim = await deps.claimLifecycleOperation({
    runId,
    workspaceId: workspace.id,
    operation: "handoffBranch",
    expectedRunStatus: ctx.run.status,
    actorUserId: ctx.viewerUserId ?? null,
  });

  try {
    if (localHead === null) {
      await deps.createBranchAtHead({
        worktreePath: workspace.worktreePath,
        branch: handoffBranch,
      });
    }

    if (remoteHead === null) {
      await assertNativeProjectPublication(db, ctx.run);
      await deps.pushBranch({
        projectRepoPath: workspace.parentRepoPath,
        remote,
        branch: handoffBranch,
        force: true,
        leaseSha: null,
      });
    }

    const handoffAt = new Date();

    log.debug(
      {
        runId,
        workspaceId: workspace.id,
        remote,
        handoffBranch,
      },
      "[workbench-lifecycle.handoff] finalizing with durable handoff metadata",
    );

    await deps.renewLifecycleOperationLease({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
    });
    await deps.finalizeLifecycleOperation({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      state: "done",
      handoff: {
        branch: handoffBranch,
        remote,
        at: handoffAt,
      },
    });

    log.info(
      {
        runId,
        projectId: ctx.run.projectId,
        workspaceId: workspace.id,
        branch: workspace.branch,
        handoffRemote: remote,
        handoffBranch,
        remote,
        headCommit: head,
      },
      "[workbench-lifecycle.handoff] durable metadata persisted; workbench handoff branch ready",
    );

    return {
      ok: true,
      runId,
      branch: workspace.branch,
      handoffBranch,
      remote,
      pushedRef: `${remote}/${handoffBranch}`,
      headCommit: head,
      checkoutCommands: checkoutCommands({
        projectRepoPath: workspace.parentRepoPath,
        remote,
        branch: handoffBranch,
      }),
    };
  } catch (err) {
    if (err instanceof MaisterError && err.code === "EXECUTOR_UNAVAILABLE") {
      log.warn(
        {
          runId,
          projectId: ctx.run.projectId,
          branch: workspace.branch,
          handoffBranch,
          remote,
        },
        "workbench handoff push failed; lifecycle claim left retryable",
      );

      throw err;
    }

    await markLifecycleClaimFailed({
      deps,
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      err,
    });

    throw err;
  }
}

// D4: a non-fast-forward names what a force would replace — the remote head the
// push observed and its ref — which the forced retry leases back exactly.
function namingRemoteHead(
  err: unknown,
  remoteHead: string | null,
  remoteRef: string,
): unknown {
  if (!(err instanceof GitPushRejectedError)) return err;

  return new GitPushRejectedError(err.message, {
    cause: err,
    pushRejected: err.pushRejected,
    canForce: err.canForce,
    retryHint: err.retryHint,
    remoteHead,
    remoteRef,
  });
}

export async function exportWorkbenchBranch(
  runId: string,
  args: ExportWorkbenchBranchInput & WorkbenchLifecycleOptions,
): Promise<ExportWorkbenchBranchResult> {
  const deps = depsFromOptions(args);
  const { ctx } = await loadAuthorizedSessionContext(deps, runId, "promoteRun");

  await assertNativeProjectPublication(db, ctx.run);
  requireActionAllowed(ctx, "exportBranch");

  const workspace = requireWorkspace(ctx);

  // ADR-257 (P9 / T47): block independent export-branch bypass for unconfirmed
  // cross-run existing-branch continuations while preserving the force-only
  // expectedHead contract for ordinary runs.
  if (
    workspace.branchDelivery?.continuationWitness &&
    !workspace.publishedBranch
  ) {
    const witness = workspace.branchDelivery.continuationWitness;

    log.warn(
      {
        runId,
        workspaceId: workspace.id,
        remote: witness.published.remote,
        remoteBranch: witness.published.branch,
        reason: "existing_branch_confirmation_required",
      },
      "refusing independent export-branch bypass on existing-branch continuation",
    );
    throw new MaisterError(
      "PRECONDITION",
      `Confirm updating existing branch ${witness.published.remote}/${witness.published.branch} at ${witness.published.expectedPriorHead.slice(0, 12)} through the continuation confirmation flow`,
      {
        details: {
          reason: "existing_branch_confirmation_required",
          remote: witness.published.remote,
          remoteBranch: witness.published.branch,
          expectedPriorHead: witness.published.expectedPriorHead,
        },
      },
    );
  }

  const remote = validateInput(remoteNameSchema, args.remote, "remote");
  const remotes = await deps.listRemotes({
    projectRepoPath: workspace.parentRepoPath,
  });

  if (!remotes.includes(remote)) {
    throw new MaisterError(
      "PRECONDITION",
      `remote does not exist for run ${runId}: ${remote}`,
    );
  }

  // ADR-181 D4 step 2: the public name, decided before anything is claimed so a
  // refused rename (`public_name_fixed`) writes nothing.
  const publication = resolveWorkspacePublishName({
    executionWitness: ctx.run.executionWitness,
    runId,
    remote,
    requested: args.branchName ?? null,
    workspace,
    project: ctx.project,
    task: ctx.task ?? null,
    upstream: await deps.branchUpstream(
      workspace.parentRepoPath,
      workspace.branch,
    ),
  });
  const publicBranch = publication.name;
  const createOnly = requiresNewPublication(ctx.run, workspace, remote, publicBranch);
  assertDedicatedPublicBranch(
    publicBranch,
    ctx.project.mainBranch,
    workspace.baseBranch,
    workspace.targetBranch,
  );

  const porcelain = await deps.statusPorcelain({
    worktreePath: workspace.worktreePath,
  });
  const dirty = porcelain.trim() !== "";

  if (dirty && !args.snapshotDirty) {
    throw new MaisterError(
      "PRECONDITION",
      `dirty worktree for run ${runId}; enable snapshotDirty to export`,
      { details: { reason: "dirty_worktree" } },
    );
  }

  const commitMessage = dirty
    ? requireCommitMessage(args.commitMessage ?? "")
    : null;
  const claim = await deps.claimLifecycleOperation({
    runId,
    workspaceId: workspace.id,
    operation: "exportBranch",
    expectedRunStatus: ctx.run.status,
    actorUserId: ctx.viewerUserId ?? null,
  });

  try {
    let snapshotCreated = false;

    if (dirty) {
      if (commitMessage === null) {
        throw new MaisterError(
          "PRECONDITION",
          `commitMessage is required when snapshotDirty is true for run ${runId}`,
        );
      }

      snapshotCreated = await deps.snapshotDirtyWorktree({
        worktreePath: workspace.worktreePath,
        commitMessage,
      });
    }

    // D4 step 4 — the remote head right before the push: a refusal names it,
    // so the operator confirms what a force would replace.
    const observedHead = await deps.remoteBranchHead({
      projectRepoPath: workspace.parentRepoPath,
      remote,
      branch: publicBranch,
    });

    if (createOnly && observedHead !== null) {
      throw new MaisterError(
        "CONFLICT",
        "Choose a new public branch for this correction",
        { details: { reason: "fresh_branch_required" } },
      );
    }

    log.info(
      {
        runId,
        workspaceId: workspace.id,
        remote,
        branch: workspace.branch,
        publicBranch,
        nameSource: publication.source,
        force: args.force === true,
        expectedHead: args.expectedHead ?? null,
        observedHead,
      },
      "workbench publish",
    );
    // Nothing undoes the push: re-prove the slot after the snapshot and the
    // network read, so a publish whose lease lapsed never pushes.
    const head = await deps.headCommit({ worktreePath: workspace.worktreePath });
    await deps.renewLifecycleOperationLease({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
    });
    try {
      await assertNativeProjectPublication(db, ctx.run);
      await deps.pushBranch({
        projectRepoPath: workspace.parentRepoPath,
        remote,
        branch: workspace.branch,
        remoteBranch: publicBranch,
        setUpstream: true,
        force: createOnly || args.force,
        // The explicit-SHA lease is the confirmed head: a remote that moved on
        // since is refused, naming its new head for a fresh confirmation.
        ...(createOnly ? { leaseSha: null } : args.force ? { leaseSha: args.expectedHead } : {}),
      });
    } catch (err) {
      throw namingRemoteHead(err, observedHead, `${remote}/${publicBranch}`);
    }
    // D4 step 6: recorded only AFTER the push landed, under this claim.
    await deps.recordPublished({
      workspaceId: workspace.id,
      remote,
      branch: publicBranch,
      localSource: { projectRepoPath: workspace.parentRepoPath, head },
      at: new Date(),
      fence: { kind: "lifecycle", attemptId: claim.attemptId },
    });
    await deps.renewLifecycleOperationLease({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
    });
    await deps.finalizeLifecycleOperation({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      state: "done",
    });

    return {
      ok: true,
      runId,
      branch: workspace.branch,
      remote,
      pushedRef: `${remote}/${publicBranch}`,
      publishedBranch: publicBranch,
      publishedRemote: remote,
      publishedRef: `${remote}/${publicBranch}`,
      nameSource: publication.source,
      snapshotCreated,
      checkoutCommands: checkoutCommands({
        projectRepoPath: workspace.parentRepoPath,
        remote,
        branch: publicBranch,
      }),
    };
  } catch (err) {
    await markLifecycleClaimFailed({
      deps,
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      err,
    });

    throw err;
  }
}
