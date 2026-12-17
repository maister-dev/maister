import type {
  WorkspacePublishRequest,
  WorkspacePublishResult,
  WorkspacePublicationTarget,
  WorkspacePublicationObservation,
  WorkspacePullRequestQuery,
  WorkspacePullRequestStatus,
} from "../../runtime/workspace-prepare";
import type { HostState, WorkspaceRow } from "./host-state";
import type { Logger } from "pino";

import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join } from "node:path";

import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";
import { normalizePublicationOrigin } from "../../runtime/workspace-publication";
import { selectPrAdapter } from "../../runtime/pull-request";
import { getPrState } from "../../runtime/pull-request-state";
import { detectProvider } from "../../runtime/repository-url";
import { GIT_OBJECT_ID } from "../../runtime/wait-head";

import { SupervisorError } from "./types";
import { readWorkspaceReviewFingerprint } from "./workspace-diff";
import { commitAt, makeSyncCandidate } from "./workspace-git-candidate";
import { openWorkspacePullRequest } from "./workspace-publication";
import { WorkspaceGitEffectUnconfirmed } from "./workspace-git-checkpoint";
import {
  executeWorkspaceGit,
  executeWorkspaceGitBytes,
  observeWorkspaceTarget,
} from "./workspace-source";
import {
  inspectWorkspace,
  loadPreparedWorkspace,
  observePreparedGitHead,
} from "./workspace-status";

type PublishInput = Readonly<{
  verifyBinding: () => void;
  state: HostState;
  runtimeRoot: string;
  source: string;
  assignmentId: string;
  assignmentEpoch: number;
  runId: string;
}>;
type PublicationTargetInput = Pick<
  PublishInput,
  "state" | "runtimeRoot" | "source"
> &
  Omit<WorkspacePublicationTarget, "priorTarget"> &
  Readonly<{ handle: string }>;

function publicationRefused(
  reason:
    | "workspace_rejected"
    | "publication_refused"
    | "source_ref_unapproved"
    | "target_ref_changed"
    | "head_changed"
    | "workspace_writer_active",
  message: string,
): SupervisorError {
  return new SupervisorError(
    reason === "target_ref_changed" || reason === "head_changed" || reason === "publication_refused"
      ? "CONFLICT"
      : "PRECONDITION",
    message,
    { details: { reason } },
  );
}

function observedPublication(
  request: WorkspacePublishRequest,
  observedTarget: string,
): WorkspacePublishResult {
  const { publication, generation, expected } = request.payload;

  return {
    publication,
    git: {
      generation,
      head: expected.head,
      priorTarget: expected.priorTarget,
      observedTarget,
    },
  };
}

export async function ownedWorkspaceSourceGit(
  input: PublicationTargetInput,
): Promise<{ workspace: WorkspaceRow; git: readonly string[] }> {
  const { state, source, handle, generation, remoteId } = input;
  const prepared = loadPreparedWorkspace(state, handle, generation);
  if (
    !prepared ||
    prepared.mode !== "ownWorktree" ||
    prepared.workspace.projectSlug !== remoteId
  )
    throw publicationRefused(
      "workspace_rejected",
      "Publication requires the retained owned Git checkout",
    );

  const { workspace } = prepared;
  const cache = join(
    await realpath(input.runtimeRoot),
    ".maister",
    "managed-workspaces",
    "repositories",
    workspaceEvidenceDigest(source),
  );
  if (workspace.repoPath !== cache || (await realpath(cache)) !== cache)
    throw publicationRefused(
      "source_ref_unapproved",
      "The retained checkout's approved Git source has changed",
    );
  await observePreparedGitHead(workspace);
  const git = ["--no-replace-objects", "-C", workspace.realPath];
  const raw = (await executeWorkspaceGitBytes([
    ...git, "config", "--null", "--get-regexp", "^remote[.]origin[.](url|pushurl)$",
  ])).toString("utf8").split("\0").filter(Boolean);
  const urls = raw.filter((entry) => entry.startsWith("remote.origin.url\n"));
  const pushes = raw.filter((entry) => entry.startsWith("remote.origin.pushurl\n"));
  if (urls.length !== 1 || pushes.length > 1 || raw.length !== urls.length + pushes.length ||
      urls[0] !== "remote.origin.url\n" + source ||
      (pushes.length === 1 && pushes[0] !== "remote.origin.pushurl\n" + source))
    throw publicationRefused("source_ref_unapproved", "The configured Git URLs differ from the approved destination");
  const approvedPush = await executeWorkspaceGit([
    ...git,
    "remote",
    "get-url",
    "--push",
    "--all",
    "origin",
  ]);
  const approvedRead = await executeWorkspaceGit([
    ...git,
    "remote",
    "get-url",
    "--all",
    "origin",
  ]);
  if (approvedPush !== source || approvedRead !== source)
    throw publicationRefused(
      "source_ref_unapproved",
      "The Git remote no longer matches host configuration",
    );

  return { workspace, git };
}

