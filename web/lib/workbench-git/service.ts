import "server-only";

import type { MaisterProvenance } from "@/lib/worktree-provenance";

import { and, eq, gt, inArray, sql } from "drizzle-orm";
import pino from "pino";

import { assertCodeDeliveryAllowed } from "@/lib/agents/operational-guard";
import { assertNativeProjectPublication } from "@/lib/brain/knowledge-project-publication";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { gcAgeDays } from "@/lib/instance-config";
import { RELEASED_LIFECYCLE_CLAIM } from "@/lib/runs/lifecycle-claim";
import {
  assertCurrentDeliveryPolicy,
  finalizeParkedPullRequest,
  promoteRun,
  resolvePromotionTarget,
  scratchPromotionTarget,
  type PromoteRunContext,
  type PromoteRunResult,
} from "@/lib/runs/promote";
import {
  reviveWorktreeForWorkspace,
  type ReviveSource,
} from "@/lib/runs/revive-worktree";
import {
  assertClosingReferenceMatches,
  closingReferenceForRun,
} from "@/lib/tasks/external-source/service";
import { WORKTREE_TTL_RUN_STATUSES } from "@/lib/runs/run-status-sets";
import { worktreePresence } from "@/lib/workbench-git/presence";
import {
  publishedTarget,
  recordPullRequestOpened,
  requireCorrectionSource,
} from "@/lib/workbench-git/publication";
import {
  createPublicationPullRequest,
  mergedPullRequestBehind,
  preflightedPrAdapter,
  pullRequestDefaults,
  readRecordedPullRequest,
} from "@/lib/workbench-git/pull-request";
import {
  authorizeLifecycleRun,
  depsFromOptions,
  markLifecycleClaimFailed,
  requireActionAllowed,
  requireWorkspace,
  type LifecycleContext,
  type LifecycleWorkspace,
  type WorkbenchLifecycleOptions,
} from "@/lib/workbench-lifecycle/service";
import {
  discardWorktreeChanges,
  headCommit,
  listWorktrees,
  removeWorktree,
  rescueRestoreCommand,
  writeRescueRef,
} from "@/lib/worktree";
import {
  installWorktreeProvenance,
  readWorktreeProvenanceMetadata,
} from "@/lib/worktree-provenance";

// ADR-181 — the run git panel's own mutations. Each takes the SAME workbench
// lifecycle slot as archive/drop/publish (one writer per worktree, D20) and is
// admitted by the ONE policy (D1) through `requireActionAllowed`.

// FIXME(any): dual drizzle-orm peer-dep variants — mirror sync-target.ts.
const { flows, runs, scratchRuns, workspaces } =
  schemaModule as unknown as Record<string, any>;

// FIXME(any): the injected db seam is a Drizzle client OR a transaction.
type Db = any;

const log = pino({
  name: "workbench-git",
  level: process.env.LOG_LEVEL ?? "info",
});

export type WorkbenchGitDeps = {
  writeRescueRef: typeof writeRescueRef;
  discardWorktreeChanges: typeof discardWorktreeChanges;
  // The one database handle this module's own reads and writes go through.
  db: () => Db;
};

export type WorkbenchGitOptions = WorkbenchLifecycleOptions & {
  gitDeps?: WorkbenchGitDeps;
};

export type DiscardWorkbenchChangesResult = {
  ok: true;
  runId: string;
  rescueRef: string;
  sha: string;
  restoreCommand: string;
};

function gitDepsFromOptions(options?: WorkbenchGitOptions): WorkbenchGitDeps {
  return (
    options?.gitDeps ?? {
      writeRescueRef,
      discardWorktreeChanges,
      db: getDb as () => Db,
    }
  );
}

