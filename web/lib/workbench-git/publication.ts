import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { TaskLaunchExecutionWitness } from "@/lib/tasks/execution-witness-types";
import type { BranchUpstream } from "@/lib/worktree";
import type { PrResult } from "@/lib/runs/pr-adapter";
import type { PushBranchArgs } from "@/lib/worktree/remotes";
import type { WorkspaceBranchDeliveryRecord } from "./branch-continuation";

import { and, eq, gt, sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { retryDigest } from "@/lib/agents/retry-digest";
import { getDb } from "@/lib/db/client";
import { projects, workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { branchNameSchema } from "@/lib/git-ref-names";
import { RELEASED_LIFECYCLE_CLAIM } from "@/lib/runs/lifecycle-claim";
import { GitPushRejectedError, isCommitAncestor, publicationRepositoryDigest, remoteBranchHead } from "@/lib/worktree/remotes";
import {
  DEFAULT_PUBLIC_BRANCH_TEMPLATE,
  attemptFromBranch,
  renderPublicBranchName,
} from "@/lib/workbench-git/public-branch-name";

type Db = Pick<ExecutionDb, "update">;

const log = pino({
  name: "workbench-git-publication",
  level: process.env.LOG_LEVEL ?? "info",
});

/** A PR or branch publication must never write to its own integration destination. */
export function assertDedicatedPublicBranch(
  remoteBranch: string,
  mainBranch: string | null | undefined,
  baseBranch: string | null,
  targetBranch: string | null | undefined,
): void {
  if ([mainBranch, baseBranch, targetBranch].includes(remoteBranch)) {
    throw new MaisterError(
      "PRECONDITION",
      "The public branch is a base or target branch. Select a dedicated public branch for this Run",
      { details: { reason: "protected_publication_target" } },
    );
  }
}

export type PublishNameSource = "upstream" | "request" | "template";

type PublicationRun = {
  executionWitness?: TaskLaunchExecutionWitness | null;
};

/** A successor may update only a publication recorded for its own workspace. */
export function requiresNewPublication(
  run: PublicationRun,
  workspace: { publishedBranch?: string | null; publishedRemote?: string | null },
  remote: string,
  branch: string,
): boolean {
  return !!run.executionWitness?.predecessorHandoff &&
    (workspace.publishedRemote !== remote || workspace.publishedBranch !== branch);
}

export type PublishNameInput = PublicationRun & {
  runId: string;
  internalBranch: string;
  remote: string;
  // The operator's explicit name (the publish dialog), or null.
  requested: string | null;
  // `projects.public_branch_template`; absent → the default.
  template: string | null | undefined;
  // `<projects.task_key>-<tasks.number>`, or null for a task-less run.
  taskKey: string | null;
  taskTitle: string | null;
  // `workspaces.published_branch/remote` — the durable record of the last
  // publish (the upstream config can be lost: a re-attach from the archive, a
  // recovered worktree).
  recordedBranch: string | null;
  recordedRemote: string | null;
  // A PR recorded BEFORE ADR-181 was opened from the INTERNAL name (promotion
  // pushed `origin/<internal>`) and has no publication record.
  legacyPrHead: boolean;
  // `branchUpstream(internal)` read by the caller.
  upstream: BranchUpstream | null;
};

// ADR-181 D4 step 2 — the ONE answer to "under which name is this run's branch
// published on `remote`?", shared by publish and pull-request promotion. An
// EXISTING publication on that remote fixes the name — (a) the upstream,
// (a2) the recorded publication, (a3) a pre-ADR-181 PR's internal head — and a
// different request is refused loudly, never silently forked into a second
// branch (and a second PR). Only then (b) the operator's name, (c) the template.
// `source: "upstream"` names every fixed case.
export function resolvePublishName(input: PublishNameInput): {
  name: string;
  source: PublishNameSource;
} {
  // A correction can inherit the predecessor's upstream. Only its own
  // durable publication can pin a successor to an existing destination.
  const successor = !!input.executionWitness?.predecessorHandoff;
  const fixed =
    !successor && input.upstream !== null && input.upstream.remote === input.remote
      ? input.upstream.branch
      : input.recordedBranch !== null && input.recordedRemote === input.remote
        ? input.recordedBranch
        : input.legacyPrHead && input.remote === "origin"
          ? input.internalBranch
          : null;

  if (fixed !== null) {
    if (input.requested !== null && input.requested !== fixed) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${input.runId} is already published as ${input.remote}/${fixed}; its public name cannot change`,
        { details: { reason: "public_name_fixed" } },
      );
    }
    if (input.recordedBranch !== null && input.recordedBranch !== fixed) {
      log.warn(
        {
          runId: input.runId,
          recordedBranch: input.recordedBranch,
          fixedBranch: fixed,
        },
        "published_branch disagrees with the branch upstream — the upstream wins",
      );
    }

    return { name: fixed, source: "upstream" };
  }

  if (input.requested !== null) {
    const parsed = branchNameSchema.safeParse(input.requested);

    if (!parsed.success) {
      throw new MaisterError(
        "PRECONDITION",
        `Invalid branchName: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }

    return { name: parsed.data, source: "request" };
  }

  const template = input.template ?? DEFAULT_PUBLIC_BRANCH_TEMPLATE;

  return {
    name: renderPublicBranchName(
      successor ? `${template}-${input.runId.slice(0, 8)}` : template,
      {
        taskKey: input.taskKey,
        title: input.taskTitle,
        attempt: attemptFromBranch(input.internalBranch),
        runId: input.runId,
      },
    ),
    source: "template",
  };
}

export type WorkspacePublishNameInput = PublicationRun & {
  runId: string;
  remote: string;
  requested: string | null;
  workspace: {
    branch: string;
    publishedBranch?: string | null;
    publishedRemote?: string | null;
    prUrl?: string | null;
    branchDelivery?: WorkspaceBranchDeliveryRecord | null;
  };
  project?: {
    publicBranchTemplate?: string | null;
    taskKey?: string | null;
  } | null;
  task?: {
    number: number;
    title: string | null;
  } | null;
  upstream: BranchUpstream | null;
};

export function resolveWorkspacePublishName(input: WorkspacePublishNameInput): {
  name: string;
  source: PublishNameSource;
} {
  const pending = input.workspace.branchDelivery?.pendingCreation;

  return resolvePublishName({
    runId: input.runId,
    executionWitness: input.executionWitness,
    internalBranch: input.workspace.branch,
    remote: input.remote,
    requested: input.requested ?? (pending?.remote === input.remote ? pending.branch : null),
    template: input.project?.publicBranchTemplate,
    taskKey:
      input.task && input.project?.taskKey
        ? `${input.project.taskKey}-${input.task.number}`
        : null,
    taskTitle: input.task?.title ?? null,
    recordedBranch: input.workspace.publishedBranch ?? null,
    recordedRemote: input.workspace.publishedRemote ?? null,
    legacyPrHead:
      (input.workspace.prUrl ?? null) !== null &&
      (input.workspace.publishedBranch ?? null) === null,
    upstream: input.upstream,
  });
}

// ADR-181 D7: where a run's branch lives on a remote — its publication when
// recorded, else `origin` under the internal name (the pre-ADR-181 shape). The
// sync push and its recovery, the re-attach revival and the reattach-source
// fact all read the branch back from here.
type PublishedSource = NonNullable<WorkspaceBranchDeliveryRecord["publishedSource"]>;
export type PublishedTarget = { remote: string; remoteBranch: string; source?: PublishedSource };

/** Bind the candidate inspected before push to the observed ref at the single approved destination. */
export async function verifyPublishedSource(
  projectRepoPath: string,
  remote: string,
  branch: string,
  head: string,
): Promise<PublishedSource | undefined> {
  const repositoryDigest = await publicationRepositoryDigest(projectRepoPath, remote);

  if (!repositoryDigest) return undefined;
  const observed = await remoteBranchHead({ projectRepoPath, remote, branch, repositoryDigest });

  if (observed !== head)
    throw new MaisterError("CONFLICT", "The published branch no longer matches the pushed commit", {
      details: { reason: "prior_head_changed" },
    });
  return { remote, branch, head, repositoryDigest };
}

/** A user can edit the suggested name, but the facts behind the suggestion must still match. */
export async function correctionPublicationReview(input: {
  runId: string;
  remote: string;
  head: string;
  workspace: WorkspacePublishNameInput["workspace"] & { id: string; parentRepoPath: string; publishedAt?: Date | null };
  project: WorkspacePublishNameInput["project"];
  task: WorkspacePublishNameInput["task"];
}): Promise<string | null> {
  const { workspace, remote, project, task } = input;
  const repositoryDigest = await publicationRepositoryDigest(workspace.parentRepoPath, remote);

  if (!repositoryDigest) return null;

  return retryDigest({
    runId: input.runId, workspaceId: workspace.id, head: input.head, remote, repositoryDigest,
    branch: workspace.branch, publishedRemote: workspace.publishedRemote ?? null,
    publishedBranch: workspace.publishedBranch ?? null, publishedAt: workspace.publishedAt?.toISOString() ?? null,
    source: workspace.branchDelivery?.publishedSource ?? null, pending: workspace.branchDelivery?.pendingCreation ?? null,
    ...(workspace.branchDelivery?.pendingUpdate ? { pendingUpdate: workspace.branchDelivery.pendingUpdate } : {}),
    template: project?.publicBranchTemplate ?? null, taskKey: project?.taskKey ?? null,
    number: task?.number ?? null, title: task?.title ?? null, prUrl: workspace.prUrl ?? null,
  });
}

function correctionDestinationChanged(): MaisterError {
  return new MaisterError("CONFLICT", "The correction publication destination changed", {
    details: { reason: "repository_identity_mismatch" },
  });
}

/** Fail before worktree edits as well as when the push is about to run. */
export async function requireCorrectionSource(
  projectRepoPath: string,
  remote: string,
  branch: string,
  prior: PublishedSource | undefined,
): Promise<PublishedSource> {
  if (!prior || prior.remote !== remote || prior.branch !== branch ||
    prior.repositoryDigest !== await publicationRepositoryDigest(projectRepoPath, remote))
    throw correctionDestinationChanged();
  return prior;
}

type CorrectionPush = {
  database: ExecutionDb;
  workspaceId: string;
  fence: RecordPublishedInput["fence"];
  projectRepoPath: string;
  remote: string;
  branch: string;
  localBranch: string;
  head: string;
  authorize: () => Promise<void>;
  push: (input: PushBranchArgs) => Promise<void>;
};

type PendingPublication = NonNullable<WorkspaceBranchDeliveryRecord["pendingCreation"]>;

/** Record the previous effect, then require a new decision against that verified lease. */
async function reconcileEarlierPublication(
  args: CorrectionPush,
  pending: PendingPublication,
): Promise<never> {
  await args.authorize();
  const { remote, branch, head } = pending;
  const source = await verifyPublishedSource(args.projectRepoPath, remote, branch, head);

  if (!source || source.repositoryDigest !== pending.repositoryDigest) throw correctionDestinationChanged();
  await recordPublished({
    database: args.database, workspaceId: args.workspaceId, fence: args.fence,
    remote, branch, source, at: new Date(),
  });
  log.info({
    workspaceId: args.workspaceId, previousAttemptId: pending.attemptId, attemptId: args.fence.attemptId,
  }, "[FIX:Z03] reconciled earlier publication before reviewing a newer checkout");
  throw new MaisterError("CONFLICT", "Previous publication verified. Review the current commit before publishing again", {
    details: { reason: "review_source_changed" },
  });
}

async function loadCorrectionDelivery(args: CorrectionPush): Promise<WorkspaceBranchDeliveryRecord | null> {
  const [row] = await args.database.select({ delivery: workspaces.branchDelivery })
    .from(workspaces).where(and(eq(workspaces.id, args.workspaceId), ...publicationFence(args.fence)));

  if (!row) throw new MaisterError("CONFLICT", "Publication claim lost before correction push");
  return row.delivery;
}

async function pushCorrection(
  args: CorrectionPush,
  prior: PublishedSource | null,
  repositoryDigest: string,
  delivery: WorkspaceBranchDeliveryRecord | null,
): Promise<void> {
  const { database, workspaceId, fence, projectRepoPath, remote, branch, head } = args;
  const candidate = { ...fence, remote, branch, head, repositoryDigest };
  const pending = prior ? { pendingUpdate: { ...candidate, priorHead: prior.head } } : { pendingCreation: candidate };
  const owner = and(eq(workspaces.id, workspaceId), ...publicationFence(fence));
  const [saved] = await database.update(workspaces).set({
    branchDelivery: sql`coalesce(${workspaces.branchDelivery}, '{"target":null,"error":null}'::jsonb) || ${JSON.stringify(pending)}::jsonb`,
  }).where(and(owner, sql`${workspaces.branchDelivery} IS NOT DISTINCT FROM
    ${delivery ? JSON.stringify(delivery) : null}::jsonb`)).returning({ id: workspaces.id });

  if (!saved) throw new MaisterError("CONFLICT", "Publication claim or destination changed before correction push");
  try {
    await args.push({
      projectRepoPath, remote, branch: args.localBranch, remoteBranch: branch,
      sourceCommit: head, repositoryDigest,
      ...(prior ? { requireExistingLeaseSha: prior.head } : { force: true, leaseSha: null }),
    });
  } catch (error) {
    // A confirmed rejection rules out ownership. Keep uncertain writes for
    // verified readback, even if this claim has since been superseded.
    if (error instanceof GitPushRejectedError) {
      await database.update(workspaces).set({
        branchDelivery: sql`${workspaces.branchDelivery} - 'pendingCreation' - 'pendingUpdate'`,
      }).where(and(eq(workspaces.id, workspaceId),
        sql`${workspaces.branchDelivery} @> ${JSON.stringify(pending)}::jsonb`));
    }
    throw error;
  }
}

/** A correction's recorded public name is only usable with its original repository and lease. */
export async function updateCorrectionPublication(args: CorrectionPush & {
  prior: PublishedSource | undefined;
  confirmedHead?: string;
}): Promise<PublishedSource> {
  const { projectRepoPath, remote, branch, head } = args;
  const prior = await requireCorrectionSource(projectRepoPath, remote, branch, args.prior);
  const delivery = await loadCorrectionDelivery(args);
  const previous = delivery?.pendingUpdate;
  const recorded = delivery?.publishedSource;

  if (delivery?.pendingCreation || !recorded ||
      recorded.remote !== remote || recorded.branch !== branch ||
      recorded.repositoryDigest !== prior.repositoryDigest || recorded.head !== prior.head ||
      (previous && (previous.repositoryDigest !== prior.repositoryDigest || previous.remote !== remote ||
        previous.branch !== branch || previous.priorHead !== prior.head))) throw correctionDestinationChanged();
  const observed = await remoteBranchHead({ projectRepoPath, remote, branch, repositoryDigest: prior.repositoryDigest });

  if (previous && observed === previous.head && head !== previous.head)
    return reconcileEarlierPublication(args, previous);
  if (observed !== prior.head && (!previous || observed !== previous.head))
    throw new MaisterError("CONFLICT", "The published correction head changed", {
      details: { reason: "prior_head_changed" },
    });

  if (observed !== head) {
    if (args.confirmedHead && args.confirmedHead !== prior.head)
      throw new MaisterError("CONFLICT", "The published correction head changed", {
        details: { reason: "prior_head_changed" },
      });
    if (!args.confirmedHead && !await isCommitAncestor({ projectRepoPath, ancestor: prior.head, descendant: head }))
      throw new GitPushRejectedError("The correction would replace published history");
    await args.authorize();
    await pushCorrection(args, prior, prior.repositoryDigest, delivery);
  } else {
    await args.authorize();
  }
  const source = await verifyPublishedSource(projectRepoPath, remote, branch, head);

  if (!source || source.repositoryDigest !== prior.repositoryDigest) throw correctionDestinationChanged();
  return source;
}

export function defaultPublicationRemote(remotes: string[]): string | null {
  return remotes.includes("origin") ? "origin" : (remotes[0] ?? null);
}

export function publishedTarget(workspace: {
  branch: string;
  publishedBranch?: string | null;
  publishedRemote?: string | null;
}): PublishedTarget {
  return workspace.publishedBranch && workspace.publishedRemote
    ? {
        remote: workspace.publishedRemote,
        remoteBranch: workspace.publishedBranch,
      }
    : { remote: "origin", remoteBranch: workspace.branch };
}

export type RecordPublishedInput = {
  database?: Db;
  workspaceId: string;
  remote: string;
  branch: string;
  at: Date;
  source?: PublishedSource;
  localSource?: { projectRepoPath: string; head: string };
  // The claim the push ran under: publish and sync hold the lifecycle slot,
  // pull-request promotion holds the promotion claim.
  fence: { kind: "lifecycle" | "promotion"; attemptId: string };
};

function publicationFence(claim: RecordPublishedInput["fence"]): SQL[] {
  return claim.kind === "lifecycle"
    ? [
        eq(workspaces.lifecycleOperationAttemptId, claim.attemptId),
        eq(workspaces.lifecycleOperationState, "claiming"),
        gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
      ]
    : [
        eq(workspaces.promotionAttemptId, claim.attemptId),
        eq(workspaces.promotionState, "claiming"),
      ];
}

function recordedPublication(source: PublishedSource): SQL {
  return sql`${workspaces.publishedRemote} = ${source.remote}
    AND ${workspaces.publishedBranch} = ${source.branch}
    AND ${workspaces.branchDelivery}->'publishedSource' = ${JSON.stringify(source)}::jsonb`;
}

/** Re-read the publication and its provider under the live claim after Git or provider waits. */
export async function assertClaimedPublication(input: {
  database: ExecutionDb;
  workspaceId: string;
  source: PublishedSource;
  fence: RecordPublishedInput["fence"];
  project: { repoUrl?: string | null; provider?: string | null } | null;
}): Promise<void> {
  const [current] = await input.database
    .select({ repoUrl: projects.repoUrl, provider: projects.provider })
    .from(workspaces)
    .innerJoin(projects, eq(workspaces.projectId, projects.id))
    .where(and(
      eq(workspaces.id, input.workspaceId),
      ...publicationFence(input.fence),
      recordedPublication(input.source),
    ));

  if (!current || current.repoUrl !== (input.project?.repoUrl ?? null) ||
    current.provider !== (input.project?.provider ?? null)) throw correctionDestinationChanged();
}

/** A fresh correction may reconcile only its own pinned, create-only attempt. */
export async function createFreshPublication(args: CorrectionPush & {
  observedHead: string | null;
  expectedRepositoryDigest?: string;
  reviewedCreation?: { attemptId: string; head: string };
}): Promise<void> {
  const { workspaceId, fence, projectRepoPath, remote, branch, head } = args;
  const repositoryDigest = await publicationRepositoryDigest(projectRepoPath, remote);

  if (!repositoryDigest) {
    throw new MaisterError("PRECONDITION", "The correction requires one verifiable Git destination", {
      details: { reason: "repository_identity_mismatch" },
    });
  }
  if (args.expectedRepositoryDigest && repositoryDigest !== args.expectedRepositoryDigest)
    throw correctionDestinationChanged();
  const delivery = await loadCorrectionDelivery(args);

  if (delivery?.pendingUpdate) throw correctionDestinationChanged();
  const previous = delivery?.pendingCreation;
  const review = args.reviewedCreation;
  const sameCandidate = previous?.branch === branch && previous.head === head;

  if (previous && (previous.repositoryDigest !== repositoryDigest || previous.remote !== remote)) {
    throw new MaisterError("CONFLICT", "Restore the original remote before retrying publication", {
      details: { reason: "repository_identity_mismatch" },
    });
  }
  if (previous && previous.branch === branch && args.observedHead !== null) {
    if (args.observedHead !== previous.head)
      throw new MaisterError("CONFLICT", "The interrupted correction branch changed", {
        details: { reason: "fresh_branch_required" },
      });
    if (head !== previous.head) return reconcileEarlierPublication(args, previous);
  }
  // An older Workbench tab may still show the template and omit the name.
  // Only readback of a landed ref or the original promotion may retry implicitly.
  const needsReview = previous && (!sameCandidate ||
    (args.observedHead === null && (fence.kind === "lifecycle" || previous.kind !== fence.kind)));

  if ((needsReview && !review) ||
      (review && (review.attemptId !== previous?.attemptId || review.head !== head))) {
    throw new MaisterError("CONFLICT", "Review the interrupted publication and current commit again", {
      details: { reason: "review_source_changed" },
    });
  }
  if (previous && previous.branch !== branch &&
      await remoteBranchHead({ projectRepoPath, remote, branch: previous.branch, repositoryDigest }) !== null) {
    throw new MaisterError("CONFLICT", "Reconcile the previous publication before choosing another branch", {
      details: { reason: "public_name_fixed" },
    });
  }

  await args.authorize();
  if (args.observedHead !== null) {
    if (previous?.attemptId && sameCandidate && args.observedHead === head) {
      log.info({ workspaceId, previousAttemptId: previous.attemptId, attemptId: fence.attemptId },
        "reconciled interrupted branch creation");
      return;
    }
    throw new MaisterError("CONFLICT", "Choose a new public branch for this correction", {
      details: { reason: "fresh_branch_required" },
    });
  }

  await pushCorrection(args, null, repositoryDigest, delivery);
}

// ADR-181 D4 step 6 — the ONE writer of `published_branch/remote/at`, run only
// AFTER the push succeeded, under the claim that pushed. A push that landed
// while this write failed is recovered through the upstream for ordinary
// Runs, or a persisted correction push with its original candidate and lease.
export async function recordPublished(
  args: RecordPublishedInput,
): Promise<void> {
  const client = args.database ?? getDb();
  const source = args.localSource
    ? await verifyPublishedSource(args.localSource.projectRepoPath, args.remote, args.branch, args.localSource.head)
    : args.source;
  const rows = await client
    .update(workspaces)
    .set({
      publishedBranch: args.branch,
      publishedRemote: args.remote,
      publishedAt: args.at,
      branchDelivery: source
        ? sql`coalesce(${workspaces.branchDelivery} - 'pendingCreation' - 'pendingUpdate', '{"target":null,"error":null}'::jsonb) || ${JSON.stringify({ publishedSource: source })}::jsonb`
        : sql`${workspaces.branchDelivery} - 'publishedSource'`,
    })
    .where(and(
      eq(workspaces.id, args.workspaceId),
      ...publicationFence(args.fence),
      sql`(${workspaces.branchDelivery}->'pendingCreation' IS NULL OR
        ${workspaces.branchDelivery}->'pendingCreation' @> ${JSON.stringify(source ?? null)}::jsonb)`,
      sql`(${workspaces.branchDelivery}->'pendingUpdate' IS NULL OR
        ${workspaces.branchDelivery}->'pendingUpdate' @> ${JSON.stringify(source ?? null)}::jsonb OR
        ${workspaces.branchDelivery}->'publishedSource' = ${JSON.stringify(source ?? null)}::jsonb)`,
    ))
    .returning({ id: workspaces.id });

  if (rows.length === 0) {
    throw new MaisterError(
      "CONFLICT",
      `claim lost before the publication was recorded: ${args.workspaceId}`,
    );
  }

  log.info(
    {
      workspaceId: args.workspaceId,
      remote: args.remote,
      branch: args.branch,
      fence: args.fence.kind,
      sourceVerified: Boolean(source),
    },
    "publication recorded",
  );
}

export async function recordPullRequestOpened(input: {
  database: Db;
  workspaceId: string;
  attemptId: string;
  operation: "prOpen" | "exportBranch";
  source?: PublishedSource;
  pr: PrResult;
  targetBranch: string;
}): Promise<boolean> {
  const fence = and(
    input.source ? recordedPublication(input.source) : undefined,
    sql`(${workspaces.promotionState} IS DISTINCT FROM 'done' OR ${workspaces.prUrl} IS NULL)`,
    eq(workspaces.lifecycleOperationName, input.operation),
    eq(workspaces.lifecycleOperationState, "claiming"),
    eq(workspaces.lifecycleOperationAttemptId, input.attemptId),
    gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
  );
  const changedPr = sql`${workspaces.prUrl} IS DISTINCT FROM ${input.pr.url}`;
  const rows = await input.database
    .update(workspaces)
    .set({
      prUrl: input.pr.url,
      prNumber: input.pr.number,
      prState: "open",
      targetBranch: input.targetBranch,
      prHasConflicts: sql`CASE WHEN ${changedPr} THEN NULL ELSE ${workspaces.prHasConflicts} END`,
      prMergedAt: sql`CASE WHEN ${changedPr} THEN NULL ELSE ${workspaces.prMergedAt} END`,
      prMergeCommitSha: sql`CASE WHEN ${changedPr} THEN NULL ELSE ${workspaces.prMergeCommitSha} END`,
      ...RELEASED_LIFECYCLE_CLAIM,
    })
    .where(and(eq(workspaces.id, input.workspaceId), fence))
    .returning({ id: workspaces.id });

  return rows.length > 0;
}