async function readPublicationSource(input: PublicationTargetInput) {
  const { state, handle, generation } = input;
  const { workspace, git } = await ownedWorkspaceSourceGit(input);
  const base = state.workspacePreparationBaseline(handle, generation);
  if (!base) throw publicationRefused("workspace_rejected", "Missing original checkout revision");
  const { commit: workspaceHead, ref } = await observePreparedGitHead(workspace);
  const review = await readWorkspaceReviewFingerprint(state, { handle, generation, base });
  if (!review) throw publicationRefused("workspace_rejected", "Review evidence is unavailable");
  return { git, ref, workspaceHead, reviewDigest: review.sha256 };
}

async function confirmPublicationSource(
  input: PublicationTargetInput,
  before: Awaited<ReturnType<typeof readPublicationSource>>,
  observed: WorkspacePublicationTarget | (WorkspacePullRequestQuery & Pick<WorkspacePullRequestStatus, "prHead" | "state">),
) {
  const { ref, workspaceHead, reviewDigest } = await readPublicationSource(input);
  if (workspaceHead !== before.workspaceHead || ref !== before.ref || reviewDigest !== before.reviewDigest)
    throw publicationRefused("head_changed", "The retained checkout changed during publication observation");
  return {
    workspaceHead, reviewDigest,
    observationRevision: workspaceEvidenceDigest([
      "workspace.publication-observation.v1", input.handle, input.source, ref, workspaceHead, reviewDigest, observed,
    ]),
  };
}

export async function readOwnedPublicationTarget(
  input: PublicationTargetInput,
): Promise<WorkspacePublicationObservation> {
  const { generation, remoteId, source, targetRef } = input;
  const before = await readPublicationSource(input);
  const priorTarget = await observeWorkspaceTarget(source, targetRef, before.git);
  const observed = { generation, remoteId, targetRef, priorTarget };
  return { ...observed, ...await confirmPublicationSource(input, before, observed) };
}

function matchesProviderPullRequest(source: string, url: string, number: number): boolean {
  const repoIdentity = normalizePublicationOrigin(source);
  const repository = repoIdentity && URL.parse(`https://${repoIdentity}`);
  const pr = URL.parse(url);
  return !!repository && !!pr && pr.protocol === "https:" &&
    !pr.username && !pr.password && !pr.search && !pr.hash &&
    url.length <= 2048 && pr.host === repository.host &&
    pr.origin + pr.pathname === url &&
    ["/pull/", "/pulls/", "/-/merge_requests/"].some((path) => pr.pathname === repository.pathname + path + number) &&
    Number.isSafeInteger(number) && number > 0 &&
    pr.pathname.split("/").at(-1) === String(number);
}

export async function readOwnedWorkspacePullRequest(
  input: Omit<PublicationTargetInput, "targetRef">,
  query: WorkspacePullRequestQuery,
  logger: Logger,
): Promise<WorkspacePullRequestStatus> {
  const { source } = input;
  const { number, url, baseRef } = query;
  if (!matchesProviderPullRequest(source, url, number))
    throw publicationRefused("source_ref_unapproved", "The recorded PR is outside the approved repository");
  const target = { ...input, targetRef: baseRef };
  const before = await readPublicationSource(target);
  const read = await getPrState({
    provider: detectProvider(source), remoteUrl: source, prNumber: number, signal: AbortSignal.timeout(8_000),
  }, logger);
  if (read.kind === "unsupported" || (read.kind === "skip" && !read.transient))
    throw new SupervisorError("PRECONDITION", "The approved PR provider cannot read the PR", {
      details: { reason: "publication_provider_unavailable" },
    });
  if (read.kind === "skip" || !read.headSha || !GIT_OBJECT_ID.test(read.headSha) || !read.baseRef)
    throw new SupervisorError("EXECUTOR_UNAVAILABLE", "The provider could not confirm PR state and head");
  if (read.baseRef !== baseRef)
    throw publicationRefused(
      "target_ref_changed",
      "The recorded PR has a different base branch",
    );
  if (
    read.state === "merged" &&
    (!read.mergeCommitSha || !GIT_OBJECT_ID.test(read.mergeCommitSha))
  )
    throw publicationRefused(
      "publication_refused",
      "The provider could not verify the merged commit",
    );
  const observed = {
    ...query,
    state: read.state,
    prHead: read.headSha,
    hasConflicts: read.hasConflicts,
    mergedAt: read.mergedAt,
    mergeCommitSha: read.mergeCommitSha,
  };
  const evidence = await confirmPublicationSource(target, before, observed);
  logger.debug({ generation: input.generation, provider: detectProvider(source), number }, "workspace PR identity verified");
  return { ...observed, ...evidence };
}

