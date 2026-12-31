import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { Run } from "@/lib/db/schema";
import type { InteractiveTaskLaunchPrincipal } from "./admission-types";
import type { PredecessorHandoffWitness } from "./execution-witness-types";
import type { TaskLaunchReturnContext } from "./launch-types";
import type { BranchContinuationWitnessV1 } from "@/lib/workbench-git/branch-continuation";

import { and, desc, eq, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { isRetainedArchiveRef } from "../../../runtime/workspace-prepare";
import { resolveEffectiveProjectAgentProfile } from "@/lib/agents/project-instance-profile";
import { retryDigest } from "@/lib/agents/retry-digest";
import { requireProjectActionForUser } from "@/lib/authz";
import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import {
  agentProjectLinks,
  projects,
  runPublications,
  runResults,
  runs,
  taskLaunchIntents,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { findActiveLocalHost, getHostById } from "@/lib/execution-host/hosts";
import {
  readAddressedWorkspacePublicationTarget,
  resolveAddressedWorkspaceRevision,
} from "@/lib/execution-host/workspace-preparation";
import { requireLocalProjectPath } from "@/lib/project-source";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { REVIEW_FEEDBACK_SUMMARY_MAX_LENGTH } from "@/lib/review-comments/feedback-packet";
import { MAX_FEEDBACK_IDS, previewCorrectionFeedback, type ReturnFeedbackReference } from "./return-feedback";
import { computeRetainedResultDigest } from "@/lib/run-results/retained-result-digest";
import {
  snapshotDeliveryObligation,
  type DeliveryObligation,
  type StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import { requiresLaunchUnattended } from "@/lib/runs/execution-policy";
import { resolveBaseCommit, statusPorcelain } from "@/lib/worktree";
import { currentBranchName } from "@/lib/worktree/branches";
import { assertInteractiveTaskLaunchPrincipal } from "./admission-types";
import {
  loadTaskAgentAttachmentAdditionalMcpRefs,
  taskAgentAttachmentDigest,
} from "./agent-attachment-digest";
import { evaluateAttachmentTaskEligibility } from "./execution-target";
import { verifyHostOwnedAttemptSeed } from "./host-owned-attempt-seed";
import {
  transferPredecessorTaskLaunchReservation,
  type TransferPredecessorTaskLaunchResult,
} from "./launch-handoff";
import {
  prepareInteractiveTaskLaunchHandoff,
  taskLaunchHandoffSettingsPreview,
} from "./launch-intent";
import { taskLaunchReceipt } from "./launch-receipt";
import { findCompetingOrdinaryReservation, primaryAttemptOrder } from "./primary-execution";
import { captureBranchContinuationWitness } from "./launch-continuation";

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

export const returnSubmitBodySchema = z
  .object({
    expectedPreviewDigest: z.string().regex(/^[a-f0-9]{64}$/),
    expectedTaskRevision: z.number().int().nonnegative(),
    expectedTargetRevision: z.number().int().nonnegative(),
    feedbackCommentIds: z
      .array(z.string().min(1).max(128))
      .max(MAX_FEEDBACK_IDS)
      .optional(),
    instructions: z
      .string()
      .max(REVIEW_FEEDBACK_SUMMARY_MAX_LENGTH)
      .optional(),
    reopenCompletedTask: z.boolean().optional(),
    continueExistingBranch: z.boolean().optional(),
  })
  .strict();

export type { ReturnFeedbackReference } from "./return-feedback";

export type AgentTaskReturnSeedKind =
  | "retained_result"
  | "delivered_base"
  | "verified_head"
  | "preserved_snapshot";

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
  handoffDeliveryPolicy?: StoredDeliveryPolicy | null;
  existingBranchOption?: ReturnExistingBranchOption | null;
  branchContinuation?: BranchContinuationWitnessV1 | null;
}>;

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const buf = Buffer.from(value, "utf8").subarray(0, maxBytes - 3);

  return `${buf.toString("utf8").replace(/\uFFFD+$/u, "")}...`;
}

async function isLatestPrimaryRunForTask(
  db: Db,
  taskId: string,
  runId: string,
): Promise<boolean> {
  const [latest] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.taskId, taskId),
        sql`((${runs.executionRole} = 'primary' AND ${runs.primaryAttemptNumber} IS NOT NULL) OR (${runs.executionRole} IS NULL AND ${runs.runKind} = 'flow'))`,
      ),
    )
    .orderBy(
      ...primaryAttemptOrder,
    )
    .limit(1);

  return latest?.id === runId;
}