// ADR-181 D8 — discard is PRESERVE-FIRST: every change (staged, unstaged,
// untracked) is written to `refs/maister/rescue/<runId>/<n>` through a copied
// index BEFORE the tree is reset, so a crash between the two leaves the work
// both in the tree and in the ref, and a retry writes `#n+1`.
export async function discardWorkbenchChanges(
  runId: string,
  options?: WorkbenchGitOptions,
): Promise<DiscardWorkbenchChangesResult> {
  const deps = depsFromOptions(options);
  const git = gitDepsFromOptions(options);
  const sessionUser = await deps.requireActiveSession();
  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = sessionUser.id;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    "promoteRun",
    sessionUser.id,
  );
  requireActionAllowed(ctx, "discardChanges");

  const workspace = requireWorkspace(ctx);
  const porcelain = await deps.statusPorcelain({
    worktreePath: workspace.worktreePath,
  });

  if (porcelain.trim() === "") {
    throw new MaisterError(
      "PRECONDITION",
      `worktree is clean for run ${runId}; nothing to discard`,
      { details: { reason: "clean_worktree" } },
    );
  }

  const claim = await deps.claimLifecycleOperation({
    runId,
    workspaceId: workspace.id,
    operation: "discardChanges",
    expectedRunStatus: ctx.run.status,
    actorUserId: ctx.viewerUserId ?? null,
  });

  try {
    const rescue = await git.writeRescueRef({
      worktreePath: workspace.worktreePath,
      runId,
    });

    log.info(
      {
        runId,
        workspaceId: workspace.id,
        rescueRef: rescue.ref,
        sha: rescue.sha,
      },
      "discard-changes rescue ref written; resetting the tree",
    );

    await git.discardWorktreeChanges(workspace.worktreePath);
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
      rescueRef: rescue.ref,
      sha: rescue.sha,
      restoreCommand: rescueRestoreCommand(workspace.worktreePath, rescue.ref),
    };
  } catch (err) {
    log.warn(
      {
        runId,
        workspaceId: workspace.id,
        attemptId: claim.attemptId,
        errorCode: err instanceof MaisterError ? err.code : "unknown",
      },
      "discard-changes failed",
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

export type ReattachWorkbenchResult = {
  ok: true;
  runId: string;
  source: ReviveSource;
  head: string;
};

// ADR-181 D10 step 5 — the reattach's LAST write, the one its crash window
// hinges on: the row turns usable only after the worktree and its provenance
// exist, and the claim is released in the SAME statement. The op itself
// writes under its live lease; the reconciler completes a crashed attempt
// whose lease lapsed or whose claim failed (C31), fenced on that attempt.
//
// A tree the GC took for age comes back with a fresh window from now, or the
// next sweep takes it again: the run is no younger. A status the GC does not
// collect keeps no schedule — its terminal transition stamps one, and `Failed`
// stamps none, so a window written now would carry into it and cut it short.
export async function recordReattached(args: {
  database?: Db;
  workspaceId: string;
  attemptId: string;
  liveLease: boolean;
}): Promise<boolean> {
  const client = (args.database ?? getDb()) as Db;
  const [owner] = await client
    .select({
      id: runs.id,
      agentKind: runs.agentKind,
      resultContract: runs.resultContract,
    })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.runId, runs.id))
    .where(eq(workspaces.id, args.workspaceId));

  if (owner) assertCodeDeliveryAllowed(owner, "reattach");
  const freshRemovalAt = new Date(Date.now() + gcAgeDays() * 86_400_000);
  const collectedByGc = client
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.id, workspaces.runId),
        inArray(runs.status, [...WORKTREE_TTL_RUN_STATUSES]),
      ),
    );
  const rows = await client
    .update(workspaces)
    .set({
      removedAt: null,
      scheduledRemovalAt: sql`CASE WHEN EXISTS (${collectedByGc}) THEN ${freshRemovalAt}::timestamptz ELSE NULL END`,
      ...RELEASED_LIFECYCLE_CLAIM,
    })
    .where(
      and(
        eq(workspaces.id, args.workspaceId),
        eq(workspaces.lifecycleOperationName, "reattach"),
        eq(workspaces.lifecycleOperationAttemptId, args.attemptId),
        ...(args.liveLease
          ? [
              eq(workspaces.lifecycleOperationState, "claiming"),
              gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
            ]
          : []),
      ),
    )
    .returning({
      id: workspaces.id,
      scheduledRemovalAt: workspaces.scheduledRemovalAt,
    });

  if (rows.length > 0) {
    log.info(
      {
        workspaceId: args.workspaceId,
        attemptId: args.attemptId,
        scheduledRemovalAt: rows[0].scheduledRemovalAt,
      },
      "reattach recorded",
    );
  }

  return rows.length > 0;
}

