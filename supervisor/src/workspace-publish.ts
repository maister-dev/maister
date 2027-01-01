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
import { matchesPublicationPullRequest, normalizePublicationOrigin, readPublicationPushResult } from "../../runtime/workspace-publication";
import { selectPrAdapter } from "../../runtime/pull-request";
import { getPrState } from "../../runtime/pull-request-state";
import { detectProvider } from "../../runtime/repository-url";
import { GIT_OBJECT_ID } from "../../runtime/wait-head";

import { isSupervisorError, SupervisorError } from "./types";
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
    | "workspace_writer_active"
    | "operational_delivery_forbidden",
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
  pullRequest?: WorkspacePublishResult["pullRequest"],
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
    ...(pullRequest ? { pullRequest } : {}),
  };
}

export async function ownedWorkspaceSourceGit(
  input: PublicationTargetInput,
): Promise<{ workspace: WorkspaceRow; git: readonly string[] }> {
  const { state, source, handle, generation, remoteId } = input;
  if (
    state.operationalIntegrity.getWorktreeBranch(handle) !== null ||
    state.operationalIntegrity.listSnapshotsForWorkspace(handle).length > 0
  ) {
    throw publicationRefused(
      "operational_delivery_forbidden",
      "Operational workspaces cannot be published, synced, or promoted",
    );
  }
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
  return repoIdentity !== null && matchesPublicationPullRequest(repoIdentity, url, number);
}

