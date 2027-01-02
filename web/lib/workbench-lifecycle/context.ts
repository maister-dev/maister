import "server-only";

import type { WorkbenchLifecycleActionId } from "@/lib/workbench-lifecycle/policy";
import type {
  LifecycleAction,
  LifecycleContext,
  LifecycleRun,
  LifecycleWorkspace,
  WorkbenchLifecycleDeps,
  WorkbenchLifecycleOptions,
} from "./types";

import { and, eq, notInArray } from "drizzle-orm";

import { db } from "./db";
import { log } from "./types";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { assertCodeDeliveryAllowed } from "@/lib/agents/operational-guard";
import { projects, runs, tasks, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { requireLegacyWorkspacePaths } from "@/lib/execution-host/legacy-workspace";
import {
  requireRunProjectId,
  withProjectRunKind,
} from "@/lib/runs/run-kind-invariants";
import { DISPOSABLE_WORKSPACE_RUN_STATUSES } from "@/lib/runs/run-status-sets";
import {
  assertScratchRunVisibleForActor,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { assertIndependentPublicationAllowed } from "@/lib/workbench-git/branch-continuation";
import { loadWorkbenchGitFacts } from "@/lib/workbench-git/facts";
import {
  deriveWorkbenchGitActions,
  gitActionRefusal,
  type WorkbenchGitPolicyInput,
} from "@/lib/workbench-git/policy";

export async function authorizeLifecycleRun(
  deps: WorkbenchLifecycleDeps,
  runId: string,
  projectId: string,
  action: LifecycleAction,
  viewerUserId?: string | null,
): Promise<void> {
  if (deps.authorizeRun) {
    await deps.authorizeRun(runId, projectId, action, viewerUserId);
  } else {
    await deps.authorize(projectId, action);
  }
}

// ADR-181 D1: the loader's facts when present, else the context's own row
// (a hand-built context: every git-probed fact reads "not probed").
function lifecyclePolicyInput(ctx: LifecycleContext): WorkbenchGitPolicyInput {
  return {
    runKind: ctx.run.runKind,
    agentKind: ctx.run.agentKind,
    runStatus: ctx.run.status,
    scratchDialogStatus: null,
    hasWorkspace: ctx.workspace !== null,
    workspaceRemoved: ctx.workspace?.removedAt !== null,
    workspaceArchived: ctx.workspace?.archivedBranch !== null,
    hasBranchContinuation: Boolean(ctx.workspace?.branchDelivery?.continuationWitness),
    ...ctx.facts?.policy,
    claimOwnerUserId: ctx.reworkClaimOwnerUserId ?? null,
    viewerUserId: ctx.viewerUserId ?? null,
  };
}

export function isEnabled(
  ctx: LifecycleContext,
  id: WorkbenchLifecycleActionId,
): boolean {
  const action = deriveWorkbenchGitActions(lifecyclePolicyInput(ctx)).find(
    (candidate) => candidate.id === id,
  );

  return action?.enabled === true;
}

export function requireActionAllowed(
  ctx: LifecycleContext,
  id: WorkbenchLifecycleActionId,
  options?: { allowPausedBudgetRun?: boolean },
): void {
  if (id !== "stop") assertCodeDeliveryAllowed(ctx.run, id);
  if (id === "exportBranch") assertIndependentPublicationAllowed(ctx.workspace?.branchDelivery);
  const action = deriveWorkbenchGitActions(lifecyclePolicyInput(ctx)).find(
    (candidate) => candidate.id === id,
  );

  if (action?.enabled) return;

  if (
    options?.allowPausedBudgetRun === true &&
    action?.disabledReason !== "scratch-personal-memory-protected" &&
    (ctx.run.status === "NeedsInput" || ctx.run.status === "NeedsInputIdle") &&
    id !== "stop" &&
    ctx.workspace !== null &&
    ctx.workspace.removedAt === null
  ) {
    return;
  }

  throw gitActionRefusal(
    ctx.run.id,
    id,
    action?.disabledReason ?? "unsupported-status",
  );
}

export function requireWorkspaceRecord(
  ctx: LifecycleContext,
): LifecycleWorkspace {
  if (ctx.workspace === null) {
    throw new MaisterError(
      "PRECONDITION",
      `workbench run ${ctx.run.id} has no workspace`,
    );
  }

  return ctx.workspace;
}

export function requireWorkspace(ctx: LifecycleContext): LifecycleWorkspace {
  const workspace = requireWorkspaceRecord(ctx);

  if (workspace.removedAt !== null) {
    throw new MaisterError(
      "PRECONDITION",
      `workbench run ${ctx.run.id} workspace was already removed`,
    );
  }

  return workspace;
}

export async function assertWorkspaceRemovalAllowed(args: {
  run: LifecycleRun;
  workspace: LifecycleWorkspace;
}): Promise<void> {
  if (
    args.run.runKind !== "agent" ||
    args.run.workspaceMode !== "shared" ||
    args.run.agentWorkspace !== "worktree" ||
    !args.run.rootRunId
  ) {
    return;
  }

  const blockingSiblings = await db()
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.rootRunId, args.run.rootRunId),
        eq(runs.workspaceMode, "shared"),
        eq(runs.agentWorkspace, "worktree"),
        notInArray(runs.status, [...DISPOSABLE_WORKSPACE_RUN_STATUSES]),
      ),
    );

  const otherBlockingSiblings = blockingSiblings.filter(
    (sibling) => sibling.id !== args.run.id,
  );

  if (otherBlockingSiblings.length === 0) return;

  log.warn(
    {
      runId: args.run.id,
      rootRunId: args.run.rootRunId,
      workspaceId: args.workspace.id,
      blockingSiblingCount: otherBlockingSiblings.length,
    },
    "workbench lifecycle shared workspace removal blocked by actionable siblings",
  );

  throw new MaisterError(
    "CONFLICT",
    `shared workspace has ${otherBlockingSiblings.length} actionable sibling run(s)`,
  );
}