/** Bind one fast-forward publication to a private checkout and a retained mutation fence. */
export async function publishOwnedWorkspace(
  input: PublishInput,
  request: WorkspacePublishRequest,
): Promise<WorkspacePublishResult> {
  const { state, source, runId, assignmentId, assignmentEpoch } = input;
  const {
    owner,
    command,
    payload: { generation, expected, integration },
  } = request;
  const handle = owner.workspaceHandle;
  const current = state.getWorkspaceExecutionState(handle);
  const replaying = current?.operationClaimId === command.id;
  if (!replaying && current && current.publicationFence >= owner.fence)
    throw new SupervisorError(
      "FENCED",
      "The retained workspace already has a newer publication fence",
      {
        details: { reason: "stale_workspace_claim" },
      },
    );
  const { workspace, git } = await ownedWorkspaceSourceGit({
    ...input,
    handle,
    generation,
    remoteId: expected.remoteId,
    targetRef: expected.targetRef,
  });
  if (workspace.runId !== runId || owner.workspaceGeneration !== generation)
    throw publicationRefused(
      "workspace_rejected",
      "Publication requires the retained owned Git checkout",
    );

  const observed = await observeWorkspaceTarget(source, expected.targetRef, git);
  const candidateRef = `refs/maister/retained-publish/${handle}/${generation}/${command.id}`;
  let candidate = expected.head;
  if (replaying) {
    const recorded = integration ? await commitAt(git, candidateRef) : expected.head;

    if (!recorded)
      throw new WorkspaceGitEffectUnconfirmed("The publication has no recorded candidate");
    if (observed === recorded) return observedPublication(request, recorded);
    if (observed !== expected.priorTarget)
      throw new WorkspaceGitEffectUnconfirmed("The remote ref diverged from the approved lease");
    candidate = recorded;
  } else {
    if (observed !== expected.priorTarget)
      throw publicationRefused(
        "target_ref_changed",
        "The approved target changed before publication",
      );
    const checkout = await inspectWorkspace(state, handle, generation);
    if (checkout?.workspace.observedCommit !== expected.head)
      throw publicationRefused(
        "head_changed",
        "The retained checkout is no longer at its approved HEAD",
      );
    if (checkout.workingTree !== "clean")
      throw publicationRefused(
        "workspace_rejected",
        "The retained checkout contains unpublished changes",
      );
    if (integration) {
      const target = expected.priorTarget;
      if (!target)
        throw publicationRefused("target_ref_changed", "Integration requires an existing exact target");
      const targetRef = candidateRef + "-target";
      await executeWorkspaceGit([
        ...git, "fetch", "--no-tags", "--no-write-fetch-head", "--",
        source, `+${expected.targetRef}:${targetRef}`,
      ]);
      if (await commitAt(git, targetRef) !== target)
        throw publicationRefused("target_ref_changed", "The reviewed target advanced before integration");
      candidate = await commitAt(git, candidateRef) ?? await makeSyncCandidate(
        input.runtimeRoot, git,
        integration === "merge" ? target : expected.head,
        integration === "merge" ? expected.head : target,
        integration,
      );
      await executeWorkspaceGit([...git, "update-ref", candidateRef, candidate]);
    }
  }
  if (expected.priorTarget !== null) {
    try {
      await executeWorkspaceGit([
        ...git,
        "merge-base",
        "--is-ancestor",
        expected.priorTarget,
        candidate,
      ]);
    } catch (error) {
      if ((error as { code?: unknown }).code !== 1) throw error;
      throw publicationRefused(
        "target_ref_changed",
        "Publication would overwrite unrelated Git history",
      );
    }
  }
  if (request.payload.reviewDigest) {
    const review = await readPublicationSource({
      ...input,
      handle,
      generation,
      remoteId: expected.remoteId,
      targetRef: expected.targetRef,
    });
    if (
      review.workspaceHead !== expected.head ||
      review.reviewDigest !== request.payload.reviewDigest
    )
      throw publicationRefused(
        "head_changed",
        "The reviewed publication fingerprint changed",
      );
  }
  input.verifyBinding();
  if (
    !state.claimWorkspaceGitOperation({
      commandId: command.id,
      runId,
      assignmentId,
      assignmentEpoch,
      handle,
      generation,
      physicalKey: createHash("sha256")
        .update(workspace.realPath)
        .digest("hex"),
      retainedFence: owner.fence,
    })
  )
    throw publicationRefused(
      "workspace_writer_active",
      "The checkout has a newer operation fence or a live writer",
    );

  if (candidate === expected.priorTarget)
    return observedPublication(request, candidate);

  // The claim remains durable until the terminal outcome and event commit together.
  try {
    await executeWorkspaceGit([
      ...git,
      "push",
      "--porcelain",
      "--no-follow-tags",
      "--recurse-submodules=no",
      `--force-with-lease=${expected.targetRef}:${expected.priorTarget ?? ""}`,
      "--",
      source,
      `${candidate}:${expected.targetRef}`,
    ]);
  } catch (cause) {
    // A lost response might have landed. Require both a definitive Git
    // rejection of this ref and a readback of the original lease to release.
    const confirmed = await observeWorkspaceTarget(source, expected.targetRef, git).catch((readError: unknown) => {
      throw new WorkspaceGitEffectUnconfirmed("Git push and target verification both failed", {
        cause: new AggregateError([cause, readError]),
      });
    });
    if (confirmed === candidate) return observedPublication(request, confirmed);
    const { stdout } = cause as { stdout?: unknown };
    const rejected = Buffer.isBuffer(stdout) && stdout.toString("utf8").split("\n").some((line) => {
      const [flag, refs, summary] = line.split("\t");
      return flag === "!" && refs === `${candidate}:${expected.targetRef}` &&
        /^\[(?:remote )?rejected\] /u.test(summary ?? "");
    });
    if (confirmed === expected.priorTarget && rejected)
      throw publicationRefused("publication_refused", "The approved remote rejected the publication");
    throw new WorkspaceGitEffectUnconfirmed("Git push outcome could not be reconciled", { cause });
  }
  const confirmed = await observeWorkspaceTarget(
    source,
    expected.targetRef,
    git,
  ).catch((cause: unknown) => {
    throw new WorkspaceGitEffectUnconfirmed(
      "Git target verification failed after the push",
      { cause },
    );
  });
  if (confirmed !== candidate)
    throw new WorkspaceGitEffectUnconfirmed(
      "Git target does not confirm the accepted publication",
    );

  return observedPublication(request, confirmed);
}

