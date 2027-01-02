import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import pino from "pino";

import { retryDigest } from "@/lib/agents/retry-digest";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  assertClosingReferenceMatches,
  closingReferenceForRun,
} from "@/lib/tasks/external-source/service";
import {
  getPrState,
  selectPrAdapter,
  type CreateOrUpdatePrArgs,
  type PrAdapter,
  type PrResult,
} from "@/lib/runs/pr-adapter";
import {
  detectProvider,
  readRemoteOrigin,
  type Provider,
} from "@/lib/repo-source";
import {
  assertClaimedPublication,
  type PublishedTarget,
  type RecordPublishedInput,
} from "@/lib/workbench-git/publication";
import { headCommit } from "@/lib/worktree";
import { remoteBranchHead } from "@/lib/worktree/remotes";
import { parseProviderRemote } from "../../../runtime/pull-request";
import {
  matchesPublicationPullRequest,
  matchesRecordedPullRequest,
  normalizePublicationOrigin,
  PUBLICATION_REPO_IDENTITY,
} from "../../../runtime/workspace-publication";

const log = pino({
  name: "workbench-git-pr",
  level: process.env.LOG_LEVEL ?? "info",
});

type PullRequestProject = {
  repoUrl?: string | null;
  provider?: string | null;
} | null;

// ADR-181 D11 — the ONE provider resolution for a pull request: the project's
// recorded remote (else the parent checkout's origin), its recorded provider
// (else the one the remote names).
async function pullRequestProvider(args: {
  project: PullRequestProject;
  parentRepoPath: string;
}): Promise<{ remoteUrl: string | null; provider: Provider }> {
  const remoteUrl =
    args.project?.repoUrl ?? (await readRemoteOrigin(args.parentRepoPath));
  const provider = (args.project?.provider ??
    (remoteUrl ? detectProvider(remoteUrl) : "generic")) as Provider;

  return { remoteUrl, provider };
}

function publicationMismatch(): MaisterError {
  return new MaisterError("CONFLICT", "The pull request does not match the published repository", {
    details: { reason: "repository_identity_mismatch" },
  });
}

// A provider's create response is only a URL. Confirm the exact source, base
// and head through the same adapter's lookup, forbidding a second create.
function pinnedAdapter(adapter: PrAdapter, provider: Provider, identity: string): PrAdapter {
  const providerRepository = provider === "github" ? identity : `https://${identity}`;

  return {
    preflight: (signal) => adapter.preflight(signal),
    createOrUpdatePr: async (request) => {
      if (!request.expectedHead) throw publicationMismatch();
      const pinned = { ...request, providerRepository };
      const pr = await adapter.createOrUpdatePr({ ...pinned, existingDraft: "preserve" });

      if (!matchesPublicationPullRequest(identity, pr.url, pr.number)) throw publicationMismatch();
      if (!pr.reused) {
        const observed = await adapter.createOrUpdatePr({
          ...pinned,
          beforeWrite: async () => {
            throw new MaisterError("EXECUTOR_UNAVAILABLE", "The created pull request is not yet observable");
          },
        });

        if (!observed.reused || observed.number !== pr.number || observed.url !== pr.url)
          throw publicationMismatch();
      }
      return pr;
    },
  };
}

// Shared by the run git panel's Open PR and `pull_request` promotion. A
// provider that cannot open a PR — a `generic` remote, a missing CLI or token —
// is `provider_unsupported`, the same refusal on both paths.
export async function preflightedPrAdapter(args: {
  project: PullRequestProject;
  parentRepoPath: string;
  repositoryDigest?: string;
}): Promise<PrAdapter> {
  const { remoteUrl, provider } = await pullRequestProvider(args);

  try {
    const adapter = selectPrAdapter(provider, { remoteUrl });
    const identity = remoteUrl && normalizePublicationOrigin(remoteUrl);

    if (args.repositoryDigest) {
      if (!remoteUrl) throw new MaisterError("PRECONDITION", "Pull request remote is not configured");
      if (!identity || !PUBLICATION_REPO_IDENTITY.test(identity) ||
        retryDigest(identity) !== args.repositoryDigest) throw publicationMismatch();
      parseProviderRemote(remoteUrl, provider);
    }
    await adapter.preflight();

    return args.repositoryDigest && identity ? pinnedAdapter(adapter, provider, identity) : adapter;
  } catch (err) {
    if (isMaisterError(err) && err.code === "PRECONDITION") {
      if (err.details?.reason === "github_auth_required") throw err;

      log.info(
        { provider, parentRepoPath: args.parentRepoPath, err: err.message },
        "pull request provider refused at preflight",
      );
      throw new MaisterError("PRECONDITION", err.message, {
        cause: err,
        details: { reason: "provider_unsupported" },
      });
    }

    throw err;
  }
}