export async function readOwnedWorkspacePullRequest(
  input: Omit<PublicationTargetInput, "targetRef">,
  query: WorkspacePullRequestQuery,
  logger: Logger,
  expectedHead?: Readonly<{ headRef: string; requireSameRepository: true }>,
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
    expectedHead &&
    ((expectedHead.requireSameRepository && read.isCrossRepository !== false) ||
      read.headRef !== expectedHead.headRef)
  )
    throw publicationRefused(
      "publication_refused",
      "The recorded PR head branch or repository does not match the approved target branch",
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
  logger?: Logger,
): Promise<WorkspacePublishResult> {
  const { state, source, runId, assignmentId, assignmentEpoch } = input;
  const {
    owner,
    command,
    payload: { generation, expected, integration, updateExisting },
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

  if (updateExisting !== undefined) {
    if (
      request.payload.publication !== "push" ||
      integration !== undefined ||
      expected.priorTarget === null ||
      expected.priorTarget.toLowerCase() !==
        updateExisting.expectedPriorHead.toLowerCase()
    ) {
      throw publicationRefused(
        "publication_refused",
        "Existing-branch update requires publication=push, no integration rewrite, and matching exact priorTarget",
      );
    }
  }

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

  const verifyUpdatedPullRequest = async (
    observedHead: string,
  ): Promise<WorkspacePublishResult["pullRequest"]> => {
    const prSpec = updateExisting?.pullRequest;
    if (!prSpec) return undefined;
    if (!logger) {
      throw new WorkspaceGitEffectUnconfirmed(
        "Existing-branch PR verification requires a supervisor logger",
      );
    }
    let postPr: WorkspacePullRequestStatus;
    try {
      postPr = await readOwnedWorkspacePullRequest(
        {
          state,
          runtimeRoot: input.runtimeRoot,
          source,
          handle,
          generation,
          remoteId: expected.remoteId,
        },
        {
          generation,
          remoteId: expected.remoteId,
          number: prSpec.number,
          url: prSpec.url,
          baseRef: prSpec.baseRef,
        },
        logger,
        { headRef: expected.targetRef, requireSameRepository: true },
      );
    } catch (cause) {
      logger.error(
        {
          runId,
          commandId: command.id,
          prNumber: prSpec.number,
          observedHead,
        },
        "existing-branch push confirmed but post-effect PR verification failed",
      );
      throw new WorkspaceGitEffectUnconfirmed(
        "Remote branch moved to expected head, but original PR verification failed; PR claim withheld",
        { cause },
      );
    }
    if (
      postPr.state !== "open" ||
      postPr.baseRef !== prSpec.baseRef ||
      postPr.prHead.toLowerCase() !== observedHead.toLowerCase()
    ) {
      logger.error(
        {
          runId,
          commandId: command.id,
          prNumber: prSpec.number,
          prState: postPr.state,
          prHead: postPr.prHead,
          observedHead,
        },
        "existing-branch post-effect PR state or head disagreed with pushed commit",
      );
      throw new WorkspaceGitEffectUnconfirmed(
        "Original PR did not confirm the updated head or is no longer open; PR claim withheld",
      );
    }
    return { url: prSpec.url, number: prSpec.number, reused: true };
  };

  const verifyPreEffectPullRequest = async (): Promise<void> => {
    if (!updateExisting?.pullRequest) return;
    if (!logger) {
      throw publicationRefused(
        "publication_refused",
        "Existing-branch PR verification requires a supervisor logger",
      );
    }
    const prePr = await readOwnedWorkspacePullRequest(
      {
        state,
        runtimeRoot: input.runtimeRoot,
        source,
        handle,
        generation,
        remoteId: expected.remoteId,
      },
      {
        generation,
        remoteId: expected.remoteId,
        number: updateExisting.pullRequest.number,
        url: updateExisting.pullRequest.url,
        baseRef: updateExisting.pullRequest.baseRef,
      },
      logger,
      { headRef: expected.targetRef, requireSameRepository: true },
    ).catch((error: unknown) => {
      // The target was read back at its prior head. A retargeted PR is a
      // definitive refusal before any new push, even on a replayed claim.
      if (isSupervisorError(error) && error.details?.reason === "target_ref_changed")
        throw publicationRefused("publication_refused", "Original PR base changed before update");
      throw error;
    });
    if (prePr.state !== "open") {
      throw publicationRefused(
        "publication_refused",
        `Original PR #${updateExisting.pullRequest.number} is ${prePr.state}; cannot update a non-open PR`,
      );
    }
    if (
      prePr.prHead.toLowerCase() !==
      updateExisting.expectedPriorHead.toLowerCase()
    ) {
      throw publicationRefused(
        "target_ref_changed",
        `Original PR #${updateExisting.pullRequest.number} head changed before update`,
      );
    }
  };

  const observed = await observeWorkspaceTarget(source, expected.targetRef, git);
  const candidateRef = `refs/maister/retained-publish/${handle}/${generation}/${command.id}`;
  let candidate = expected.head;
  if (replaying) {
    const recorded = integration ? await commitAt(git, candidateRef) : expected.head;

    if (!recorded)
      throw new WorkspaceGitEffectUnconfirmed("The publication has no recorded candidate");
    if (observed === recorded) {
      const confirmedPr = await verifyUpdatedPullRequest(recorded);
      logger?.info(
        {
          runId,
          commandId: command.id,
          targetRef: expected.targetRef,
          observedTarget: recorded,
          replayed: true,
        },
        "retained workspace publication reconciled against pinned command claim",
      );
      return observedPublication(request, recorded, confirmedPr);
    }
    if (observed !== expected.priorTarget) {
      logger?.error(
        {
          runId,
          commandId: command.id,
          targetRef: expected.targetRef,
          expectedPriorTarget: expected.priorTarget,
          observedTarget: observed,
        },
        "retained workspace publication replay found competing remote advance",
      );
      throw new WorkspaceGitEffectUnconfirmed("The remote ref diverged from the approved lease");
    }
    candidate = recorded;
  } else {
    if (updateExisting !== undefined && observed === null) {
      throw publicationRefused(
        "target_ref_changed",
        "Existing remote branch no longer exists; create-on-miss is forbidden",
      );
    }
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
    let priorRefToClean: string | null = null;
    try {
      // Ensure priorTarget commit exists locally before checking fast-forward ancestry.
      if (updateExisting !== undefined) {
        const hasPrior = await executeWorkspaceGit([
          ...git,
          "cat-file",
          "-e",
          `${expected.priorTarget}^{commit}`,
        ])
          .then(() => true)
          .catch(() => false);
        if (!hasPrior) {
          const priorRef = `${candidateRef}-prior`;
          priorRefToClean = priorRef;
          await executeWorkspaceGit([
            ...git,
            "fetch",
            "--no-tags",
            "--no-write-fetch-head",
            "--",
            source,
            `+${expected.targetRef}:${priorRef}`,
          ]);
          if ((await commitAt(git, priorRef)) !== expected.priorTarget) {
            throw publicationRefused(
              "target_ref_changed",
              "The approved target changed before publication",
            );
          }
        }
      }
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
    } finally {
      if (priorRefToClean) {
        await executeWorkspaceGit([
          ...git,
          "update-ref",
          "-d",
          priorRefToClean,
        ]).catch((cleanupErr: unknown) => {
          logger?.warn(
            {
              runId,
              commandId: command.id,
              priorRef: priorRefToClean,
              err:
                cleanupErr instanceof Error
                  ? cleanupErr.message
                  : String(cleanupErr),
            },
            "failed to delete temporary prior-head fetch ref",
          );
        });
      }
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
  // A delayed dispatch or unfinished replay is a new effect. A previously
  // completed push was reconciled above and must not be sent a second time.
  if (updateExisting) {
    await verifyPreEffectPullRequest();
    if (!updateExisting.baseRef || !updateExisting.baseCommit ||
        updateExisting.baseRef === expected.targetRef ||
        (updateExisting.pullRequest && updateExisting.pullRequest.baseRef !== updateExisting.baseRef) ||
        await observeWorkspaceTarget(source, updateExisting.baseRef, git) !== updateExisting.baseCommit) {
      // A replay reaches this check only after observing the exact prior public
      // head. No push needs reconciliation and a fresh base review must be possible.
      throw publicationRefused(
        replaying ? "publication_refused" : "target_ref_changed",
        "Existing-branch update requires the reviewed integration target and exact commit",
      );
    }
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

  if (!replaying) {
    const postClaimCheckout = await inspectWorkspace(state, handle, generation);
    if (postClaimCheckout?.workspace.observedCommit !== expected.head)
      throw publicationRefused(
        "head_changed",
        "The retained checkout is no longer at its approved HEAD",
      );
    if (postClaimCheckout.workingTree !== "clean")
      throw publicationRefused(
        "workspace_rejected",
        "The retained checkout contains unpublished changes",
      );
  }

  if (candidate === expected.priorTarget) {
    const confirmedPr = await verifyUpdatedPullRequest(candidate);
    return observedPublication(request, candidate, confirmedPr);
  }

  // The claim remains durable until the terminal outcome and event commit together.
  const leaseTarget =
    updateExisting !== undefined
      ? updateExisting.expectedPriorHead
      : (expected.priorTarget ?? "");
  let pushOutput: string;
  try {
    pushOutput = await executeWorkspaceGit([
      ...git,
      "push",
      "--porcelain",
      "--no-follow-tags",
      "--recurse-submodules=no",
      `--force-with-lease=${expected.targetRef}:${leaseTarget}`,
      "--",
      source,
      `${candidate}:${expected.targetRef}`,
    ]);
  } catch (cause) {
    // A competing create or lease mismatch produces a conclusive porcelain
    // rejection even if another writer pushed the same commit.
    const { stdout } = cause as { stdout?: unknown };
    const result = Buffer.isBuffer(stdout)
      ? readPublicationPushResult(stdout.toString("utf8"), candidate, expected.targetRef)
      : "unknown";
    if (expected.priorTarget === null && (result === "rejected" || result === "unchanged"))
      throw publicationRefused("publication_refused", "Git refused to create the reviewed branch");
    if (result === "rejected") {
      const observedAfterRejection = await observeWorkspaceTarget(
        source,
        expected.targetRef,
        git,
      ).catch(() => undefined);
      if (observedAfterRejection === expected.priorTarget)
        throw publicationRefused(
          "publication_refused",
          "The approved remote rejected the publication",
        );
      throw publicationRefused(
        replaying ? "publication_refused" : "target_ref_changed",
        "The approved remote branch advanced before publication",
      );
    }

    // A transport failure may have landed. Reconcile only the pinned command.
    const confirmed = await observeWorkspaceTarget(source, expected.targetRef, git).catch((readError: unknown) => {
      logger?.error(
        { runId, commandId: command.id, targetRef: expected.targetRef },
        "retained workspace push and target verification both failed",
      );
      throw new WorkspaceGitEffectUnconfirmed("Git push and target verification both failed", {
        cause: new AggregateError([cause, readError]),
      });
    });
    const ownsClaim =
      state.getWorkspaceExecutionState(handle)?.operationClaimId === command.id;
    if (confirmed === candidate && ownsClaim) {
      const confirmedPr = await verifyUpdatedPullRequest(confirmed);
      logger?.info(
        {
          runId,
          commandId: command.id,
          targetRef: expected.targetRef,
          observedTarget: confirmed,
        },
        "retained workspace push reconciled after lost response under pinned command claim",
      );
      return observedPublication(request, confirmed, confirmedPr);
    }
    logger?.error(
      {
        runId,
        commandId: command.id,
        targetRef: expected.targetRef,
        expectedPriorTarget: expected.priorTarget,
        expectedNewHead: candidate,
        observedTarget: confirmed,
      },
      "retained workspace push outcome unconfirmed or competing remote advance detected",
    );
    throw new WorkspaceGitEffectUnconfirmed("Git push outcome could not be reconciled", { cause });
  }
  if (expected.priorTarget === null) {
    const result = readPublicationPushResult(pushOutput, candidate, expected.targetRef);
    if (result === "unchanged" || result === "rejected")
      throw publicationRefused("publication_refused", "The destination branch already exists");
    if (result !== "created")
      throw new WorkspaceGitEffectUnconfirmed("Git did not confirm creation of the reviewed branch");
  }
  const confirmed = await observeWorkspaceTarget(
    source,
    expected.targetRef,
    git,
  ).catch((cause: unknown) => {
    logger?.error(
      { runId, commandId: command.id, targetRef: expected.targetRef },
      "retained workspace post-push target readback failed",
    );
    throw new WorkspaceGitEffectUnconfirmed(
      "Git target verification failed after the push",
      { cause },
    );
  });
  if (confirmed !== candidate) {
    logger?.error(
      {
        runId,
        commandId: command.id,
        targetRef: expected.targetRef,
        expectedNewHead: candidate,
        observedTarget: confirmed,
      },
      "retained workspace post-push target does not match candidate commit",
    );
    throw new WorkspaceGitEffectUnconfirmed(
      "Git target does not confirm the accepted publication",
    );
  }

  const confirmedPr = await verifyUpdatedPullRequest(confirmed);

  logger?.info(
    {
      runId,
      commandId: command.id,
      targetRef: expected.targetRef,
      priorTarget: expected.priorTarget,
      observedTarget: confirmed,
      reusedPrNumber: confirmedPr?.number ?? null,
    },
    "retained workspace publication verified and applied",
  );

  return observedPublication(request, confirmed, confirmedPr);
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
  const isReplayingPr =
    input.state.getWorkspaceExecutionState(handle)?.operationClaimId ===
    request.command.id;
  if (!isReplayingPr) {
    await assertApprovedTarget();
    try {
      await selectPrAdapter(detectProvider(input.source), { remoteUrl: input.source, logger })
        .preflight(AbortSignal.timeout(8_000));
    } catch (cause) {
      throw new SupervisorError("PRECONDITION", "The approved PR provider could not be prepared", {
        cause, details: { reason: "publication_provider_unavailable" },
      });
    }
  } else {
    // Replaying an openPullRequest command: if the push has not yet landed on
    // remote, verify the approved base commit before pushing; if the push
    // already landed, allow reconciling an already-created PR (openWorkspacePullRequest
    // still invokes assertApprovedTarget via beforeCreate before creating any new PR).
    const observedHead = await observeWorkspaceTarget(
      input.source,
      expected.targetRef,
      git,
    );
    if (observedHead !== expected.head) {
      await assertApprovedTarget();
    }
  }
  assertOwner();
  const published = await publishOwnedWorkspace(input, request, logger);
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