/** Publish the source and recover the provider result under the same retained claim. */
export async function openRetainedWorkspacePullRequest(
  input: PublishInput,
  request: WorkspacePublishRequest,
  assertOwner: () => void,
  logger: Logger,
): Promise<WorkspacePublishResult> {
  const { generation, expected, pullRequest } = request.payload;
  const handle = request.owner.workspaceHandle;
  const repoIdentity = normalizePublicationOrigin(input.source);
  if (!pullRequest || !repoIdentity)
    throw publicationRefused("source_ref_unapproved", "The retained PR has no approved provider repository");
  const { workspace, git } = await ownedWorkspaceSourceGit({
    ...input, handle, generation, remoteId: expected.remoteId, targetRef: expected.targetRef,
  });
  const verify = async (): Promise<void> => {
    input.verifyBinding();
    const review = await readPublicationSource({
      ...input,
      handle,
      generation,
      remoteId: expected.remoteId,
      targetRef: expected.targetRef,
    });
    if (
      review.workspaceHead !== expected.head ||
      review.reviewDigest !== request.payload.reviewDigest
    )
      throw publicationRefused(
        "head_changed",
        "The reviewed PR fingerprint changed",
      );
    input.verifyBinding();
  };
  const assertApprovedTarget = async (): Promise<void> => {
    input.verifyBinding();
    if (await observeWorkspaceTarget(input.source, pullRequest.baseRef, git) !== pullRequest.baseCommit)
      throw publicationRefused("target_ref_changed", "The reviewed PR base advanced");
  };
  if (input.state.getWorkspaceExecutionState(handle)?.operationClaimId !== request.command.id) {
    await assertApprovedTarget();
    try {
      await selectPrAdapter(detectProvider(input.source), { remoteUrl: input.source, logger })
        .preflight(AbortSignal.timeout(8_000));
    } catch (cause) {
      throw new SupervisorError("PRECONDITION", "The approved PR provider could not be prepared", {
        cause, details: { reason: "publication_provider_unavailable" },
      });
    }
  }
  assertOwner();
  const published = await publishOwnedWorkspace(input, request);
  try {
    const approvedWorkspace = request.payload.grantRevision
      ? { ...workspace, approved: { source: input.source, verify } }
      : workspace;
    const observed = await openWorkspacePullRequest(
      approvedWorkspace,
      {
        action: "open_pr",
        remote: "origin",
        headRef: expected.targetRef,
        expectedHead: published.git.observedTarget,
        repoIdentity,
        ...pullRequest,
      },
      assertOwner,
      logger,
      assertApprovedTarget,
    );
    const pr = observed.pullRequest;
    if (!pr || !matchesProviderPullRequest(input.source, pr.url, pr.number))
      throw new WorkspaceGitEffectUnconfirmed("The provider did not confirm its PR");
    return { ...published, pullRequest: pr };
  } catch (cause) {
    throw new WorkspaceGitEffectUnconfirmed("The published source has no confirmed provider receipt", { cause });
  }
}