// C31: a directory at the worktree path is adopted only when it is this run's
// own crashed attempt — its provenance names the run AND git registers it as a
// worktree of the parent repo on the internal branch. Anything else is refused
// untouched, and a directory with foreign provenance is refused before any git
// call.
async function adoptsOwnAttempt(
  runId: string,
  workspace: { worktreePath: string; parentRepoPath: string; branch: string },
): Promise<boolean> {
  const present =
    (await worktreePresence([workspace.worktreePath])).get(
      workspace.worktreePath,
    ) === true;

  if (!present) return false;

  const provenance = await readWorktreeProvenanceMetadata(
    workspace.worktreePath,
  ).catch(() => null);
  const own =
    provenance?.runId === runId &&
    (await listWorktrees(workspace.parentRepoPath)).some(
      (entry) =>
        entry.path === workspace.worktreePath &&
        entry.branch === `refs/heads/${workspace.branch}`,
    );

  if (own) return true;

  throw new MaisterError(
    "CONFLICT",
    `the worktree path of run ${runId} is occupied by something that is not its own worktree — nothing was changed`,
    { details: { reason: "worktree_path_occupied" } },
  );
}

// Provenance v2 rebuilt from the database, the shape each launcher stamps
// (`services/runs.ts`, `agents/launch.ts`, `scratch-runs/service.ts`): a flow
// run also names its task and flow revision, which promotion's commit
// trailers read back.
async function reattachProvenance(
  db: Db,
  ctx: LifecycleContext,
  workspace: LifecycleWorkspace,
): Promise<MaisterProvenance> {
  const rows = await db
    .select({
      createdAt: workspaces.createdAt,
      flowRevision: runs.flowRevision,
      flowRefId: flows.flowRefId,
    })
    .from(workspaces)
    .innerJoin(runs, eq(runs.id, workspaces.runId))
    .leftJoin(flows, eq(flows.id, runs.flowId))
    .where(eq(workspaces.id, workspace.id));
  const row = rows[0];
  const flowRun = ctx.run.runKind === "flow";

  return {
    version: 2,
    runId: ctx.run.id,
    parentRepoPath: workspace.parentRepoPath,
    projectId: ctx.run.projectId,
    branch: workspace.branch,
    workspaceKind: ctx.run.runKind,
    createdAt: new Date(row?.createdAt ?? Date.now()).toISOString(),
    ...(flowRun && ctx.task && ctx.project.taskKey
      ? { task: `${ctx.project.taskKey}-${ctx.task.number}` }
      : {}),
    ...(flowRun && row?.flowRefId
      ? { flow: `${row.flowRefId}@${row.flowRevision}` }
      : {}),
  };
}

