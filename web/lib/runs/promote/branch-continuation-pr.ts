import "server-only";

import type { Project } from "@/lib/db/schema";
import type {
  BranchContinuationWitnessV1,
  BranchDeliveryContinuationReceiptV1,
  WorkspaceBranchDeliveryRecord,
} from "@/lib/workbench-git/branch-continuation";
import type { RecordedPullRequest } from "@/lib/workbench-git/pull-request";

import { normalizePublicationOrigin } from "../../../../runtime/workspace-publication";
import { MaisterError } from "@/lib/errors";
import { readRecordedPullRequest } from "@/lib/workbench-git/pull-request";

import { log } from "./types";

export function preserveBranchDeliveryWithWitness(
  existing: WorkspaceBranchDeliveryRecord | null | undefined,
  patch: Partial<WorkspaceBranchDeliveryRecord>,
): WorkspaceBranchDeliveryRecord {
  return {
    target: null,
    error: null,
    ...existing,
    ...patch,
  };
}

export function buildContinuationReceipt(args: {
  promotionAttemptId: string;
  commandId: string | null;
  witness: BranchContinuationWitnessV1;
  expectedNewHead: string;
  state: BranchDeliveryContinuationReceiptV1["state"];
  observedHead?: string | null;
  confirmedPrUrl?: string | null;
  confirmedPrNumber?: number | null;
  error?: string | null;
}): BranchDeliveryContinuationReceiptV1 {
  return {
    version: 1,
    promotionAttemptId: args.promotionAttemptId,
    commandId: args.commandId,
    predecessorRunId: args.witness.predecessor.runId,
    canonicalRepository: args.witness.predecessor.repositoryIdentity,
    remote: args.witness.published.remote,
    remoteBranch: args.witness.published.branch,
    expectedPriorHead: args.witness.published.expectedPriorHead,
    expectedNewHead: args.expectedNewHead,
    observedHead: args.observedHead ?? null,
    confirmedPrUrl: args.confirmedPrUrl ?? null,
    confirmedPrNumber: args.confirmedPrNumber ?? null,
    state: args.state,
    error: args.error ?? null,
    updatedAt: new Date().toISOString(),
  };
}

export type OriginalPr = {
  number: number;
  url: string;
  read: () => Promise<RecordedPullRequest>;
};

// Both observations use the same repository and original PR, even when
// the project's remote is derived from a mutable checkout.
export function continuationPrReader(input: {
  witness: BranchContinuationWitnessV1;
  project: Project | null;
  originUrl: string | null;
  parentRepoPath: string;
}): OriginalPr | null {
  const { project, originUrl, witness, parentRepoPath } = input;
  const pr = witness.predecessor.pr;

  if (!pr) return null;
  const repoUrl = project?.repoUrl ?? originUrl;

  if (
    !repoUrl ||
    normalizePublicationOrigin(repoUrl) !==
      witness.predecessor.repositoryIdentity
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "The pull request repository changed since review",
      {
        details: { reason: "repository_identity_mismatch" },
      },
    );
  }

  return {
    number: pr.number,
    url: pr.url,
    read: () =>
      readRecordedPullRequest({
        project: { provider: project?.provider, repoUrl },
        parentRepoPath,
        prNumber: pr.number,
        prUrl: pr.url,
      }),
  };
}

