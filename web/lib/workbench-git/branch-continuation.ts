// Pure, client-safe & Drizzle-safe types and validators for ADR-257 (P9)
// cross-run existing-branch continuation: four-way reference separation witness
// and versioned branchDelivery receipt.

import { createHash } from "node:crypto";

import { z } from "zod";

import { MaisterError } from "@/lib/errors-core";
import { GIT_OBJECT_ID } from "../../../runtime/wait-head";
import { isWorkspaceSourceRef } from "../../../runtime/workspace-prepare";

const gitShaSchema = z.string().regex(GIT_OBJECT_ID);
const safeRefSchema = z.string().refine(isWorkspaceSourceRef, {
  message: "Ref must be a valid safe refs/heads/* branch ref",
});
const safeBranchSchema = z
  .string()
  .min(1)
  .max(255)
  .refine((branch) => isWorkspaceSourceRef(`refs/heads/${branch}`), {
    message: "Branch must be a safe branch name",
  });
const safeRemoteSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,64}$/, "Remote must be a valid remote name");

export const branchContinuationPrIdentitySchema = z
  .object({
    url: z.string().min(1).max(2048),
    number: z.number().int().positive(),
    baseBranch: safeBranchSchema,
    headBranch: safeBranchSchema,
  })
  .strict();

export type BranchContinuationPrIdentity = z.infer<
  typeof branchContinuationPrIdentitySchema
>;