// ADR-181 D10 — re-create a removed (or vanished) worktree from the first
// source that resolves (local branch → publication → archive ref). The row
// turns usable LAST, so a crash in between leaves a worktree the reconciler
// completes and a retry adopts (C31), never a usable row without a tree.
export async function reattachWorkbench(
  runId: string,
  options?: WorkbenchGitOptions,
): Promise<ReattachWorkbenchResult> {
  const deps = depsFromOptions(options);
  const git = gitDepsFromOptions(options);
  const sessionUser = await deps.requireActiveSession();
  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = sessionUser.id;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    "recoverRun",
    sessionUser.id,
  );
  requireActionAllowed(ctx, "reattach");

  const workspace = ctx.workspace;

  if (workspace === null) {
    throw new MaisterError(
      "PRECONDITION",
      `workbench run ${runId} has no workspace`,
    );
  }

  const adopting = await adoptsOwnAttempt(runId, workspace);
  const claim = await deps.claimLifecycleOperation({
    runId,
    workspaceId: workspace.id,
    operation: "reattach",
    expectedRunStatus: ctx.run.status,
    actorUserId: ctx.viewerUserId ?? null,
  });
  // Set once this attempt's `worktree add` landed and cleared again once its
  // provenance names the run: from then on the tree is an adoptable attempt
  // (C31), never an orphan to compensate.
  let unstampedTree = false;

  try {
    const revived = adopting
      ? {
          source: "local" as const,
          head: await headCommit({ worktreePath: workspace.worktreePath }),
        }
      : await reviveWorktreeForWorkspace({
          parentRepoPath: workspace.parentRepoPath,
          worktreePath: workspace.worktreePath,
          branch: workspace.branch,
          published: publishedTarget(workspace),
          archivedBranch: workspace.archivedBranch,
        });

    unstampedTree = !adopting;
    await installWorktreeProvenance({
      worktreePath: workspace.worktreePath,
      metadata: await reattachProvenance(git.db(), ctx, workspace),
    });
    unstampedTree = false;
    await deps.renewLifecycleOperationLease({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
    });

    if (
      !(await recordReattached({
        database: git.db(),
        workspaceId: workspace.id,
        attemptId: claim.attemptId,
        liveLease: true,
      }))
    ) {
      throw new MaisterError(
        "CONFLICT",
        `lifecycle operation claim lost for workspace ${workspace.id}`,
      );
    }

    log.info(
      { runId, workspaceId: workspace.id, ...revived, adopted: adopting },
      "workbench re-attached",
    );

    return { ok: true, runId, source: revived.source, head: revived.head };
  } catch (err) {
    log.warn(
      {
        runId,
        workspaceId: workspace.id,
        attemptId: claim.attemptId,
        unstampedTree,
        errorCode: err instanceof MaisterError ? err.code : "unknown",
      },
      "reattach failed",
    );
    // D10 step 4: a tree without provenance is one nothing can trust or adopt —
    // remove the worktree this attempt added (as `addWorktree` compensates).
    // A stamped tree stays for the retry to adopt and the reconciler to finish.
    if (unstampedTree) {
      await removeWorktree({
        projectRepoPath: workspace.parentRepoPath,
        worktreePath: workspace.worktreePath,
        force: true,
      }).catch((cleanupErr: unknown) => {
        log.error(
          {
            runId,
            err:
              cleanupErr instanceof Error
                ? cleanupErr.message
                : String(cleanupErr),
          },
          "reattach failed and its worktree could not be removed",
        );
      });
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

export type OpenPullRequestInput = {
  title?: string;
  body?: string;
  closingReference?: string;
  draft?: boolean;
  targetBranch?: string;
};

export type OpenPullRequestResult = {
  ok: true;
  runId: string;
  url: string;
  number: number;
  state: "open";
  reused: boolean;
  draft: boolean;
  targetBranch: string;
};

// D11 step 2: the target an Open PR resolves — the request's, else the
// recorded one, else the project main branch; a scratch run is target-locked
// exactly as its promotion is (D13), so a later finalize finds the same PR.
async function pullRequestTarget(
  db: Db,
  ctx: LifecycleContext,
  workspace: LifecycleWorkspace,
  requested: string | undefined,
): Promise<string> {
  if (ctx.run.runKind !== "scratch") {
    return requested ?? workspace.targetBranch ?? ctx.project.mainBranch;
  }

  const rows = await db
    .select({
      baseBranch: scratchRuns.baseBranch,
      targetBranch: scratchRuns.targetBranch,
    })
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, ctx.run.id));

  if (!rows[0]) {
    throw new MaisterError(
      "PRECONDITION",
      `scratch metadata not found: ${ctx.run.id}`,
    );
  }

  return scratchPromotionTarget(rows[0], requested);
}