export async function resolveReturnSeedCustody(args: {
  db: Db;
  run: Run;
  workspace: typeof workspaces.$inferSelect | null;
  project: typeof projects.$inferSelect;
  obligation: DeliveryObligation;
  hasValidResult: boolean;
}): Promise<{
  seedKind: AgentTaskReturnSeedKind;
  seedReady: boolean;
  verifiedSeedSha: string | null;
  preservedSnapshotRef: string | null;
  blockers: string[];
  hasDirtyWorktree: boolean | null;
}> {
  const { run, workspace, project, obligation, hasValidResult } = args;

  // Non-code report obligations reconstruct strictly from retained result only.
  if (obligation === "non_code_report" || run.agentWorkspace !== "worktree") {
    return {
      seedKind: "retained_result",
      seedReady: hasValidResult,
      verifiedSeedSha: null,
      preservedSnapshotRef: null,
      blockers: hasValidResult ? [] : ["retained_result_missing"],
      hasDirtyWorktree: false,
    };
  }

  // F20: Delivered code requires an attributable merge/delivered commit SHA.
  // Never substitute `workspace.baseCommit`, which predates the Run's changes.
  const observedMergedWithoutSha =
    run.status === "Done" &&
    workspace?.promotionState === "done" &&
    workspace.prState === "merged" &&
    !run.mergeCommitSha &&
    !workspace.prMergeCommitSha;

  if (
    run.status === "Done" &&
    workspace?.promotionState === "done" &&
    (run.mergeCommitSha || workspace.prMergeCommitSha)
  ) {
    const deliveredSha = run.mergeCommitSha ?? workspace.prMergeCommitSha ?? null;

    if (deliveredSha && /^[0-9a-f]{40,64}$/i.test(deliveredSha)) {
      return {
        seedKind: "delivered_base",
        seedReady: true,
        verifiedSeedSha: deliveredSha.toLowerCase(),
        preservedSnapshotRef: null,
        blockers: [],
        hasDirtyWorktree: false,
      };
    }
  }

  if (observedMergedWithoutSha) {
    // R10 / F20: Never fall back to pre-merge local worktree or archivedBranch
    // when a merged PR lacks an attributable merge commit SHA.
    log.warn(
      {
        runId: run.id,
        workspaceId: workspace?.id ?? null,
        reason: "delivered_commit_unattributable",
      },
      "return seed custody refused: merged PR lacks attributable merge commit SHA",
    );

    return {
      seedKind: "delivered_base",
      seedReady: false,
      verifiedSeedSha: null,
      preservedSnapshotRef: null,
      blockers: ["delivered_commit_unattributable"],
      hasDirtyWorktree: false,
    };
  }

  if (workspace?.ownershipKind === "host_owned") {
    try {
      const seed = await verifyHostOwnedAttemptSeed(args.db, workspace, project.id, project.mainBranch);

      return {
        seedKind: seed.preservedSnapshotRef && isRetainedArchiveRef(seed.preservedSnapshotRef)
          ? "preserved_snapshot" : "verified_head",
        seedReady: true,
        verifiedSeedSha: seed.headSha,
        preservedSnapshotRef: seed.preservedSnapshotRef,
        blockers: [],
        hasDirtyWorktree: false,
      };
    } catch (error) {
      const dirty = isMaisterError(error) && error.details?.reason === "unpreserved_workspace_changes";

      log.warn({
        runId: run.id,
        workspaceId: workspace.id,
        code: isMaisterError(error) ? error.code : "workspace_status_unavailable",
      }, "[FIX:B07] host-owned return seed could not be verified");

      return {
        seedKind: workspace.removedAt ? "preserved_snapshot" : "verified_head",
        seedReady: false,
        verifiedSeedSha: null,
        preservedSnapshotRef: null,
        blockers: ["seed_unpreserved"],
        hasDirtyWorktree: dirty ? true : null,
      };
    }
  }

  const repoPath = workspace?.parentRepoPath ??
    (project.sourceKind === "local" && project.repoPath
      ? requireLocalProjectPath(project.repoPath, "tasks/return-for-corrections")
      : null);

  return resolveLocalReturnSeed(run.id, workspace, repoPath);
}