export function isReplayableRemoval(
  workspace: LifecycleWorkspace,
  expectedRemovalKind: "archive" | "drop" | "discard",
): workspace is LifecycleWorkspace & {
  preservationOutcome: Exclude<
    NonNullable<LifecycleWorkspace["preservationOutcome"]>,
    "legacy_unknown"
  >;
} {
  return (
    workspace.removedAt !== null &&
    workspace.removalKind === expectedRemovalKind &&
    (workspace.preservationOutcome === "not_needed" ||
      workspace.preservationOutcome === "ref_created" ||
      workspace.preservationOutcome === "snapshot_created" ||
      workspace.preservationOutcome === "diagnostic_archived")
  );
}

export function throwRemovedWorkspaceConflict(
  workspace: LifecycleWorkspace,
): never {
  throw new MaisterError(
    "CONFLICT",
    `workbench workspace already removed with a different lifecycle intent: ${workspace.id}`,
  );
}

export async function loadAuthorizedContextForUser(
  deps: WorkbenchLifecycleDeps,
  runId: string,
  action: LifecycleAction,
  viewerUserId: string,
): Promise<LifecycleContext> {
  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = viewerUserId;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    action,
    viewerUserId,
  );

  return ctx;
}

export async function loadAuthorizedSessionContext(
  deps: WorkbenchLifecycleDeps,
  runId: string,
  action: LifecycleAction,
): Promise<{ sessionUser: { id: string }; ctx: LifecycleContext }> {
  const sessionUser = await deps.requireActiveSession();
  const ctx = await loadAuthorizedContextForUser(
    deps,
    runId,
    action,
    sessionUser.id,
  );

  return { sessionUser, ctx };
}

export async function loadTokenScopedContext(
  deps: WorkbenchLifecycleDeps,
  runId: string,
  args: { projectId: string; ownerUserId?: string | null },
  options?: WorkbenchLifecycleOptions,
): Promise<LifecycleContext> {
  const ctx = await deps.loadContext(runId);

  // Token authority, no browser session: there is no viewer, so the ADR-160
  // owner carve-out can never open for this path.
  ctx.viewerUserId = null;

  if (ctx.run.projectId !== args.projectId) {
    throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
  }

  if (!options?.deps) {
    await assertScratchRunVisibleForActor(
      db(),
      runId,
      args.ownerUserId ?? null,
    );
  }

  return ctx;
}

