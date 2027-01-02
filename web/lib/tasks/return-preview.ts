import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type {
  DeliveryObligation,
  StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import type { BranchContinuationWitnessV1 } from "@/lib/workbench-git/branch-continuation";
import type { InteractiveTaskLaunchPrincipal } from "./admission-types";
import type {
  ContinuationPolicy,
  ReturnExistingBranchOption,
} from "./return-branch-heads";
import type { ReturnFeedbackReference } from "./return-feedback";
import type { AgentTaskReturnSeedKind } from "./return-seed";

import { and, desc, eq } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { resolveEffectiveProjectAgentProfile } from "@/lib/agents/project-instance-profile";
import { retryDigest } from "@/lib/agents/retry-digest";
import {
  agentProjectLinks,
  projects,
  runResults,
  runs,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { REVIEW_FEEDBACK_SUMMARY_MAX_LENGTH } from "@/lib/review-comments/feedback-packet";
import { computeRetainedResultDigest } from "@/lib/run-results/retained-result-digest";
import { snapshotDeliveryObligation } from "@/lib/runs/delivery-policy";
import { assertInteractiveTaskLaunchPrincipal } from "./admission-types";
import {
  loadTaskAgentAttachmentAdditionalMcpRefs,
  taskAgentAttachmentDigest,
} from "./agent-attachment-digest";
import { evaluateAttachmentTaskEligibility } from "./execution-target";
import { taskLaunchHandoffSettingsPreview } from "./launch-intent";
import { findCompetingOrdinaryReservation } from "./primary-execution";
import {
  assertCurrentReturnSource,
  authorizeAgentTaskReturnAccess,
  authorizeReturnInTx,
} from "./return-access";
import {
  continuationDelivery,
  resolveReturnBranchContinuation,
} from "./return-branch-heads";
import { MAX_FEEDBACK_IDS, previewCorrectionFeedback } from "./return-feedback";
import { resolveReturnSeedCustody } from "./return-seed";

export {
  assertCurrentReturnSource,
  authorizeAgentTaskReturnAccess,
  authorizeReturnInTx,
} from "./return-access";
export {
  continuationDelivery,
  observeRemoteBranchContinuationHeads,
  type ReturnExistingBranchOption,
} from "./return-branch-heads";

const log = pino({
  name: "task-return-for-corrections",
  level: process.env.LOG_LEVEL ?? "info",
});

export const returnPreviewBodySchema = z
  .object({
    feedbackCommentIds: z
      .array(z.string().min(1).max(128))
      .max(MAX_FEEDBACK_IDS)
      .optional(),
    instructions: z
      .string()
      .max(REVIEW_FEEDBACK_SUMMARY_MAX_LENGTH)
      .optional(),
    continueExistingBranch: z.boolean().optional(),
  })
  .strict();

export type AgentTaskReturnPreview = Readonly<{
  runId: string;
  taskId: string;
  projectId: string;
  taskNumber: number;
  taskStatus: string;
  taskRevision: number;
  targetRevision: number;
  attachmentId: string;
  agentId: string;
  agentName: string;
  linkRevision: number;
  configFingerprint: string;
  settingsToken: string;
  deliveryObligation: DeliveryObligation;
  destination: Readonly<{
    baseBranch: string;
    targetBranch: string;
    strategy: StoredDeliveryPolicy["strategy"];
    trigger: StoredDeliveryPolicy["trigger"];
    push: StoredDeliveryPolicy["push"];
  }>;
  priorResultRevision: number | null;
  priorResultSha256: string | null;
  priorResultSummary: string | null;
  seedKind: AgentTaskReturnSeedKind;
  seedReady: boolean;
  verifiedSeedSha: string | null;
  preservedSnapshotRef: string | null;
  blockers: readonly string[];
  availableActions: readonly ("preserve" | "inspect" | "return")[];
  reopenRequired: boolean;
  feedbackReferences: readonly ReturnFeedbackReference[];
  availableComments: readonly ReturnFeedbackReference[];
  formattedFeedback: string;
  instructions: string;
  previewDigest: string;
  handoffDeliveryPolicy?: ContinuationPolicy;
  existingBranchOption?: ReturnExistingBranchOption | null;
  branchContinuation?: BranchContinuationWitnessV1 | null;
}>;

/**
 * ADR-255 / ADR-256 (P8/T40 / DAC-07): build an authorized, bounded, read-only
 * return-for-corrections preview without mutating state, launching, pushing,
 * or fabricating a Flow review HITL.
 */
export async function previewAgentTaskReturn(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  input: Readonly<{
    runId: string;
    feedbackCommentIds?: readonly string[];
    instructions?: string;
    continueExistingBranch?: boolean;
  }>,
): Promise<AgentTaskReturnPreview> {
  assertInteractiveTaskLaunchPrincipal(principal);

  const parsed = returnPreviewBodySchema.safeParse({
    feedbackCommentIds: input.feedbackCommentIds,
    instructions: input.instructions,
    continueExistingBranch: input.continueExistingBranch,
  });

  if (!parsed.success) {
    throw new MaisterError(
      "CONFIG",
      `Invalid return preview input: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      { details: { reason: "return_preview_invalid" } },
    );
  }

  const { projectId } = await authorizeAgentTaskReturnAccess(
    db,
    principal,
    input.runId,
  );
  const [run] = await db
    .select()
    .from(runs)
    .where(and(sharedRunById(input.runId), eq(runs.projectId, projectId)));

  if (!run || !run.projectId || !run.taskId) {
    throw new MaisterError("PRECONDITION", "Run not found for return preview", {
      details: { reason: "run_not_found" },
    });
  }

  if (run.runKind !== "agent" || run.executionRole !== "primary") {
    throw new MaisterError(
      "PRECONDITION",
      "Return for corrections is only supported for primary assigned agent runs",
      { details: { reason: "return_requires_primary_agent" } },
    );
  }

  if (run.status !== "Review" && run.status !== "Done") {
    throw new MaisterError(
      "PRECONDITION",
      `Run must be in Review or Done to return for corrections (got ${run.status})`,
      { details: { reason: "run_status_ineligible", status: run.status } },
    );
  }

  await assertCurrentReturnSource(db, run.taskId, run.id);

  const [[task], [project], [workspace], [latestResult]] = await Promise.all([
    db.select().from(tasks).where(eq(tasks.id, run.taskId)),
    db.select().from(projects).where(eq(projects.id, run.projectId)),
    db.select().from(workspaces).where(eq(workspaces.runId, run.id)),
    db
      .select()
      .from(runResults)
      .where(eq(runResults.runId, run.id))
      .orderBy(desc(runResults.revision))
      .limit(1),
  ]);

  if (!task || !project) {
    throw new MaisterError("PRECONDITION", "Task or project not found", {
      details: { reason: "task_not_found" },
    });
  }

  if (!task.assignedAgentLinkId) {
    throw new MaisterError(
      "PRECONDITION",
      "Task no longer has an assigned project agent attachment",
      { details: { reason: "target_unassigned" } },
    );
  }

  const [link] = await db
    .select()
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.id, task.assignedAgentLinkId),
        eq(agentProjectLinks.projectId, project.id),
      ),
    );

  if (!link) {
    throw new MaisterError(
      "PRECONDITION",
      "Assigned project agent attachment no longer exists",
      { details: { reason: "target_ineligible" } },
    );
  }

  if (
    link.agentId !== run.agentId ||
    run.executionWitness?.attachmentId !== link.id ||
    run.executionWitness.targetRevision !== task.targetRevision
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Task assignment changed; review and launch the new target separately",
      { details: { reason: "assignment_changed" } },
    );
  }

  const blockers: string[] = [];

  if (workspace?.promotionState === "claiming") {
    blockers.push("promotion_in_progress");
  }

  if (
    workspace?.lifecycleOperationState === "claiming" ||
    workspace?.gitRecoveryClaim
  ) {
    blockers.push("seed_unpreserved");
  }

  const competing = await findCompetingOrdinaryReservation(
    db,
    task.id,
    run.status === "Done" ? null : run.taskLaunchIntentId,
  );

  if (competing) {
    blockers.push("competing_successor_active");
  }

  const eligibility = await evaluateAttachmentTaskEligibility(db, {
    projectId: project.id,
    linkId: link.id,
    requireOptIn: true,
  });

  if (!eligibility.eligible) {
    blockers.push(...eligibility.blockers);
  }

  const obligation = snapshotDeliveryObligation(run.deliveryPolicySnapshot);
  const validResult =
    latestResult && latestResult.validity === "valid" ? latestResult : null;
  const priorResultSha256 = validResult
    ? computeRetainedResultDigest({
        runId: run.id,
        revision: validResult.revision,
        schemaSha256: validResult.schemaSha256,
        value: validResult.value,
      })
    : null;
  const priorResultSummary =
    validResult?.value &&
    typeof validResult.value === "object" &&
    !Array.isArray(validResult.value) &&
    typeof (validResult.value as Record<string, unknown>).summary === "string"
      ? String((validResult.value as Record<string, unknown>).summary)
      : null;

  const seed = await resolveReturnSeedCustody({
    db,
    run,
    workspace: workspace ?? null,
    project,
    obligation,
    hasValidResult: validResult !== null,
  });

  blockers.push(...seed.blockers);

  const {
    availableComments,
    selectedReferences,
    instructions,
    formattedFeedback,
  } = await previewCorrectionFeedback(db, run.id, task.id, parsed.data);

  const deliverySnapshot =
    run.deliveryPolicySnapshot &&
    typeof run.deliveryPolicySnapshot === "object" &&
    !Array.isArray(run.deliveryPolicySnapshot)
      ? (run.deliveryPolicySnapshot as Record<string, unknown>)
      : {};
  const priorTarget =
    typeof deliverySnapshot.targetBranch === "string"
      ? deliverySnapshot.targetBranch
      : (task.targetBranch ?? project.mainBranch);

  const branchResolution = await resolveReturnBranchContinuation(db, {
    project,
    run,
    workspace,
    obligation,
    priorTarget,
    continueExistingBranch: parsed.data.continueExistingBranch,
  });
  const branchContinuation = branchResolution.branchContinuation;
  let existingBranchOption = branchResolution.existingBranchOption;

  const effectiveSeedSha =
    branchContinuation?.preparation.commitSha ?? seed.verifiedSeedSha;
  // A branch update cannot silently replace an unverified or different private snapshot.
  const hasPreservationReceipt = Boolean(
    workspace?.archivedBranch ||
      workspace?.archivedCommit ||
      workspace?.preservationOutcome === "snapshot_created",
  );
  const privateHead =
    seed.seedKind === "verified_head" || seed.seedKind === "preserved_snapshot"
      ? seed.verifiedSeedSha
      : null;
  const privateSeedConflicts = (published: string): boolean =>
    (hasPreservationReceipt && seed.seedKind !== "preserved_snapshot") ||
    ((hasPreservationReceipt || privateHead !== null) &&
      privateHead?.toLowerCase() !== published.toLowerCase());

  if (
    existingBranchOption?.priorHeadSha &&
    privateSeedConflicts(existingBranchOption.priorHeadSha)
  ) {
    existingBranchOption = {
      ...existingBranchOption,
      eligible: false,
      unavailableReason: "seed_unpreserved",
    };
  }
  if (
    branchContinuation &&
    privateSeedConflicts(branchContinuation.preparation.commitSha)
  ) {
    log.warn(
      { runId: run.id, taskId: task.id, seedKind: seed.seedKind },
      "private correction seed differs from publication",
    );
    blockers.push("seed_unpreserved");
  }
  const canUsePublishedSeed =
    branchContinuation !== null &&
    !hasPreservationReceipt &&
    workspace?.removedAt != null &&
    seed.blockers.length === 1 &&
    seed.blockers[0] === "seed_unpreserved";

  const missingSeed = blockers.indexOf("seed_unpreserved");

  if (canUsePublishedSeed && missingSeed !== -1) blockers.splice(missingSeed, 1);
  const effectiveSeedReady = seed.seedReady || canUsePublishedSeed;

  // Compute current effective configuration fingerprint & fresh settings token.
  const handoffDeliveryPolicy: ContinuationPolicy | undefined =
    branchContinuation
      ? {
          strategy: branchContinuation.predecessor.pr
            ? "pull_request"
            : "publish_branch",
          push:
            workspace?.ownershipKind === "host_owned" ? "on_success" : "never",
          trigger: "manual",
          targetBranch: branchContinuation.target.branch,
        }
      : undefined;

  const [additionalMcpRefs, effectiveProfile, handoffPreview] =
    await Promise.all([
      loadTaskAgentAttachmentAdditionalMcpRefs(db, link.id),
      resolveEffectiveProjectAgentProfile(db, {
        projectId: project.id,
        agentId: link.agentId,
      }),
      taskLaunchHandoffSettingsPreview(
        db,
        task.id,
        {
          agentId: link.agentId,
          relaunchOfRunId: run.id,
          ...(effectiveSeedSha ? { baseCommit: effectiveSeedSha } : {}),
          ...continuationDelivery(handoffDeliveryPolicy),
        },
        branchContinuation,
      ),
    ]);

  const { settingsToken, baseBranch, deliveryPolicy } = handoffPreview;

  if (!baseBranch || !deliveryPolicy?.targetBranch) {
    throw new MaisterError(
      "PRECONDITION",
      "Correction requires a resolved agent delivery policy",
      {
        details: { reason: "target_ineligible" },
      },
    );
  }
  const successorObligation = snapshotDeliveryObligation(deliveryPolicy);
  const destination = {
    baseBranch,
    targetBranch: deliveryPolicy.targetBranch,
    strategy: deliveryPolicy.strategy,
    trigger: deliveryPolicy.trigger,
    push: deliveryPolicy.push,
  };

  const attachmentDigest = taskAgentAttachmentDigest(link, {
    additionalMcpRefs,
  });
  const configFingerprint = retryDigest({
    version: 1,
    linkId: link.id,
    linkRevision: link.linkRevision,
    attachmentDigest,
    packageInstallId: effectiveProfile?.packageInstallId ?? null,
    runnerId: effectiveProfile?.runner.resolvedRunnerId ?? eligibility.runnerId,
    settingsToken,
  });
  const reopenRequired = task.status === "Done";
  const dedupedBlockers = [...new Set(blockers)];
  const seedReady = effectiveSeedReady && dedupedBlockers.length === 0;
  const availableActions: ("preserve" | "inspect" | "return")[] = seedReady
    ? ["return", "inspect"]
    : dedupedBlockers.includes("seed_unpreserved")
      ? ["preserve", "inspect"]
      : ["inspect"];

  const previewDigest = retryDigest({
    version: 1,
    runId: run.id,
    taskId: task.id,
    taskStatus: task.status,
    taskRevision: task.revision,
    targetRevision: task.targetRevision,
    attachmentId: link.id,
    agentId: link.agentId,
    linkRevision: link.linkRevision,
    configFingerprint,
    deliveryObligation: successorObligation,
    destination,
    priorResultRevision: validResult?.revision ?? null,
    priorResultSha256,
    seedKind: seed.seedKind,
    privateHead,
    verifiedSeedSha: effectiveSeedSha,
    preservedSnapshotRef: seed.preservedSnapshotRef,
    reopenRequired,
    feedbackReferences: selectedReferences.map((r) => ({
      id: r.id,
      kind: r.kind,
      updatedAt: r.updatedAt,
      contentSha256: r.contentSha256,
    })),
    ...(branchContinuation
      ? { branchContinuationDigest: branchContinuation.witnessDigest }
      : {}),
  });

  log.debug(
    {
      runId: run.id,
      taskId: task.id,
      projectId: project.id,
      feedbackCount: selectedReferences.length,
      seedKind: seed.seedKind,
      seedReady,
      reopenRequired,
      blockerCount: dedupedBlockers.length,
    },
    "return-for-corrections preview built",
  );
  // Host observation and feedback reads can outlive the initial project grant.
  await db.transaction((tx) =>
    authorizeReturnInTx(tx, principal, project.id, run.id),
  );

  return {
    runId: run.id,
    taskId: task.id,
    projectId: project.id,
    taskNumber: task.number,
    taskStatus: task.status,
    taskRevision: task.revision,
    targetRevision: task.targetRevision,
    attachmentId: link.id,
    agentId: link.agentId,
    agentName: eligibility.name,
    linkRevision: link.linkRevision,
    configFingerprint,
    settingsToken,
    deliveryObligation: successorObligation,
    destination,
    priorResultRevision: validResult?.revision ?? null,
    priorResultSha256,
    priorResultSummary,
    seedKind: seed.seedKind,
    seedReady,
    verifiedSeedSha: effectiveSeedSha,
    preservedSnapshotRef: seed.preservedSnapshotRef,
    blockers: dedupedBlockers,
    availableActions,
    reopenRequired,
    feedbackReferences: selectedReferences,
    availableComments,
    formattedFeedback,
    instructions,
    previewDigest,
    ...(handoffDeliveryPolicy ? { handoffDeliveryPolicy } : {}),
    ...(existingBranchOption ? { existingBranchOption } : {}),
    ...(branchContinuation ? { branchContinuation } : {}),
  };
}