async function resolveLocalReturnSeed(
  runId: string,
  workspace: typeof workspaces.$inferSelect | null,
  repoPath: string | null,
): ReturnType<typeof resolveReturnSeedCustody> {
  // Check owned preserved snapshot/archive ref first (works even after original worktree GC).
  if (
    workspace?.ownershipKind === "legacy_path" &&
    workspace.removedAt &&
    workspace.archivedBranch &&
    workspace.archivedCommit &&
    repoPath
  ) {
    try {
      const resolvedRescue = (
        await resolveBaseCommit({
          projectRepoPath: repoPath,
          baseRef: workspace.archivedBranch,
        })
      ).toLowerCase();

      if (workspace.archivedCommit.toLowerCase() !== resolvedRescue) {
        return {
          seedKind: "preserved_snapshot",
          seedReady: false,
          verifiedSeedSha: null,
          preservedSnapshotRef: workspace.archivedBranch,
          blockers: ["seed_unpreserved"],
          hasDirtyWorktree: false,
        };
      }

      return {
        seedKind: "preserved_snapshot",
        seedReady: true,
        verifiedSeedSha: resolvedRescue,
        preservedSnapshotRef: workspace.archivedBranch,
        blockers: [],
        hasDirtyWorktree: false,
      };
    } catch {
      return {
        seedKind: "preserved_snapshot",
        seedReady: false,
        verifiedSeedSha: null,
        preservedSnapshotRef: workspace.archivedBranch,
        blockers: ["seed_unpreserved"],
        hasDirtyWorktree: false,
      };
    }
  }

  if (workspace && !workspace.removedAt) {
    const unavailable = {
      seedKind: "verified_head" as const,
      seedReady: false,
      verifiedSeedSha: null,
      preservedSnapshotRef: null,
      blockers: ["seed_unpreserved"],
      hasDirtyWorktree: null,
    };

    try {
      if (!workspace.worktreePath || !workspace.branch) return unavailable;
      if ((await statusPorcelain({ worktreePath: workspace.worktreePath })).trim())
        return { ...unavailable, hasDirtyWorktree: true };
      const preservedSnapshotRef = `refs/heads/${workspace.branch}`;
      const headSha = await resolveBaseCommit({
        projectRepoPath: workspace.worktreePath,
        baseRef: "HEAD",
      });
      const checkedOutBranch = await currentBranchName(workspace.worktreePath);

      if (checkedOutBranch !== workspace.branch) return unavailable;
      const branchTip = await resolveBaseCommit({
        projectRepoPath: repoPath ?? workspace.worktreePath,
        baseRef: preservedSnapshotRef,
      });

      if (branchTip.toLowerCase() !== headSha.toLowerCase()) return unavailable;

      if (workspace.archivedBranch && repoPath && workspace.archivedCommit?.toLowerCase() === headSha.toLowerCase()) {
        const archived = await resolveBaseCommit({
          projectRepoPath: repoPath,
          baseRef: workspace.archivedBranch,
        });

        if (archived.toLowerCase() !== headSha.toLowerCase()) return unavailable;
        return {
          seedKind: "preserved_snapshot",
          seedReady: true,
          verifiedSeedSha: archived.toLowerCase(),
          preservedSnapshotRef: workspace.archivedBranch,
          blockers: [],
          hasDirtyWorktree: false,
        };
      }

      return {
        seedKind: "verified_head",
        seedReady: true,
        verifiedSeedSha: headSha.toLowerCase(),
        preservedSnapshotRef,
        blockers: [],
        hasDirtyWorktree: false,
      };
    } catch (error) {
      if (isMaisterError(error) && error.details?.reason === "unpreserved_workspace_changes")
        return { ...unavailable, hasDirtyWorktree: true };
      log.warn({
        runId,
        workspaceId: workspace.id,
        reason: "seed_unpreserved",
        code: isMaisterError(error) ? error.code : "workspace_status_unavailable",
      }, "unable to verify return workspace cleanliness");
      return unavailable;
    }
  }

  return {
    seedKind: "preserved_snapshot",
    seedReady: false,
    verifiedSeedSha: null,
    preservedSnapshotRef: null,
    blockers: ["seed_unpreserved"],
    hasDirtyWorktree: false,
  };
}