/** Pin both the Git and provider reads to the publication the operator selected. */
export async function createPublicationPullRequest(input: {
  adapter: PrAdapter;
  request: Omit<CreateOrUpdatePrArgs, "beforeWrite">;
  run: { id: string; taskId: string | null };
  closingReference: string | null;
  database: ExecutionDb;
  workspaceId: string;
  worktreePath: string;
  project: PullRequestProject;
  source: PublishedTarget["source"];
  fence: RecordPublishedInput["fence"];
  authorize: () => Promise<void>;
}): Promise<PrResult> {
  const { adapter, request, source } = input;
  // Reuse leaves an existing PR untouched. Only creation applies generated text.
  const confirmClosingReference = async (): Promise<void> => {
    if (!input.closingReference) return;
    assertClosingReferenceMatches(
      input.closingReference,
      await closingReferenceForRun(
        input.database,
        input.run,
        input.project ?? {},
      ),
    );
  };

  // Pre-ADR-257 publications have no source witness. A correction always requires one.
  if (!source)
    return adapter.createOrUpdatePr({
      ...request,
      beforeWrite: async () => {
        await input.authorize();
        await confirmClosingReference();
      },
    });
  if (source.branch !== request.sourceBranch || source.remote !== request.remote) throw publicationMismatch();
  const revalidate = async (): Promise<void> => {
    const [local, published] = await Promise.all([
      headCommit({ worktreePath: input.worktreePath }),
      remoteBranchHead({
        projectRepoPath: request.repoPath, remote: source.remote,
        branch: source.branch, repositoryDigest: source.repositoryDigest,
      }),
    ]);

    if (local !== source.head || published !== source.head)
      throw new MaisterError("CONFLICT", "The published pull request head changed", {
        details: { reason: "publish_stale" },
      });
    await input.authorize();
    await assertClaimedPublication({ ...input, source });
  };

  await revalidate();
  const pr = await adapter.createOrUpdatePr({
    ...request,
    expectedHead: source.head,
    beforeWrite: async () => {
      await revalidate();
      await confirmClosingReference();
    },
  });

  await revalidate();
  return pr;
}

export type RecordedPullRequest = {
  state: "open" | "merged" | "closed";
  // The commit the PR carries, which a merged PR keeps after its branch is gone.
  headSha: string;
  // Normalized `refs/heads/<branch>` base ref reported by the provider, or null
  // when unavailable.
  baseRef: string | null;
  // Normalized `refs/heads/<branch>` head ref reported by the provider, or null
  // when unavailable.
  headRef?: string | null;
  // Whether the PR originates from a fork/different repository, or null when
  // unavailable.
  isCrossRepository?: boolean | null;
};

// ADR-181 (Codex F4/F5) — the recorded PR as the provider reports it now. A
// finalize binds to its head, never to whatever was published last. No answer
// is ever read as a state: a read that retrying may fix is EXECUTOR_UNAVAILABLE,
// one it cannot (no PR support, an unparseable remote) `provider_unsupported`.
export async function readRecordedPullRequest(args: {
  project: PullRequestProject;
  parentRepoPath: string;
  prNumber: number;
  prUrl: string | null;
}): Promise<RecordedPullRequest> {
  const { remoteUrl, provider } = await pullRequestProvider(args);

  if (remoteUrl && !matchesRecordedPullRequest(remoteUrl, args.prUrl, args.prNumber)) {
    throw publicationMismatch();
  }
  const read =
    remoteUrl === null
      ? ({ kind: "unsupported" } as const)
      : await getPrState({ provider, remoteUrl, prNumber: args.prNumber });

  if (
    read.kind === "unsupported" ||
    (read.kind === "skip" && !read.transient)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `pull request #${args.prNumber} cannot be read from provider ${provider}`,
      { details: { reason: "provider_unsupported" } },
    );
  }
  if (read.kind === "skip") {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `pull request #${args.prNumber} could not be read: ${read.reason}`,
    );
  }
  if (read.headSha === null) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      `provider ${provider} did not report the head of pull request #${args.prNumber}`,
    );
  }

  log.info(
    {
      provider,
      prNumber: args.prNumber,
      state: read.state,
      headSha: read.headSha,
      baseRef: read.baseRef,
      headRef: read.headRef ?? null,
      isCrossRepository: read.isCrossRepository ?? null,
    },
    "recorded pull request read",
  );

  return {
    state: read.state,
    headSha: read.headSha,
    baseRef: read.baseRef,
    headRef: read.headRef ?? null,
    isCrossRepository: read.isCrossRepository ?? null,
  };
}

// A merged PR that does not carry the worktree's HEAD delivered less than the
// run holds: finalizing would declare the commits after it delivered.
export function mergedPullRequestBehind(args: {
  runId: string;
  prNumber: number;
  prHead: string;
  head: string;
}): MaisterError {
  return new MaisterError(
    "PRECONDITION",
    `pull request #${args.prNumber} of run ${args.runId} was merged at ${args.prHead}, not at the worktree's HEAD ${args.head} — open a new pull request for the commits it lacks`,
    { details: { reason: "merged_pr_behind" } },
  );
}

// C35: the Open PR defaults — the panel pre-fills exactly what the server
// applies when the body omits them. The run link rides the request's origin
// (no public-URL setting exists for the web).
export function pullRequestDefaults(args: {
  run: { id: string; runKind: string };
  internalBranch: string;
  sourceBranch: string;
  targetBranch: string;
  // `<projects.task_key>-<tasks.number>`, null for a task-less run.
  taskKey: string | null;
  taskTitle: string | null;
  origin: string;
  // ADR-207: `Closes owner/repo#N` for a resolving GitHub binding, or null.
  closingReference: string | null;
}): { title: string; body: string } {
  const runPath =
    args.run.runKind === "scratch"
      ? `/scratch-runs/${args.run.id}`
      : `/runs/${args.run.id}`;

  return {
    title:
      args.taskKey !== null && args.taskTitle !== null
        ? `${args.taskKey}: ${args.taskTitle}`
        : args.internalBranch,
    body: [
      `${args.origin}${runPath}`,
      `Published ${args.sourceBranch} → ${args.targetBranch} (run ${args.run.id}).`,
      ...(args.closingReference ? [args.closingReference] : []),
    ].join("\n\n"),
  };
}