// ADR-181 D11 — open, or find by head/base, the provider PR for a run's
// published branch. Every refusal lands before the claim; the provider call
// runs under it; the PR's rows are the AFTER-side write (D19), so a crash in
// between is repaired by a retry that finds the PR and records it.
export async function openPullRequest(
  runId: string,
  input: OpenPullRequestInput,
  options: WorkbenchGitOptions & { origin: string },
): Promise<OpenPullRequestResult> {
  const deps = depsFromOptions(options);
  const git = gitDepsFromOptions(options);
  const sessionUser = await deps.requireActiveSession();
  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = sessionUser.id;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    "promoteRun",
    sessionUser.id,
  );
  await assertNativeProjectPublication(git.db, ctx.run);

  const continuationWitness =
    ctx.workspace?.branchDelivery?.continuationWitness;

  if (continuationWitness) {
    if (continuationWitness.predecessor.pr) {
      const origPr = continuationWitness.predecessor.pr;

      log.warn(
        {
          runId,
          workspaceId: ctx.workspace!.id,
          prNumber: origPr.number,
          reason: "duplicate_pr_forbidden",
        },
        "refusing openPullRequest on existing-PR branch continuation",
      );
      throw new MaisterError(
        "PRECONDITION",
        `Original pull request #${origPr.number} already tracks this branch; confirm updating the existing branch instead of opening a duplicate PR`,
        {
          details: {
            reason: "duplicate_pr_forbidden",
            prNumber: origPr.number,
            prUrl: origPr.url,
          },
        },
      );
    }

    log.warn(
      {
        runId,
        workspaceId: ctx.workspace!.id,
        remote: continuationWitness.published.remote,
        remoteBranch: continuationWitness.published.branch,
        reason: "existing_branch_strategy_invalid",
      },
      "refusing openPullRequest on branch-only continuation",
    );
    throw new MaisterError(
      "PRECONDITION",
      `Branch-only continuation targets ${continuationWitness.published.remote}/${continuationWitness.published.branch}; confirm updating the existing branch instead of opening a pull request`,
      {
        details: {
          reason: "existing_branch_strategy_invalid",
          remote: continuationWitness.published.remote,
          remoteBranch: continuationWitness.published.branch,
        },
      },
    );
  }

  requireActionAllowed(ctx, "openPr");

  const workspace = requireWorkspace(ctx);

  const porcelain = await deps.statusPorcelain({
    worktreePath: workspace.worktreePath,
  });

  if (porcelain.trim() !== "") {
    throw new MaisterError(
      "PRECONDITION",
      `the worktree of run ${runId} has uncommitted changes — commit or discard them first`,
      { details: { reason: "dirty_worktree" } },
    );
  }

  const publishedBranch = workspace.publishedBranch ?? null;

  if (publishedBranch === null) {
    throw new MaisterError(
      "PRECONDITION",
      `run ${runId} is not published — publish it first`,
      { details: { reason: "not_published" } },
    );
  }
  // C24: gh/glab run in the parent checkout and resolve `--head` in the base
  // repository, so the publication must live on `origin`.
  if (workspace.publishedRemote !== "origin") {
    throw new MaisterError(
      "PRECONDITION",
      `run ${runId} is published to ${workspace.publishedRemote}, not origin — publish it to origin first`,
      { details: { reason: "published_remote_not_origin" } },
    );
  }

  const recorded = workspace.branchDelivery?.publishedSource;
  const source = recorded || ctx.run.executionWitness?.predecessorHandoff
    ? await requireCorrectionSource(workspace.parentRepoPath, "origin", publishedBranch, recorded)
    : undefined;
  const [head, publishedHead] = await Promise.all([
    deps.headCommit({ worktreePath: workspace.worktreePath }),
    deps.remoteBranchHead({
      projectRepoPath: workspace.parentRepoPath,
      remote: "origin",
      branch: publishedBranch,
      ...(source && { repositoryDigest: source.repositoryDigest }),
    }),
  ]);

  if (publishedHead === null) {
    throw new MaisterError(
      "PRECONDITION",
      `origin/${publishedBranch} does not exist — publish run ${runId} first`,
      { details: { reason: "not_published" } },
    );
  }
  if (publishedHead !== head || (source && source.head !== head)) {
    throw new MaisterError(
      "PRECONDITION",
      `origin/${publishedBranch} is not the worktree's HEAD — publish run ${runId} first`,
      { details: { reason: "publish_stale" } },
    );
  }

  const targetBranch = await pullRequestTarget(
    git.db(),
    ctx,
    workspace,
    input.targetBranch,
  );

  const checkPolicy = () =>
    assertCurrentDeliveryPolicy(git.db(), ctx.run.projectId, {
      strategy: "pull_request",
      trigger: "manual",
      push: "never",
      targetBranch,
    });

  await checkPolicy();
  await resolvePromotionTarget({
    projectRepoPath: workspace.parentRepoPath,
    targetBranch,
  });

  const adapter = await preflightedPrAdapter({
    project: ctx.project,
    parentRepoPath: workspace.parentRepoPath,
    repositoryDigest: source?.repositoryDigest,
  });
  const draft = input.draft === true;
  const claim = await deps.claimLifecycleOperation({
    runId,
    workspaceId: workspace.id,
    operation: "prOpen",
    expectedRunStatus: ctx.run.status,
    actorUserId: ctx.viewerUserId ?? null,
  });

  const authorize = async (): Promise<void> => {
    await assertNativeProjectPublication(git.db, ctx.run);
    await checkPolicy();
    await authorizeLifecycleRun(
      deps,
      runId,
      ctx.run.projectId,
      "promoteRun",
      sessionUser.id,
    );
  };

  try {
    await authorize();
    const closingReference = await closingReferenceForRun(git.db(), ctx.run, ctx.project);

    if (input.closingReference !== undefined)
      assertClosingReferenceMatches(input.closingReference, closingReference);
    const defaults = pullRequestDefaults({
      run: ctx.run,
      internalBranch: workspace.branch,
      sourceBranch: publishedBranch,
      targetBranch,
      taskKey:
        ctx.task && ctx.project.taskKey
          ? `${ctx.project.taskKey}-${ctx.task.number}`
          : null,
      taskTitle: ctx.task?.title ?? null,
      origin: options.origin,
      closingReference,
    });
    const body = input.body === undefined
      ? defaults.body
      : [input.body, input.closingReference].filter(Boolean).join("\n\n");
    const pr = await createPublicationPullRequest({
      adapter,
      source,
      authorize,
      project: ctx.project,
      run: ctx.run,
      closingReference:
        input.body === undefined
          ? closingReference
          : (input.closingReference ?? null),
      database: git.db(),
      workspaceId: workspace.id,
      worktreePath: workspace.worktreePath,
      fence: { kind: "lifecycle", attemptId: claim.attemptId },
      request: {
        repoPath: workspace.parentRepoPath,
        remote: "origin",
        sourceBranch: publishedBranch,
        targetBranch,
        title: input.title ?? defaults.title,
        body,
        draft,
      },
    });

    if (
      !(await recordPullRequestOpened({
        database: git.db(),
        workspaceId: workspace.id,
        attemptId: claim.attemptId,
        operation: "prOpen",
        source,
        pr,
        targetBranch,
      }))
    ) {
      throw new MaisterError(
        "CONFLICT",
        `the open-PR claim of run ${runId} was lost; the PR exists and a retry records it`,
      );
    }

    log.info(
      {
        runId,
        workspaceId: workspace.id,
        prNumber: pr.number,
        reused: pr.reused,
        draft: pr.reused ? false : draft,
        sourceBranch: publishedBranch,
        targetBranch,
      },
      "pull request opened for the run's published branch",
    );

    return {
      ok: true,
      runId,
      url: pr.url,
      number: pr.number,
      state: "open",
      reused: pr.reused,
      // A reused PR was returned untouched: this request made nothing a draft.
      draft: pr.reused ? false : draft,
      targetBranch,
    };
  } catch (err) {
    log.warn(
      {
        runId,
        workspaceId: workspace.id,
        attemptId: claim.attemptId,
        errorCode: err instanceof MaisterError ? err.code : "unknown",
      },
      "open-PR failed",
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

export type FinalizePullRequestInput = {
  reviewedTargetCommit?: string;
  allowTargetDrift?: boolean;
};

// ADR-181 D12 — finalize a PR-backed run to Done. From Review it IS
// `promoteRun(pull_request)`: readiness, the drift gate and every promotion
// gate apply, and the operator's reviewed target rides along (C23). From
// Crashed | Failed | Abandoned it is the parked finalize under the promotion
// claim, at the head the recorded PR carries as the provider reports it (Codex
// F5) — which must be the worktree's HEAD, so the promoted head is what the
// operator reviewed. The latest publication is not the PR: publishing the next
// commit elsewhere leaves the PR where it was.
export async function finalizePullRequestRun(
  runId: string,
  input: FinalizePullRequestInput,
  options?: WorkbenchGitOptions,
): Promise<PromoteRunResult> {
  const deps = depsFromOptions(options);
  const sessionUser = await deps.requireActiveSession();
  const promoteCtx: PromoteRunContext = {
    sessionUser,
    authorize: (projectId) =>
      authorizeLifecycleRun(
        deps,
        runId,
        projectId,
        "promoteRun",
        sessionUser.id,
      ),
  };

  if (!options?.deps) {
    const [addressed] = await getDb()
      .select({ projectId: workspaces.projectId })
      .from(workspaces)
      .where(
        and(
          eq(workspaces.runId, runId),
          eq(workspaces.ownershipKind, "host_owned"),
        ),
      );

    if (addressed) {
      await promoteCtx.authorize(addressed.projectId);
      assertParkedPullRequestInput(input);

      return finalizeParkedPullRequest({ runId, ctx: promoteCtx });
    }
  }
  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = sessionUser.id;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    "promoteRun",
    sessionUser.id,
  );
  await assertNativeProjectPublication(gitDepsFromOptions(options).db, ctx.run);
  requireActionAllowed(ctx, "finalizePr");

  if (ctx.run.status === "Review") {
    return promoteRun(
      runId,
      {
        mode: "pull_request",
        reviewedTargetCommit: input.reviewedTargetCommit,
        allowTargetDrift: input.allowTargetDrift,
      },
      promoteCtx,
    );
  }

  assertParkedPullRequestInput(input);

  const workspace = requireWorkspace(ctx);
  const prNumber: number | null = workspace.prNumber ?? null;

  if (prNumber === null || !workspace.prUrl) {
    throw new MaisterError(
      "PRECONDITION",
      `no pull request is recorded for run ${runId}`,
      { details: { reason: "pr_missing" } },
    );
  }

  const [head, pr] = await Promise.all([
    deps.headCommit({ worktreePath: workspace.worktreePath }),
    readRecordedPullRequest({
      project: ctx.project,
      parentRepoPath: workspace.parentRepoPath,
      prNumber,
      prUrl: workspace.prUrl,
    }),
  ]);

  if (pr.state === "closed") {
    throw new MaisterError(
      "PRECONDITION",
      `pull request #${prNumber} of run ${runId} is closed`,
      { details: { reason: "pr_closed" } },
    );
  }
  if (pr.headSha !== head) {
    log.info(
      { runId, prNumber, prState: pr.state, prHead: pr.headSha, head },
      "parked PR finalize refused — the PR does not carry the worktree's HEAD",
    );
    throw pr.state === "merged"
      ? mergedPullRequestBehind({ runId, prNumber, prHead: pr.headSha, head })
      : new MaisterError(
          "PRECONDITION",
          `pull request #${prNumber} is at ${pr.headSha}, not at the worktree's HEAD — publish run ${runId} first`,
          { details: { reason: "publish_stale" } },
        );
  }

  return finalizeParkedPullRequest({
    runId,
    ctx: promoteCtx,
    localObservation: { url: workspace.prUrl, number: prNumber, baseRef: pr.baseRef, head },
  });
}

function assertParkedPullRequestInput(input: FinalizePullRequestInput): void {
  if (
    input.reviewedTargetCommit !== undefined ||
    input.allowTargetDrift !== undefined
  )
    throw new MaisterError(
      "CONFIG",
      "reviewedTargetCommit and allowTargetDrift apply to a Review run only",
      { details: { reason: "review_only_field" } },
    );
}