async function observeRemoteBranchContinuationHeads(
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
      } catch {
        // Leave undefined so captureBranchContinuationWitness refuses cleanly.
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

async function authorizeReturn(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  projectId: string,
  runId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    if (!await lockProjectWriteGrant(tx, projectId, principal.userId, ["editTask", "launchRun", "readRepoFiles"]))
      throw new MaisterError("UNAUTHORIZED", "Correction permissions are no longer available");
    await authorizeRunKnowledgeDisclosure(tx, { kind: "user", userId: principal.userId }, runId);
  });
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

  const [scope] = await db.select({ projectId: runs.projectId }).from(runs).where(eq(runs.id, input.runId));

  if (!scope?.projectId) throw new MaisterError("UNAUTHORIZED", "Run unavailable for corrections");
  await authorizeReturn(db, principal, scope.projectId, input.runId);
  const [run] = await db.select().from(runs).where(
    and(eq(runs.id, input.runId), eq(runs.projectId, scope.projectId)),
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

  if (!(await isLatestPrimaryRunForTask(db, run.taskId, run.id))) {
    throw new MaisterError(
      "CONFLICT",
      "Only the latest primary run for a task can be returned for corrections",
      { details: { reason: "not_latest_primary_run" } },
    );
  }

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

  if (canUsePublishedSeed) blockers.splice(blockers.indexOf("seed_unpreserved"), 1);
  const effectiveSeedReady = seed.seedReady || canUsePublishedSeed;

  // Compute current effective configuration fingerprint & fresh settings token.
  // R11 / F21: Carry continuation deliveryPolicy & predecessor targetBranch
  // identically through preview token generation and handoff submission.
  const handoffDeliveryPolicy: StoredDeliveryPolicy | null = branchContinuation
    ? {
        strategy: branchContinuation.predecessor.pr
          ? "pull_request"
          : "publish_branch",
        push:
          workspace?.ownershipKind === "host_owned" ? "on_success" : "never",
        trigger: "manual",
        targetBranch: branchContinuation.target.branch,
      }
    : null;
  const handoffTargetBranch =
    eligibility.deliveryObligation === "code_delivery" ? handoffDeliveryPolicy?.targetBranch ?? priorTarget : undefined;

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
        ...(handoffTargetBranch ? { targetBranch: handoffTargetBranch } : {}),
        ...(handoffDeliveryPolicy
          ? { deliveryPolicy: handoffDeliveryPolicy }
          : {}),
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
    instructions,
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
  await authorizeReturn(db, principal, project.id, run.id);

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

/**
 * ADR-255 / ADR-256 (P8/T41 / DAC-08): submit a reviewed return-for-corrections
 * decision through the atomic single-reservation P3 handoff.
 */
export async function submitAgentTaskReturn(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  input: Readonly<{
    runId: string;
    expectedPreviewDigest: string;
    expectedTaskRevision: number;
    expectedTargetRevision: number;
    feedbackCommentIds?: readonly string[];
    instructions?: string;
    reopenCompletedTask?: boolean;
    continueExistingBranch?: boolean;
  }>,
  requestKey: string,
): Promise<TransferPredecessorTaskLaunchResult> {
  assertInteractiveTaskLaunchPrincipal(principal);

  const parsed = returnSubmitBodySchema.safeParse({
    expectedPreviewDigest: input.expectedPreviewDigest,
    expectedTaskRevision: input.expectedTaskRevision,
    expectedTargetRevision: input.expectedTargetRevision,
    feedbackCommentIds: input.feedbackCommentIds,
    instructions: input.instructions,
    reopenCompletedTask: input.reopenCompletedTask,
    continueExistingBranch: input.continueExistingBranch,
  });

  if (!parsed.success) {
    throw new MaisterError(
      "CONFIG",
      `Invalid return submission: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      { details: { reason: "return_submit_invalid" } },
    );
  }

  const submissionDigest = retryDigest({
    runId: input.runId,
    ...parsed.data,
    feedbackCommentIds: parsed.data.feedbackCommentIds ?? null,
    instructions: parsed.data.instructions ?? null,
    continueExistingBranch: parsed.data.continueExistingBranch ?? null,
    reopenCompletedTask: parsed.data.reopenCompletedTask ?? null,
  });
  // Check idempotent replay first so retrying an already-committed requestKey
  // succeeds cleanly even after the task transitioned Done -> InFlight!
  const [predecessorRow] = await db
    .select({
      id: runs.id,
      projectId: runs.projectId,
      taskId: runs.taskId,
      status: runs.status,
    })
    .from(runs)
    .where(eq(runs.id, input.runId));

  if (!predecessorRow?.projectId)
    throw new MaisterError("UNAUTHORIZED", "Run unavailable for corrections");
  await authorizeReturn(db, principal, predecessorRow.projectId, input.runId);

  if (!predecessorRow.taskId) {
    throw new MaisterError("PRECONDITION", "Run not found for return", {
      details: { reason: "run_not_found" },
    });
  }

  const [existingIntent] = await db
    .select()
    .from(taskLaunchIntents)
    .where(
      and(
        eq(taskLaunchIntents.principalKind, "session_user"),
        eq(taskLaunchIntents.principalId, principal.userId),
        eq(taskLaunchIntents.projectId, predecessorRow.projectId),
        eq(taskLaunchIntents.operation, "launch"),
        eq(taskLaunchIntents.requestKey, requestKey),
      ),
    );

  if (existingIntent) {
    const existingCtx =
      existingIntent.settingsSnapshot.version === 2
        ? existingIntent.settingsSnapshot.returnContext
        : undefined;

    if (
      existingIntent.sourceRunId !== input.runId ||
      existingCtx?.submissionDigest !== submissionDigest
    ) {
      log.warn(
        { runId: input.runId, intentId: existingIntent.id },
        "[FIX:DAC-08] return replay does not match the accepted decision",
      );
      throw new MaisterError(
        "CONFLICT",
        "Request key was already used with a different return payload",
        { details: { reason: "launch_request_key_conflict" } },
      );
    }

    if (requiresLaunchUnattended(existingIntent.settingsSnapshot.executionPolicy)) {
      await requireProjectActionForUser(principal.userId, predecessorRow.projectId, "launchUnattended", db);
    }
    return {
      kind: "replayed",
      receipt: taskLaunchReceipt(existingIntent),
      predecessorRunId: predecessorRow.id,
      predecessorStatus: predecessorRow.status,
      predecessorSettledIntentId: null,
    };
  }

  // A completed snapshot can clear its claim while the host is being probed.
  // Bind this observation to one workspace row version until settlement.
  const [observed] = await db.select({ version: sql<string>`xmin::text` })
    .from(workspaces).where(eq(workspaces.runId, input.runId));
  const preview = await previewAgentTaskReturn(db, principal, {
    runId: input.runId,
    feedbackCommentIds: parsed.data.feedbackCommentIds,
    instructions: parsed.data.instructions,
    continueExistingBranch: parsed.data.continueExistingBranch,
  });

  if (preview.reopenRequired && parsed.data.reopenCompletedTask !== true) {
    throw new MaisterError(
      "PRECONDITION",
      "Explicit confirmation is required to reopen a completed task",
      { details: { reason: "reopen_confirmation_required" } },
    );
  }

  if (
    preview.taskRevision !== parsed.data.expectedTaskRevision ||
    preview.targetRevision !== parsed.data.expectedTargetRevision ||
    preview.previewDigest !== parsed.data.expectedPreviewDigest
  ) {
    log.warn(
      {
        runId: preview.runId,
        taskId: preview.taskId,
        expectedPreviewDigest: parsed.data.expectedPreviewDigest,
        actualPreviewDigest: preview.previewDigest,
      },
      "return-for-corrections rejected: preview evidence changed",
    );
    throw new MaisterError(
      "CONFLICT",
      "Reviewed feedback, seed, or configuration changed after preview; reload and confirm again",
      { details: { reason: "return_preview_changed" } },
    );
  }

  if (!preview.seedReady) {
    throw new MaisterError(
      "PRECONDITION",
      "Cannot return work until unpublished changes are preserved",
      {
        details: {
          reason: preview.blockers[0] ?? "seed_unpreserved",
          blockers: [...preview.blockers],
        },
      },
    );
  }

  const feedbackIds = preview.feedbackReferences.map((r) => r.id);
  const predecessorHandoff: PredecessorHandoffWitness = {
    version: 1,
    kind: "return_for_corrections",
    predecessorRunId: preview.runId,
    hitlRequestId: null,
    acceptedAnswerId: null,
    verifiedSeedSha: preview.verifiedSeedSha,
    preservedSnapshotRef: preview.preservedSnapshotRef,
    ...(feedbackIds.length > 0 ? { feedbackIds } : {}),
    ...(preview.reopenRequired ? { reopenedCompletedTask: true } : {}),
  };

  const returnContext: TaskLaunchReturnContext = {
    version: 1,
    predecessorRunId: preview.runId,
    seedKind: preview.seedKind,
    verifiedSeedSha: preview.verifiedSeedSha,
    preservedSnapshotRef: preview.preservedSnapshotRef,
    priorResultRevision: preview.priorResultRevision,
    priorResultSha256: preview.priorResultSha256,
    feedbackReferences: preview.feedbackReferences.map((r) => ({
      id: r.id,
      kind: r.kind,
      updatedAt: r.updatedAt,
      contentSha256: r.contentSha256,
    })),
    formattedFeedback: preview.formattedFeedback,
    instructions: preview.instructions,
    previewDigest: preview.previewDigest,
    submissionDigest,
    reopenedCompletedTask: preview.reopenRequired,
    ...(preview.branchContinuation
      ? { branchContinuation: preview.branchContinuation }
      : {}),
  };

  const [predecessorRun] = await db
    .select()
    .from(runs)
    .where(eq(runs.id, preview.runId));

  if (!predecessorRun) {
    throw new MaisterError("CONFLICT", "Predecessor run vanished", {
      details: { reason: "run_not_found" },
    });
  }

  const prepared = await prepareInteractiveTaskLaunchHandoff(
    db,
    principal,
    {
      taskId: preview.taskId,
      expectedTaskRevision: preview.taskRevision,
      expectedTargetRevision: preview.targetRevision,
      expectedSettingsToken: preview.settingsToken,
      agentId: preview.agentId,
      relaunchOfRunId: preview.runId,
      ...(preview.verifiedSeedSha
        ? { baseCommit: preview.verifiedSeedSha }
        : {}),
      ...(preview.deliveryObligation === "code_delivery"
        ? { targetBranch: preview.destination.targetBranch }
        : {}),
      ...(preview.handoffDeliveryPolicy
        ? { deliveryPolicy: preview.handoffDeliveryPolicy }
        : {}),
    },
    requestKey,
    undefined,
    predecessorRun,
    predecessorHandoff,
    returnContext,
  );

  const result = await transferPredecessorTaskLaunchReservation(db, {
    prepared,
    predecessorRunId: preview.runId,
    allowedPredecessorStatuses: ["Review", "Done"],
    handoffCause: "return_for_corrections",
    abandonReason: "returned_for_corrections",
    reopenCompletedTask: preview.reopenRequired,
    hooks: {
      beforeSettlement: async (tx, ctx) => {
        if (!(await lockProjectWriteGrant(tx, preview.projectId, principal.userId, [
          "editTask", "launchRun", "readRepoFiles",
        ]))) {
          throw new MaisterError("UNAUTHORIZED", "Correction permissions changed before transfer");
        }
        await authorizeRunKnowledgeDisclosure(tx, { kind: "user", userId: principal.userId }, ctx.predecessor.id);

        // Re-verify no competing promotion claim landed between preview and lock.
        const [ws] = await tx
          .select({
            workspace: workspaces,
            version: sql<string>`xmin::text`,
          })
          .from(workspaces)
          .where(eq(workspaces.runId, ctx.predecessor.id))
          .for("update");

        if (ws?.workspace.promotionState === "claiming") {
          throw new MaisterError(
            "CONFLICT",
            "Cannot return while promotion is in progress",
            { details: { reason: "promotion_in_progress" } },
          );
        }
        if (ws?.version !== observed?.version) {
          throw new MaisterError("CONFLICT", "Workspace changed during handoff. Review the seed again.", {
            details: { reason: "return_preview_changed" },
          });
        }
        // Git writers outside MAIster do not advance xmin. Recheck the retained
        // ref and checkout under the handoff lock, without contacting a host.
        if (ws?.workspace.ownershipKind === "legacy_path" && preview.preservedSnapshotRef) {
          const current = await resolveLocalReturnSeed(
            ctx.predecessor.id,
            ws.workspace,
            ws.workspace.parentRepoPath,
          );

          if (!current.seedReady || current.verifiedSeedSha !== preview.verifiedSeedSha ||
            current.preservedSnapshotRef !== preview.preservedSnapshotRef) {
            throw new MaisterError("CONFLICT", "Local correction seed changed during handoff. Review it again.", {
              details: { reason: "return_preview_changed" },
            });
          }
        }
      },
    },
  });

  log.info(
    {
      taskId: preview.taskId,
      projectId: preview.projectId,
      predecessorRunId: preview.runId,
      successorIntentId: result.receipt.intentId,
      actorUserId: principal.userId,
      feedbackCount: feedbackIds.length,
      reopenedCompletedTask: preview.reopenRequired,
      outcome: result.kind,
    },
    "return-for-corrections handoff completed",
  );

  return result;
}

/**
 * ADR-255 / ADR-256 (P8/T42 / DAC-09): load the bounded, disclosure-verified
 * return-for-corrections context block for successor session prompt assembly
 * without mutating `tasks.prompt`.
 */
export async function loadApprovedReturnForCorrectionsPromptBlock(
  db: Db,
  run: Pick<
    Run,
    | "id"
    | "projectId"
    | "taskLaunchIntentId"
    | "createdByUserId"
    | "executionWitness"
  >,
): Promise<string | null> {
  const handoff = run.executionWitness?.predecessorHandoff;

  if (handoff?.kind !== "return_for_corrections") {
    return null;
  }

  const [intent] = run.taskLaunchIntentId
    ? await db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, run.taskLaunchIntentId))
    : [];
  const returnContext =
    intent?.settingsSnapshot.version === 2
      ? intent.settingsSnapshot.returnContext
      : undefined;

  if (!returnContext || returnContext.predecessorRunId !== handoff.predecessorRunId || !run.projectId) {
    throw new MaisterError("PRECONDITION", "Verified correction context is unavailable", {
      details: { reason: "return_context_missing" },
    });
  }
  const projectId = run.projectId;

  // Re-verify predecessor knowledge disclosure before injecting into prompt.
  const actorUserId = intent?.actorUserId ?? run.createdByUserId ?? null;

  if (!actorUserId) {
    throw new MaisterError(
      "UNAUTHORIZED",
      "Return-for-corrections successor requires a verified actor for predecessor disclosure",
      { details: { reason: "return_actor_missing" } },
    );
  }

  const priorResult = await db.transaction(async (tx) => {
    if (!(await lockProjectWriteGrant(tx, projectId, actorUserId, [
      "editTask", "launchRun", "readRepoFiles",
    ]))) throw new MaisterError("UNAUTHORIZED", "Correction context access was revoked");

    await authorizeRunKnowledgeDisclosure(
      tx, { kind: "user", userId: actorUserId }, returnContext.predecessorRunId,
    );
    if (returnContext.priorResultRevision === null && returnContext.priorResultSha256 === null)
      return null;
    const [retained] = returnContext.priorResultRevision
      ? await tx.select({
          value: runResults.value, validity: runResults.validity,
          revision: runResults.revision, schemaSha256: runResults.schemaSha256,
        }).from(runResults).where(and(
          eq(runResults.runId, returnContext.predecessorRunId),
          eq(runResults.revision, returnContext.priorResultRevision),
        )).for("share")
      : [];

    if (!retained || retained.validity !== "valid" || computeRetainedResultDigest({
      runId: returnContext.predecessorRunId,
      revision: retained.revision,
      schemaSha256: retained.schemaSha256,
      value: retained.value,
    }) !== returnContext.priorResultSha256) {
      log.warn({ runId: run.id, predecessorRunId: returnContext.predecessorRunId },
        "[FIX:DAC-09] retained result no longer matches the accepted correction");
      throw new MaisterError("CONFLICT", "The reviewed predecessor result changed or is unavailable", {
        details: { reason: "retained_result_changed" },
      });
    }

    return retained;
  });
  const priorSummary =
    priorResult?.validity === "valid" &&
    priorResult.value &&
    typeof priorResult.value === "object" &&
    !Array.isArray(priorResult.value) &&
    typeof (priorResult.value as Record<string, unknown>).summary === "string"
      ? String((priorResult.value as Record<string, unknown>).summary)
      : null;

  const lines: string[] = [
    "## Return for Corrections (Untrusted Reviewer Feedback)",
    `Predecessor Run: ${returnContext.predecessorRunId}`,
    `Starting seed: ${returnContext.seedKind}${returnContext.verifiedSeedSha ? ` (${returnContext.verifiedSeedSha.slice(0, 12)})` : ""}`,
  ];

  if (priorSummary) {
    lines.push(`Prior attempt summary: ${truncateUtf8(priorSummary, 1024)}`);
  }
  if (returnContext.formattedFeedback.trim().length > 0) {
    lines.push("", returnContext.formattedFeedback.trim());
  } else if (returnContext.instructions.trim().length > 0) {
    lines.push("", `Reviewer instructions:\n${returnContext.instructions.trim()}`);
  }

  lines.push(
    "",
    "Verify every finding independently against the current checkout before editing, apply the minimal correction, and run relevant verification checks.",
  );

  log.info(
    {
      runId: run.id,
      predecessorRunId: returnContext.predecessorRunId,
      seedKind: returnContext.seedKind,
      feedbackCount: returnContext.feedbackReferences.length,
    },
    "return-for-corrections prompt context verified and assembled",
  );

  return lines.join("\n");
}
