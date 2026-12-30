import "server-only";

import type { TaskLaunchExecutionWitness } from "@/lib/tasks/execution-witness-types";
import type { BranchUpstream } from "@/lib/worktree";
import type { PrResult } from "@/lib/runs/pr-adapter";
import type { WorkspaceBranchDeliveryRecord } from "./branch-continuation";

import { and, eq, gt, sql } from "drizzle-orm";
import pino from "pino";

import { normalizePublicationOrigin } from "../../../runtime/workspace-publication";
import { retryDigest } from "@/lib/agents/retry-digest";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { branchNameSchema } from "@/lib/git-ref-names";
import { RELEASED_LIFECYCLE_CLAIM } from "@/lib/runs/lifecycle-claim";
import { getRemotePushUrls, getRemoteUrl, remoteBranchHead } from "@/lib/worktree/remotes";
import {
  DEFAULT_PUBLIC_BRANCH_TEMPLATE,
  attemptFromBranch,
  renderPublicBranchName,
} from "@/lib/workbench-git/public-branch-name";

// FIXME(any): dual drizzle-orm peer-dep variants — callers pass their own
// drizzle handle (the app client, a transaction, or a test container's).
type Db = any;

const { workspaces } = schemaModule as unknown as Record<string, any>;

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
  return resolvePublishName({
    runId: input.runId,
    executionWitness: input.executionWitness,
    internalBranch: input.workspace.branch,
    remote: input.remote,
    requested: input.requested,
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
  const [destinations, fetchUrl] = await Promise.all([
    getRemotePushUrls({ projectRepoPath, name: remote }),
    getRemoteUrl({ projectRepoPath, name: remote }),
  ]);
  const identity = destinations.length === 1 && normalizePublicationOrigin(destinations[0]);
  if (!identity || !fetchUrl || normalizePublicationOrigin(fetchUrl) !== identity) return undefined;
  const observed = await remoteBranchHead({ projectRepoPath, remote, branch });

  if (observed !== head)
    throw new MaisterError("CONFLICT", "The published branch no longer matches the pushed commit", {
      details: { reason: "prior_head_changed" },
    });
  return { remote, branch, head, repositoryDigest: retryDigest(identity) };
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

// ADR-181 D4 step 6 — the ONE writer of `published_branch/remote/at`, run only
// AFTER the push succeeded, under the claim that pushed. A push that landed
// while this write failed is recovered by the retry: the upstream names the
// same branch, the push is a no-op, and this records it.
export async function recordPublished(
  args: RecordPublishedInput,
): Promise<void> {
  const client = args.database ?? getDb();
  const source = args.localSource
    ? await verifyPublishedSource(args.localSource.projectRepoPath, args.remote, args.branch, args.localSource.head)
    : args.source;
  const fence =
    args.fence.kind === "lifecycle"
      ? [
          eq(workspaces.lifecycleOperationAttemptId, args.fence.attemptId),
          eq(workspaces.lifecycleOperationState, "claiming"),
          gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
        ]
      : [
          eq(workspaces.promotionAttemptId, args.fence.attemptId),
          eq(workspaces.promotionState, "claiming"),
        ];
  const rows = await client
    .update(workspaces)
    .set({
      publishedBranch: args.branch,
      publishedRemote: args.remote,
      publishedAt: args.at,
      branchDelivery: source
        ? sql`coalesce(${workspaces.branchDelivery}, '{"target":null,"error":null}'::jsonb) || ${JSON.stringify({ publishedSource: source })}::jsonb`
        : sql`${workspaces.branchDelivery} - 'publishedSource'`,
    })
    .where(and(eq(workspaces.id, args.workspaceId), ...fence))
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
  pr: PrResult;
  targetBranch: string;
}): Promise<boolean> {
  const fence = and(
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
