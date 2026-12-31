import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { InteractiveTaskLaunchPrincipal } from "./admission-types";
import type { BranchContinuationWitnessV1 } from "@/lib/workbench-git/branch-continuation";

import { and, desc, eq } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { resolveEffectiveProjectAgentProfile } from "@/lib/agents/project-instance-profile";
import { retryDigest } from "@/lib/agents/retry-digest";
import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import {
  agentProjectLinks,
  projects,
  type Run,
  runPublications,
  runResults,
  runs,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { findActiveLocalHost, getHostById } from "@/lib/execution-host/hosts";
import { readAddressedWorkspacePublicationTarget, resolveAddressedWorkspaceRevision } from "@/lib/execution-host/workspace-preparation";
import { lockProjectReadGrant, lockProjectWriteGrant } from "@/lib/project-action-authority";
import { REVIEW_FEEDBACK_SUMMARY_MAX_LENGTH } from "@/lib/review-comments/feedback-packet";
import { MAX_FEEDBACK_IDS, previewCorrectionFeedback, type ReturnFeedbackReference } from "./return-feedback";
import { computeRetainedResultDigest } from "@/lib/run-results/retained-result-digest";
import { snapshotDeliveryObligation, type DeliveryObligation, type StoredDeliveryPolicy } from "@/lib/runs/delivery-policy";
import { assertScratchRunVisibleForActor } from "@/lib/scratch-runs/visibility";
import { assertInteractiveTaskLaunchPrincipal } from "./admission-types";
import { loadTaskAgentAttachmentAdditionalMcpRefs, taskAgentAttachmentDigest } from "./agent-attachment-digest";
import { evaluateAttachmentTaskEligibility } from "./execution-target";
import { taskLaunchHandoffSettingsPreview } from "./launch-intent";
import { findCompetingOrdinaryReservation } from "./primary-execution";
import { captureBranchContinuationWitness } from "./launch-continuation";
import { isLatestPrimaryRunForTask } from "./return-eligibility";
import { resolveReturnSeedCustody, type AgentTaskReturnSeedKind } from "./return-seed";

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

export type ReturnExistingBranchOption = Readonly<{
  eligible: boolean;
  remote: string;
  remoteBranch: string;
  prNumber: number | null;
  prUrl: string | null;
  baseBranch: string | null;
  priorHeadSha: string | null;
  unavailableReason: string | null;
}>;

type ContinuationPolicy = StoredDeliveryPolicy & { targetBranch: string };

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

// Only a verified continuation pins a destination. Fresh corrections resolve
// the current task, attachment and project layers at preview and acceptance.
export function continuationDelivery(policy: ContinuationPolicy | undefined) {
  return policy ? { targetBranch: policy.targetBranch, deliveryPolicy: policy } : {};
}

export async function observeRemoteBranchContinuationHeads(
  db: Db,
  args: {
    project: typeof projects.$inferSelect;
    workspace: typeof workspaces.$inferSelect;
    publishedBranch: string;
    targetBranch: string;
  },
): Promise<{
  observedRemoteHead?: string;
  expectedTargetCommit?: string;
}> {
  const { project, workspace, publishedBranch, targetBranch } = args;

  if (
    project.sourceKind !== "remote" &&
    workspace.ownershipKind !== "host_owned"
  ) {
    return {};
  }

  let observedRemoteHead: string | undefined;
  let expectedTargetCommit: string | undefined;

  if (
    workspace.ownershipKind === "host_owned" &&
    !workspace.removedAt &&
    workspace.executionWorkspaceId
  ) {
    try {
      const targetObs = await readAddressedWorkspacePublicationTarget(
        db,
        workspace,
        {
          remoteId: project.id,
          targetRef: `refs/heads/${publishedBranch}`,
        },
      );

      if (targetObs.priorTarget) {
        observedRemoteHead = targetObs.priorTarget;
      }
    } catch (error) {
      log.debug(
        {
          projectId: project.id,
          workspaceId: workspace.id,
          code: isMaisterError(error) ? error.code : "workspace_probe_failed",
        },
        "addressed workspace publication target probe fell back to host ref resolution",
      );
    }
  }

  const hostId = workspace.executionHostId ?? project.defaultExecutionHostId;
  const host = hostId
    ? await getHostById(db, hostId)
    : await findActiveLocalHost(db);

  if (host) {
    const transport = transportForExecutionHost(host);

    if (!observedRemoteHead) {
      try {
        const remoteObs = await resolveAddressedWorkspaceRevision(
          project.id,
          publishedBranch,
          undefined,
          transport,
        );

        observedRemoteHead = remoteObs.commit;
      } catch (error) {
        log.warn(
          {
            projectId: project.id,
            hostId: host.id,
            code: isMaisterError(error) ? error.code : "remote_head_unavailable",
          },
          "existing-branch published head unavailable",
        );
      }
    }

    try {
      const targetObs = await resolveAddressedWorkspaceRevision(
        project.id,
        targetBranch,
        undefined,
        transport,
      );

      expectedTargetCommit = targetObs.commit;
    } catch (error) {
      log.warn({
        projectId: project.id,
        hostId: host.id,
        code: isMaisterError(error) ? error.code : "target_unavailable",
      }, "[FIX:B04] existing-branch integration target unavailable");
    }
  }

  return {
    ...(observedRemoteHead ? { observedRemoteHead } : {}),
    ...(expectedTargetCommit ? { expectedTargetCommit } : {}),
  };
}

function unavailableReturnRun(): MaisterError {
  return new MaisterError("PRECONDITION", "Run not found", {
    details: { reason: "run_unavailable" },
  });
}

export async function authorizeReturnInTx(
  tx: Db,
  principal: InteractiveTaskLaunchPrincipal,
  projectId: string,
  runId: string,
): Promise<void> {
  if (!await lockProjectWriteGrant(tx, projectId, principal.userId, ["editTask", "launchRun", "readRepoFiles"])) {
    if (!await lockProjectReadGrant(tx, projectId, principal.userId)) throw unavailableReturnRun();
    throw new MaisterError("UNAUTHORIZED", "Correction permissions are no longer available");
  }
  await authorizeRunKnowledgeDisclosure(tx, { kind: "user", userId: principal.userId }, runId);
}

/** Preflight the target before accepting input and recheck it on service entry. */
export async function authorizeAgentTaskReturnAccess(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  runId: string,
): Promise<Pick<Run, "id" | "taskId" | "status"> & { projectId: string }> {
  assertInteractiveTaskLaunchPrincipal(principal);
  const [run] = await db
    .select({
      id: runs.id,
      projectId: runs.projectId,
      taskId: runs.taskId,
      status: runs.status,
      runKind: runs.runKind,
    })
    .from(runs)
    .where(sharedRunById(runId));
  const projectId = run?.projectId;

  if (!projectId) throw unavailableReturnRun();
  if (run.runKind === "scratch")
    await assertScratchRunVisibleForActor(db, runId, principal.userId);

  await db.transaction((tx) => authorizeReturnInTx(tx, principal, projectId, runId));

  return { id: run.id, taskId: run.taskId, status: run.status, projectId };
}

export async function assertCurrentReturnSource(db: Db, taskId: string, runId: string): Promise<void> {
  if (!(await isLatestPrimaryRunForTask(db, taskId, runId))) {
    throw new MaisterError(
      "CONFLICT",
      "Only the latest primary run for a task can be returned for corrections",
      { details: { reason: "not_latest_primary_run" } },
    );
  }
}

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

  const { projectId } = await authorizeAgentTaskReturnAccess(db, principal, input.runId);
  const [run] = await db.select().from(runs).where(
    and(sharedRunById(input.runId), eq(runs.projectId, projectId)),
  );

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

  if (workspace?.lifecycleOperationState === "claiming" || workspace?.gitRecoveryClaim) {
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

  const { availableComments, selectedReferences, instructions, formattedFeedback } =
    await previewCorrectionFeedback(db, run.id, task.id, parsed.data);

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
  let branchContinuation: BranchContinuationWitnessV1 | null = null;
  let existingBranchOption: ReturnExistingBranchOption | null = null;

  if (obligation === "code_delivery" && workspace) {
    const [latestPub] = await db
      .select({
        remoteName: runPublications.remoteName,
        headRef: runPublications.headRef,
        baseRef: runPublications.baseRef,
        prNumber: runPublications.prNumber,
        prUrl: runPublications.prUrl,
      })
      .from(runPublications)
      .where(
        and(
          eq(runPublications.runId, run.id),
          eq(runPublications.phase, "observed"),
        ),
      )
      .orderBy(desc(runPublications.generation))
      .limit(1);

    const publishedRemote =
      latestPub?.remoteName ?? workspace.publishedRemote ?? null;
    const publishedBranch =
      latestPub?.headRef.replace(/^refs\/heads\//, "") ??
      workspace.publishedBranch ??
      null;
    const hasPublishedBranch = Boolean(
      publishedRemote &&
        publishedBranch &&
        (latestPub || workspace.publishedAt),
    );

    if (hasPublishedBranch && publishedRemote && publishedBranch) {
      // Review may have opened the PR against a different target from launch.
      // Probe and continue the recorded publication against that exact base.
      const targetBranch =
        latestPub?.baseRef.replace(/^refs\/heads\//, "") ??
        workspace.targetBranch ??
        priorTarget;
      const hostObs = await observeRemoteBranchContinuationHeads(db, {
        project,
        workspace,
        publishedBranch,
        targetBranch,
      });

      if (parsed.data.continueExistingBranch === true) {
        branchContinuation = await captureBranchContinuationWitness(db, {
          projectId: project.id,
          predecessorRunId: run.id,
          localBranch: `maister/return-preview-${run.id.slice(0, 8)}`,
          localDetached: false,
          logicalRunId: run.id,
          targetBranch,
          ...hostObs,
        });
        existingBranchOption = {
          eligible: true,
          remote: branchContinuation.published.remote,
          remoteBranch: branchContinuation.published.branch,
          prNumber: branchContinuation.predecessor.pr?.number ?? null,
          prUrl: branchContinuation.predecessor.pr?.url ?? null,
          baseBranch:
            branchContinuation.predecessor.pr?.baseBranch ??
            branchContinuation.target.branch,
          priorHeadSha: branchContinuation.preparation.commitSha,
          unavailableReason: null,
        };
      } else {
        try {
          const probe = await captureBranchContinuationWitness(db, {
            projectId: project.id,
            predecessorRunId: run.id,
            localBranch: `maister/return-preview-${run.id.slice(0, 8)}`,
            localDetached: false,
            logicalRunId: run.id,
            targetBranch,
            ...hostObs,
          });

          existingBranchOption = {
            eligible: true,
            remote: probe.published.remote,
            remoteBranch: probe.published.branch,
            prNumber: probe.predecessor.pr?.number ?? null,
            prUrl: probe.predecessor.pr?.url ?? null,
            baseBranch:
              probe.predecessor.pr?.baseBranch ?? probe.target.branch,
            priorHeadSha: probe.preparation.commitSha,
            unavailableReason: null,
          };
        } catch (error) {
          const reason =
            isMaisterError(error) && typeof error.details?.reason === "string"
              ? error.details.reason
              : "existing_branch_unavailable";

          existingBranchOption = {
            eligible: false,
            remote: publishedRemote,
            remoteBranch: publishedBranch,
            prNumber: latestPub?.prNumber ?? workspace.prNumber ?? null,
            prUrl: latestPub?.prUrl ?? workspace.prUrl ?? null,
            baseBranch: targetBranch,
            priorHeadSha: null,
            unavailableReason: reason,
          };
        }
      }
    }
  }
  const effectiveSeedSha =
    branchContinuation?.preparation.commitSha ?? seed.verifiedSeedSha;
  // A branch update cannot silently replace an unverified or different private snapshot.
  const hasPreservationReceipt = Boolean(
    workspace?.archivedBranch || workspace?.archivedCommit ||
    workspace?.preservationOutcome === "snapshot_created",
  );
  const privateHead = seed.seedKind === "verified_head" || seed.seedKind === "preserved_snapshot"
    ? seed.verifiedSeedSha : null;
  const privateSeedConflicts = (published: string): boolean =>
    (hasPreservationReceipt && seed.seedKind !== "preserved_snapshot") ||
    ((hasPreservationReceipt || privateHead !== null) && privateHead?.toLowerCase() !== published.toLowerCase());

  if (existingBranchOption?.priorHeadSha && privateSeedConflicts(existingBranchOption.priorHeadSha)) {
    existingBranchOption = { ...existingBranchOption, eligible: false, unavailableReason: "seed_unpreserved" };
  }
  if (branchContinuation && privateSeedConflicts(branchContinuation.preparation.commitSha)) {
    log.warn({ runId: run.id, taskId: task.id, seedKind: seed.seedKind }, "[FIX:V05] private correction seed differs from publication");
    blockers.push("seed_unpreserved");
  }
  const canUsePublishedSeed = branchContinuation !== null &&
    !hasPreservationReceipt && workspace?.removedAt != null &&
    seed.blockers.length === 1 && seed.blockers[0] === "seed_unpreserved";

  const missingSeed = blockers.indexOf("seed_unpreserved");

  if (canUsePublishedSeed && missingSeed !== -1) blockers.splice(missingSeed, 1);
  const effectiveSeedReady = seed.seedReady || canUsePublishedSeed;

  // Compute current effective configuration fingerprint & fresh settings token.
  const handoffDeliveryPolicy: ContinuationPolicy | undefined = branchContinuation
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
      taskLaunchHandoffSettingsPreview(db, task.id, {
        agentId: link.agentId,
        relaunchOfRunId: run.id,
        ...(effectiveSeedSha ? { baseCommit: effectiveSeedSha } : {}),
        ...continuationDelivery(handoffDeliveryPolicy),
      }, branchContinuation),
    ]);

  const { settingsToken, baseBranch, deliveryPolicy } = handoffPreview;

  if (!baseBranch || !deliveryPolicy?.targetBranch) {
    throw new MaisterError("PRECONDITION", "Correction requires a resolved agent delivery policy", {
      details: { reason: "target_ineligible" },
    });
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
  await db.transaction((tx) => authorizeReturnInTx(tx, principal, project.id, run.id));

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