export const branchContinuationWitnessSchema = z
  .object({
    version: z.literal(1),
    preparation: z
      .object({
        remote: safeRemoteSchema,
        ref: safeRefSchema,
        commitSha: gitShaSchema,
      })
      .strict(),
    local: z
      .object({
        branch: z.string().min(1).max(255).nullable(),
        detached: z.boolean(),
        logicalRunId: z.string().min(1).max(256),
      })
      .strict(),
    published: z
      .object({
        remote: safeRemoteSchema,
        branch: safeBranchSchema,
        ref: safeRefSchema,
        expectedPriorHead: gitShaSchema,
      })
      .strict(),
    target: z
      .object({
        remote: safeRemoteSchema,
        branch: safeBranchSchema,
        ref: safeRefSchema,
        expectedTargetCommit: gitShaSchema.nullable(),
      })
      .strict(),
    predecessor: z
      .object({
        runId: z.string().min(1).max(256),
        workspaceId: z.string().min(1).max(256),
        publicationReceiptKind: z.enum([
          "workspace_published",
          "run_publication_generation",
        ]),
        publicationGeneration: z.number().int().positive().nullable(),
        repositoryIdentity: z.string().min(1).max(512),
        publishedAt: z.string().min(1).max(64),
        pr: branchContinuationPrIdentitySchema.nullable(),
      })
      .strict(),
    witnessDigest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export type BranchContinuationWitnessV1 = z.infer<
  typeof branchContinuationWitnessSchema
>;

export const branchDeliveryContinuationReceiptSchema = z
  .object({
    version: z.literal(1),
    promotionAttemptId: z.string().min(1).max(256),
    commandId: z.string().uuid().nullable(),
    predecessorRunId: z.string().min(1).max(256),
    canonicalRepository: z.string().min(1).max(512),
    remote: safeRemoteSchema,
    remoteBranch: safeBranchSchema,
    expectedPriorHead: gitShaSchema,
    expectedNewHead: gitShaSchema,
    observedHead: gitShaSchema.nullable(),
    confirmedPrUrl: z.string().min(1).max(2048).nullable(),
    confirmedPrNumber: z.number().int().positive().nullable(),
    state: z.enum([
      "claiming",
      "pushed_unverified_pr",
      "verified",
      "conflict",
      "indeterminate",
    ]),
    error: z.string().max(1000).nullable(),
    updatedAt: z.string().min(1).max(64),
  })
  .strict();

export type BranchDeliveryContinuationReceiptV1 = z.infer<
  typeof branchDeliveryContinuationReceiptSchema
>;

export const existingBranchUpdateConfirmationSchema = z
  .object({
    predecessorRunId: z.string().min(1).max(256),
    remote: safeRemoteSchema,
    remoteBranch: safeBranchSchema,
    expectedPriorHead: gitShaSchema,
    expectedPrNumber: z.number().int().positive().nullable().optional(),
  })
  .strict();

export type ExistingBranchUpdateConfirmation = z.infer<
  typeof existingBranchUpdateConfirmationSchema
>;

type PublicationSource = Readonly<{
  remote: string;
  branch: string;
  head: string;
  repositoryDigest: string;
}>;

type PendingPublication = PublicationSource & Readonly<{
  kind: "lifecycle" | "promotion";
  attemptId: string;
}>;

export type WorkspaceBranchDeliveryRecord = {
  /** Persisted only after proving the destination absent under a live claim. */
  pendingCreation?: PendingPublication;
  /** Retains the exact lease and candidate across a lost push acknowledgement. */
  pendingUpdate?: PendingPublication & Readonly<{ priorHead: string }>;
  publishedSource?: PublicationSource;
  target: { remote: string; remoteBranch: string } | null;
  error: string | null;
  continuationWitness?: BranchContinuationWitnessV1 | null;
  continuationReceipt?: BranchDeliveryContinuationReceiptV1 | null;
};

/** A verified update exhausts approval for that candidate. It never authorizes ordinary pushes. */
export function assertIndependentPublicationAllowed(
  delivery: WorkspaceBranchDeliveryRecord | undefined | null,
): void {
  const witness = delivery?.continuationWitness;

  if (!witness) return;
  const { remote, branch: remoteBranch, expectedPriorHead } = witness.published;

  throw new MaisterError(
    "PRECONDITION",
    "An existing branch can only be updated through a confirmed continuation",
    { details: { reason: "existing_branch_confirmation_required", remote, remoteBranch, expectedPriorHead } },
  );
}

/** Bind a local approval to the exact reviewed commit and recovery state. */
export function localContinuationReviewSource(
  head: string,
  witness: BranchContinuationWitnessV1,
  receipt?: BranchDeliveryContinuationReceiptV1 | null,
): { head: string; fingerprint: string } {
  const digest = createHash("sha256")
    .update(JSON.stringify([
      head,
      witness.witnessDigest,
      receipt?.promotionAttemptId,
      receipt?.state,
      receipt?.expectedNewHead,
      receipt?.updatedAt,
    ]))
    .digest("hex");

  return { head, fingerprint: `sha256:${digest}` };
}

export function computeBranchContinuationWitnessDigest(
  body: Omit<BranchContinuationWitnessV1, "witnessDigest">,
): string {
  return createHash("sha256")
    .update(JSON.stringify(body), "utf8")
    .digest("hex");
}

export function assertContinuationBranchAllowed(
  publishedBranch: string,
  protectedBranches: readonly (string | null | undefined)[],
): void {
  if (protectedBranches.includes(publishedBranch)) {
    throw new MaisterError(
      "PRECONDITION",
      `Existing published destination ${publishedBranch} cannot be a protected base or integration target branch`,
      { details: { reason: "protected_branch_forbidden" } },
    );
  }
}

/**
 * Validate ADR-257 four-way ref separation invariants:
 * - preparation ref and published destination ref match the reviewed prior SHA
 * - published destination is strictly distinct from protected base/main/target
 * - local working ref (when non-detached) is strictly distinct from both published and target
 * - PR identity (when present) binds the same head branch and integration target
 */
export function buildAndVerifyBranchContinuationWitness(args: {
  preparationRemote: string;
  preparationBranch: string;
  preparationCommitSha: string;
  localBranch: string | null;
  localDetached: boolean;
  logicalRunId: string;
  publishedRemote: string;
  publishedBranch: string;
  expectedPriorHead: string;
  targetRemote: string;
  targetBranch: string;
  expectedTargetCommit: string | null;
  protectedBranches: readonly (string | null | undefined)[];
  predecessor: BranchContinuationWitnessV1["predecessor"];
}): BranchContinuationWitnessV1 {
  const prepRef = `refs/heads/${args.preparationBranch}`;
  const publishedRef = `refs/heads/${args.publishedBranch}`;
  const targetRef = `refs/heads/${args.targetBranch}`;

  if (args.publishedRemote !== "origin" || args.preparationRemote !== "origin") {
    throw new MaisterError(
      "PRECONDITION",
      "Existing-branch continuation requires the approved origin remote",
      { details: { reason: "source_ref_unapproved" } },
    );
  }

  assertContinuationBranchAllowed(args.publishedBranch, [
    args.targetBranch,
    ...args.protectedBranches,
  ]);

  if (
    !args.localDetached &&
    (!args.localBranch ||
      args.localBranch === args.publishedBranch ||
      args.localBranch === args.targetBranch)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Successor local branch must stay distinct from both the published destination and integration target",
      { details: { reason: "ref_separation_violated" } },
    );
  }

  if (args.localDetached && args.localBranch !== null) {
    throw new MaisterError(
      "PRECONDITION",
      "Detached addressed continuation must not claim a local branch name",
      { details: { reason: "ref_separation_violated" } },
    );
  }

  if (
    args.preparationCommitSha.toLowerCase() !==
    args.expectedPriorHead.toLowerCase()
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Preparation commit must exactly match the reviewed expected prior published head",
      { details: { reason: "prior_head_mismatch" } },
    );
  }

  if (args.predecessor.pr) {
    if (
      args.predecessor.pr.headBranch !== args.publishedBranch ||
      args.predecessor.pr.baseBranch !== args.targetBranch
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "Recorded pull request head/base no longer matches the continuation destination and integration target",
        { details: { reason: "pr_identity_mismatch" } },
      );
    }
  }

  const unsigned: Omit<BranchContinuationWitnessV1, "witnessDigest"> = {
    version: 1,
    preparation: {
      remote: args.preparationRemote,
      ref: prepRef,
      commitSha: args.preparationCommitSha,
    },
    local: {
      branch: args.localDetached ? null : args.localBranch,
      detached: args.localDetached,
      logicalRunId: args.logicalRunId,
    },
    published: {
      remote: args.publishedRemote,
      branch: args.publishedBranch,
      ref: publishedRef,
      expectedPriorHead: args.expectedPriorHead,
    },
    target: {
      remote: args.targetRemote,
      branch: args.targetBranch,
      ref: targetRef,
      expectedTargetCommit: args.expectedTargetCommit,
    },
    predecessor: args.predecessor,
  };

  // Validate and serialize in schema order, including nested PR fields. Input
  // object insertion order and Postgres JSONB key order can both differ.
  const parsed = branchContinuationWitnessSchema
    .omit({ witnessDigest: true })
    .safeParse(unsigned);

  if (!parsed.success) {
    throw new MaisterError(
      "PRECONDITION",
      `Invalid cross-run branch continuation witness: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      { details: { reason: "branch_continuation_witness_invalid" } },
    );
  }

  return {
    ...parsed.data,
    witnessDigest: computeBranchContinuationWitnessDigest(parsed.data),
  };
}

export function assertValidBranchContinuationWitness(
  raw: unknown,
): BranchContinuationWitnessV1 {
  const parsed = branchContinuationWitnessSchema.safeParse(raw);

  if (!parsed.success) {
    throw new MaisterError(
      "PRECONDITION",
      "Cross-run branch continuation witness is malformed",
      { details: { reason: "branch_continuation_witness_invalid" } },
    );
  }
  const { witnessDigest, ...unsigned } = parsed.data;

  if (computeBranchContinuationWitnessDigest(unsigned) !== witnessDigest) {
    throw new MaisterError(
      "CONFLICT",
      "Cross-run branch continuation witness digest mismatch",
      { details: { reason: "branch_continuation_witness_invalid" } },
    );
  }

  return parsed.data;
}

/**
 * Rebind the local working ref + logical Run ID of a verified continuation
 * witness when the successor Run/workspace is allocated, preserving all
 * four-way separation invariants and recomputing the witness digest.
 */
export function rebindBranchContinuationWitnessLocal(
  witness: BranchContinuationWitnessV1,
  nextLocal: Readonly<{
    localBranch: string | null;
    localDetached: boolean;
    logicalRunId: string;
    protectedBranches?: readonly (string | null | undefined)[];
  }>,
): BranchContinuationWitnessV1 {
  const verified = assertValidBranchContinuationWitness(witness);

  return buildAndVerifyBranchContinuationWitness({
    preparationRemote: verified.preparation.remote,
    preparationBranch: verified.preparation.ref.replace(/^refs\/heads\//, ""),
    preparationCommitSha: verified.preparation.commitSha,
    localBranch: nextLocal.localBranch,
    localDetached: nextLocal.localDetached,
    logicalRunId: nextLocal.logicalRunId,
    publishedRemote: verified.published.remote,
    publishedBranch: verified.published.branch,
    expectedPriorHead: verified.published.expectedPriorHead,
    targetRemote: verified.target.remote,
    targetBranch: verified.target.branch,
    expectedTargetCommit: verified.target.expectedTargetCommit,
    protectedBranches: nextLocal.protectedBranches ?? [verified.target.branch],
    predecessor: verified.predecessor,
  });
}

export function branchContinuationReferenceDigests(
  witness: BranchContinuationWitnessV1,
): Readonly<{
  witnessDigest: string;
  preparationDigest: string;
  localDigest: string;
  publishedDigest: string;
  targetDigest: string;
}> {
  const hash = (value: unknown) =>
    createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex").slice(0, 16);

  return {
    witnessDigest: witness.witnessDigest,
    preparationDigest: hash(witness.preparation),
    localDigest: hash(witness.local),
    publishedDigest: hash(witness.published),
    targetDigest: hash(witness.target),
  };
}