export async function assertOriginalPrReady(
  expectedPr: OriginalPr,
  witness: BranchContinuationWitnessV1,
): Promise<void> {
  const prePr = await expectedPr.read();
  const expectedBaseRef = witness.target.ref;
  const expectedHeadRef = witness.published.ref;

  if (prePr.state !== "open") {
    throw new MaisterError(
      "CONFLICT",
      `Original pull request #${expectedPr.number} is ${prePr.state}; cannot update a non-open PR`,
      { details: { reason: "pr_not_open", prState: prePr.state } },
    );
  }

  if (prePr.baseRef !== expectedBaseRef) {
    throw new MaisterError(
      "CONFLICT",
      `Original pull request #${expectedPr.number} base branch changed (${prePr.baseRef ?? "unknown"} !== ${expectedBaseRef})`,
      {
        details: {
          reason: "pr_base_mismatch",
          expectedBaseRef,
          observedBaseRef: prePr.baseRef,
        },
      },
    );
  }

  if (prePr.isCrossRepository !== false) {
    throw new MaisterError(
      "CONFLICT",
      `Original pull request #${expectedPr.number} is from a fork or unverified repository; cross-repository PR updates are forbidden`,
      {
        details: {
          reason: "pr_head_mismatch",
          expectedHeadRef,
          observedHeadRef: prePr.headRef ?? null,
          isCrossRepository: prePr.isCrossRepository ?? null,
        },
      },
    );
  }

  if (prePr.headRef !== expectedHeadRef) {
    throw new MaisterError(
      "CONFLICT",
      `Original pull request #${expectedPr.number} head branch changed (${prePr.headRef ?? "unknown"} !== ${expectedHeadRef})`,
      {
        details: {
          reason: "pr_head_mismatch",
          expectedHeadRef,
          observedHeadRef: prePr.headRef ?? null,
        },
      },
    );
  }

  if (
    prePr.headSha.toLowerCase() !==
    witness.published.expectedPriorHead.toLowerCase()
  ) {
    throw new MaisterError(
      "CONFLICT",
      `Original pull request #${expectedPr.number} head moved past expected head`,
      {
        details: {
          reason: "target_ref_changed",
          expectedPriorHead: witness.published.expectedPriorHead,
          observedHead: prePr.headSha,
        },
      },
    );
  }
}

// A confirmed push must remain recoverable if the provider cannot confirm
// the updated head and base. Only the verification result differs on retry.
export async function confirmUpdatedPr(input: {
  originalPr: OriginalPr;
  runId: string;
  attemptId: string;
  witness: BranchContinuationWitnessV1;
  candidate: string;
  observedHead: string;
  persistReceipt: (
    receipt: BranchDeliveryContinuationReceiptV1,
    error: string | null,
  ) => Promise<void>;
}): Promise<{ url: string; number: number }> {
  const { originalPr, runId, attemptId, witness, candidate, observedHead } =
    input;
  const expectedBaseRef = witness.target.ref;
  const expectedHeadRef = witness.published.ref;
  let observed: RecordedPullRequest | undefined;
  let cause: unknown;

  try {
    observed = await originalPr.read();
  } catch (error) {
    cause = error;
  }
  if (
    observed?.state === "open" &&
    observed.baseRef === expectedBaseRef &&
    observed.headRef === expectedHeadRef &&
    observed.isCrossRepository === false &&
    observed.headSha.toLowerCase() === candidate.toLowerCase()
  ) {
    return { url: originalPr.url, number: originalPr.number };
  }

  const receipt = buildContinuationReceipt({
    promotionAttemptId: attemptId,
    commandId: null,
    witness,
    expectedNewHead: candidate,
    observedHead,
    state: "pushed_unverified_pr",
    error: observed
      ? "The original pull request did not confirm the updated head and base"
      : "Remote branch moved to the expected commit, but original PR verification failed",
  });

  await input.persistReceipt(receipt, receipt.error);
  log.warn(
    {
      runId,
      attemptId,
      prNumber: originalPr.number,
      observedHead,
      prState: observed?.state,
      observedHeadRef: observed?.headRef ?? null,
      isCrossRepository: observed?.isCrossRepository ?? null,
    },
    "existing-branch push confirmed but original PR verification failed",
  );
  throw new MaisterError(
    observed ? "CONFLICT" : "EXECUTOR_UNAVAILABLE",
    "Remote branch updated, but the original pull request could not be confirmed",
    {
      cause: cause instanceof Error ? cause : undefined,
      details: {
        reason: "pr_verification_unconfirmed",
        observedHead,
        prNumber: originalPr.number,
        ...(observed && {
          prState: observed.state,
          prHead: observed.headSha,
          expectedBaseRef,
          observedBaseRef: observed.baseRef,
          expectedHeadRef,
          observedHeadRef: observed.headRef ?? null,
          isCrossRepository: observed.isCrossRepository ?? null,
        }),
      },
    },
  );
}