export async function loadLifecycleContext(
  runId: string,
): Promise<LifecycleContext> {
  const client = db();
  const runRows = await client
    .select({
      id: runs.id,
      projectId: runs.projectId,
      taskId: runs.taskId,
      runKind: runs.runKind,
      agentKind: runs.agentKind,
      executionWitness: runs.executionWitness,
      resultContract: runs.resultContract,
      knowledgeAccess: runs.knowledgeAccess,
      status: runs.status,
      currentStepId: runs.currentStepId,
      workspaceMode: runs.workspaceMode,
      agentWorkspace: runs.agentWorkspace,
      rootRunId: runs.rootRunId,
      parentRunId: runs.parentRunId,
    })
    .from(runs)
    .where(sharedRunById(runId));
  const found = runRows[0];

  // ADR-185 / ADR-229: librarian and space_librarian runs are conversation
  // turns, never workbench targets — to every lifecycle route they do not exist.
  if (
    !found ||
    found.runKind === "librarian" ||
    found.runKind === "space_librarian"
  ) {
    // C29: an unknown run is a 404 at every family-A route, not a 409.
    throw unavailableScratchRun();
  }
  const run = withProjectRunKind(found);
  // Workbench lifecycle ops act on a project worktree; a project-less
  // local-package assistant run (ADR-097) has none and is not a valid target.
  const projectId = requireRunProjectId(run.projectId, runId);

  const [projectRows, workspaceRows, taskRows] = await Promise.all([
    client
      .select({
        id: projects.id,
        mainBranch: projects.mainBranch,
        publicBranchTemplate: projects.publicBranchTemplate,
        taskKey: projects.taskKey,
        repoUrl: projects.repoUrl,
        provider: projects.provider,
      })
      .from(projects)
      .where(eq(projects.id, projectId)),
    client
      .select({
        id: workspaces.id,
        runId: workspaces.runId,
        projectId: workspaces.projectId,
        branch: workspaces.branch,
        worktreePath: workspaces.worktreePath,
        parentRepoPath: workspaces.parentRepoPath,
        removedAt: workspaces.removedAt,
        archivedBranch: workspaces.archivedBranch,
        archivedAt: workspaces.archivedAt,
        archivedCommit: workspaces.archivedCommit,
        preservationOutcome: workspaces.preservationOutcome,
        removalKind: workspaces.removalKind,
        baseBranch: workspaces.baseBranch,
        baseCommit: workspaces.baseCommit,
        targetBranch: workspaces.targetBranch,
        publishedBranch: workspaces.publishedBranch,
        publishedRemote: workspaces.publishedRemote,
        publishedAt: workspaces.publishedAt,
        handoffBranch: workspaces.handoffBranch,
        handoffRemote: workspaces.handoffRemote,
        handoffAt: workspaces.handoffAt,
        prUrl: workspaces.prUrl,
        prNumber: workspaces.prNumber,
        prState: workspaces.prState,
        promotionState: workspaces.promotionState,
        promotionClaimedAt: workspaces.promotionClaimedAt,
        lifecycleOperationState: workspaces.lifecycleOperationState,
        lifecycleOperationName: workspaces.lifecycleOperationName,
        lifecycleOperationClaimedAt: workspaces.lifecycleOperationClaimedAt,
        lifecycleOperationLeaseExpiresAt:
          workspaces.lifecycleOperationLeaseExpiresAt,
        branchDelivery: workspaces.branchDelivery,
      })
      .from(workspaces)
      .where(eq(workspaces.runId, runId)),
    // C2: `{task_key}` is `<projects.task_key>-<tasks.number>` — no column
    // holds it, so the loader reads both.
    run.taskId
      ? client
          .select({ number: tasks.number, title: tasks.title })
          .from(tasks)
          .where(eq(tasks.id, run.taskId))
      : Promise.resolve([]),
  ]);
  const project = projectRows[0];

  if (!project) {
    throw new MaisterError(
      "PRECONDITION",
      `project not found for run ${runId}: ${run.projectId}`,
    );
  }

  const workspace = workspaceRows[0]
    ? requireLegacyWorkspacePaths(workspaceRows[0])
    : null;
  // ADR-181 D1a: the ONE fact loader — the ADR-160 claim owner, a live shared
  // sibling, the lifecycle slot, presence, and re-attach sources.
  const facts = await loadWorkbenchGitFacts({
    db: client,
    run: {
      id: run.id,
      runKind: run.runKind,
      status: run.status,
      workspaceMode: run.workspaceMode,
      agentWorkspace: run.agentWorkspace,
      rootRunId: run.rootRunId,
      parentRunId: run.parentRunId,
    },
    workspace,
  });

  // `viewerUserId` is deliberately NOT read here: a DB loader must not reach
  // for the request session. Entry points attach it from the user their own
  // `requireActiveSession()` already authenticated.
  return {
    project,
    run: { ...run, projectId },
    workspace,
    reworkClaimOwnerUserId: facts.claimOwnerUserId,
    task: taskRows[0] ?? null,
    facts,
  };
}
