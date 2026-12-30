import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { Run } from "@/lib/db/schema";
import type { InteractiveTaskLaunchPrincipal } from "./admission-types";
import type { PredecessorHandoffWitness } from "./execution-witness-types";
import type { TaskLaunchReturnContext } from "./launch-types";
import type { BranchContinuationWitnessV1 } from "@/lib/workbench-git/branch-continuation";

import { createHash } from "node:crypto";

import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { parseRetainedArchiveRef } from "../../../runtime/workspace-prepare";
import { resolveEffectiveProjectAgentProfile } from "@/lib/agents/project-instance-profile";
import { retryDigest } from "@/lib/agents/retry-digest";
import { requireProjectActionForUser } from "@/lib/authz";
import { authorizeRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import {
  agentProjectLinks,
  projects,
  reviewComments,
  runPublications,
  runResults,
  runs,
  taskComments,
  taskLaunchIntents,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { findActiveLocalHost, getHostById } from "@/lib/execution-host/hosts";
import {
  readAddressedWorkspacePublicationTarget,
  readAddressedWorkspaceStatus,
  resolveAddressedSnapshotRevision,
  resolveAddressedWorkspaceRevision,
} from "@/lib/execution-host/workspace-preparation";
import { requireLocalProjectPath } from "@/lib/project-source";
import {
  compareThreadReplies,
  compareThreadRoots,
} from "@/lib/review-comments/order";
import { REVIEW_FEEDBACK_SUMMARY_MAX_LENGTH } from "@/lib/review-comments/feedback-packet";
import {
  composeReworkPayload,
  type ComposeRootComment,
  type ComposeThread,
} from "@/lib/review-comments/serialize";
import { computeRetainedResultDigest } from "@/lib/run-results/retained-result-digest";
import {
  snapshotDeliveryObligation,
  type DeliveryObligation,
  type StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import { recordTaskActivity } from "@/lib/social/activity";
import { resolveBaseCommit, statusPorcelain } from "@/lib/worktree";
import { currentBranchName } from "@/lib/worktree/branches";
import { assertInteractiveTaskLaunchPrincipal } from "./admission-types";
import {
  loadTaskAgentAttachmentAdditionalMcpRefs,
  taskAgentAttachmentDigest,
} from "./agent-attachment-digest";
import { evaluateAttachmentTaskEligibility } from "./execution-target";
import { hostOwnedAttemptSeed } from "./host-owned-attempt-seed";
import {
  transferPredecessorTaskLaunchReservation,
  type TransferPredecessorTaskLaunchResult,
} from "./launch-handoff";
import {
  prepareInteractiveTaskLaunchHandoff,
  taskLaunchHandoffSettingsToken,
} from "./launch-intent";
import { taskLaunchReceipt } from "./launch-receipt";
import { findCompetingOrdinaryReservation } from "./primary-execution";
import { captureBranchContinuationWitness } from "./launch-continuation";

const log = pino({
  name: "task-return-for-corrections",
  level: process.env.LOG_LEVEL ?? "info",
});

const FORMATTED_FEEDBACK_MAX_BYTES = 16_384;
const MAX_FEEDBACK_IDS = 50;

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

export type ReturnFeedbackReference = Readonly<{
  id: string;
  kind: "review_comment" | "task_comment";
  updatedAt: string;
  contentSha256: string;
  excerpt: string;
  authorLabel: string;
}>;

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
    strategy: string;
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

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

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
      sql`CASE WHEN ${runs.executionRole} = 'primary' AND ${runs.primaryAttemptNumber} IS NOT NULL THEN 0 ELSE 1 END`,
      desc(runs.primaryAttemptNumber),
      desc(runs.startedAt),
      desc(runs.id),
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

  const repoPath =
    workspace?.ownershipKind === "host_owned" ? null : workspace?.parentRepoPath ??
    (project.sourceKind === "local" && project.repoPath
      ? requireLocalProjectPath(project.repoPath, "tasks/return-for-corrections")
      : null);

  const archive = workspace?.archivedBranch && parseRetainedArchiveRef(workspace.archivedBranch);
  if (
    workspace?.ownershipKind === "host_owned" &&
    workspace.removedAt &&
    workspace.preservationOutcome === "snapshot_created" &&
    archive &&
    archive.handle === workspace.executionWorkspaceId &&
    archive.generation === workspace.workspaceGeneration &&
    workspace.archivedBranch &&
    workspace.archivedCommit &&
    workspace.executionHostId
  ) {
    try {
      const host = await getHostById(args.db, workspace.executionHostId);

      if (host) {
        const transport = transportForExecutionHost(host);
        const resolved = await resolveAddressedSnapshotRevision(
          project.id,
          workspace.archivedBranch,
          workspace.archivedCommit,
          transport,
        );

        return {
          seedKind: "preserved_snapshot",
          seedReady: true,
          verifiedSeedSha: resolved.commit,
          preservedSnapshotRef: workspace.archivedBranch,
          blockers: [],
          hasDirtyWorktree: false,
        };
      }
    } catch (error) {
      log.warn(
        {
          runId: run.id,
          workspaceId: workspace.id,
          code: isMaisterError(error) ? error.code : undefined,
        },
        "host-owned archived rescue ref unavailable on owning host",
      );
    }
  }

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
      let headSha: string;
      let preservedSnapshotRef = workspace.branch ? `refs/heads/${workspace.branch}` : null;

      if (workspace.ownershipKind === "host_owned") {
        const status = await readAddressedWorkspaceStatus(args.db, workspace);

        const seed = hostOwnedAttemptSeed(workspace, status);

        headSha = seed.headSha;
        preservedSnapshotRef = seed.preservedSnapshotRef;

        // R09 / F20: For host-owned checkouts with an owning host, verify the
        // candidate commit is reachable on remote origin (via publishedBranch or
        // baseBranch) so preview never reports seedReady=true for an unpublished
        // commit that Stage C/D launch resolution cannot materialize.
        if (workspace.executionHostId) {
          const host = await getHostById(args.db, workspace.executionHostId);

          if (!host) return unavailable;
          const transport = transportForExecutionHost(host);
          const candidateRefs = [
            ...(workspace.publishedBranch
              ? [`refs/heads/${workspace.publishedBranch}`]
              : []),
            ...(workspace.archivedBranch ? [workspace.archivedBranch] : []),
            workspace.baseBranch ?? project.mainBranch ?? "main",
          ];
          let remoteVerifiedRef: string | null = null;

          for (const ref of [...new Set(candidateRefs)]) {
            try {
              const obs = await resolveAddressedWorkspaceRevision(
                project.id,
                ref,
                headSha,
                transport,
              );

              if (obs.pinnedCommit?.toLowerCase() === headSha.toLowerCase()) {
                remoteVerifiedRef = ref;
                break;
              }
            } catch {
              // Try next candidate remote ref.
            }
          }

          if (!remoteVerifiedRef) {
            return unavailable;
          }
          if (
            workspace.publishedBranch &&
            remoteVerifiedRef === `refs/heads/${workspace.publishedBranch}`
          ) {
            preservedSnapshotRef = remoteVerifiedRef;
          } else if (
            workspace.archivedBranch &&
            remoteVerifiedRef === workspace.archivedBranch
          ) {
            preservedSnapshotRef = remoteVerifiedRef;
          }
        }
      } else {
        if (!workspace.worktreePath || !workspace.branch) return unavailable;
        if ((await statusPorcelain({ worktreePath: workspace.worktreePath })).trim())
          return { ...unavailable, hasDirtyWorktree: true };
        headSha = await resolveBaseCommit({
          projectRepoPath: workspace.worktreePath,
          baseRef: "HEAD",
        });
        // S10: Verify checkout branch-tip custody matches workspace.branch so
        // preview cannot accept a detached or mismatched branch that launch refuses.
        const checkedOutBranch = await currentBranchName(workspace.worktreePath);

        if (checkedOutBranch !== workspace.branch) {
          return unavailable;
        }
        const branchTip = await resolveBaseCommit({
          projectRepoPath: repoPath ?? workspace.worktreePath,
          baseRef: `refs/heads/${workspace.branch}`,
        });

        if (branchTip.toLowerCase() !== headSha.toLowerCase()) {
          return unavailable;
        }
      }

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
        runId: run.id,
        workspaceId: workspace.id,
        reason: "seed_unpreserved",
        code: isMaisterError(error) ? error.code : "workspace_status_unavailable",
      }, "unable to verify return workspace cleanliness");
      return unavailable;
    }
  }

  if (observedMergedWithoutSha) {
    return {
      seedKind: "delivered_base",
      seedReady: false,
      verifiedSeedSha: null,
      preservedSnapshotRef: null,
      blockers: ["delivered_commit_unattributable"],
      hasDirtyWorktree: false,
    };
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
    } catch {
      // Optional target commit witness when host cannot resolve target branch.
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
  for (const action of ["editTask", "launchRun", "readRepoFiles"] as const) {
    await requireProjectActionForUser(principal.userId, projectId, action, db);
  }
  await db.transaction((tx) =>
    authorizeRunKnowledgeDisclosure(
      tx,
      { kind: "user", userId: principal.userId },
      runId,
    ),
  );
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

  const [run] = await db.select().from(runs).where(eq(runs.id, input.runId));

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

  await authorizeReturn(db, principal, run.projectId, run.id);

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

  if (run.agentId && link.agentId !== run.agentId) {
    throw new MaisterError(
      "CONFLICT",
      "Task was reassigned to a different agent; review and launch the new target separately",
      { details: { reason: "assignment_changed" } },
    );
  }

  const blockers: string[] = [];

  if (workspace?.promotionState === "claiming") {
    blockers.push("promotion_in_progress");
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

  // Authorized comment reads: review_comments on runId + task_comments on taskId.
  // Never fabricates a Flow review HITL.
  const [runReviewComments, taskCommentRows] = await Promise.all([
    db
      .select()
      .from(reviewComments)
      .where(eq(reviewComments.runId, run.id))
      .orderBy(asc(reviewComments.createdAt), asc(reviewComments.id)),
    db
      .select()
      .from(taskComments)
      .where(eq(taskComments.taskId, task.id))
      .orderBy(asc(taskComments.createdAt), asc(taskComments.id)),
  ]);

  const reviewById = new Map(runReviewComments.map((row) => [row.id, row]));
  const taskCommentById = new Map(taskCommentRows.map((row) => [row.id, row]));

  const availableComments: ReturnFeedbackReference[] = [
    ...runReviewComments.map((row) => {
      const updated = (row.updatedAt ?? row.createdAt).toISOString();

      return {
        id: row.id,
        kind: "review_comment" as const,
        updatedAt: updated,
        contentSha256: sha256Hex(
          JSON.stringify({
            id: row.id,
            body: row.body,
            status: row.status,
            filePath: row.filePath,
            side: row.side,
            line: row.line,
            updatedAt: updated,
          }),
        ),
        excerpt: row.body.slice(0, 200),
        authorLabel: row.authorLabel,
      };
    }),
    ...taskCommentRows.map((row) => {
      const created = row.createdAt.toISOString();

      return {
        id: row.id,
        kind: "task_comment" as const,
        updatedAt: created,
        contentSha256: sha256Hex(
          JSON.stringify({
            id: row.id,
            body: row.body,
            actorType: row.actorType,
            createdAt: created,
          }),
        ),
        excerpt: row.body.slice(0, 200),
        authorLabel: row.actorType === "user" ? "Member" : row.actorType,
      };
    }),
  ];
  const availableById = new Map(availableComments.map((c) => [c.id, c]));

  const requestedIds = [...new Set(parsed.data.feedbackCommentIds ?? [])];
  const selectedReferences: ReturnFeedbackReference[] = [];

  for (const id of requestedIds) {
    const found = availableById.get(id);

    if (!found) {
      log.warn(
        { runId: run.id, taskId: task.id, commentId: id },
        "return preview referenced missing or unauthorized feedback comment",
      );
      throw new MaisterError(
        "CONFLICT",
        "Selected feedback comment is unavailable or changed",
        { details: { reason: "feedback_source_unavailable", commentId: id } },
      );
    }
    selectedReferences.push(found);
  }

  // Format selected review threads via existing composeReworkPayload + selected task comments.
  const selectedReviewSet = new Set(
    selectedReferences
      .filter((r) => r.kind === "review_comment")
      .map((r) => r.id),
  );
  const selectedThreads: ComposeThread[] = [];

  if (selectedReviewSet.size > 0) {
    const selectedRows = runReviewComments.filter((row) =>
      selectedReviewSet.has(row.id),
    );
    const repliesByParent = new Map<string, typeof runReviewComments>();

    for (const row of selectedRows) {
      if (row.parentId && selectedReviewSet.has(row.parentId)) {
        const list = repliesByParent.get(row.parentId) ?? [];

        list.push(row);
        repliesByParent.set(row.parentId, list);
      }
    }

    const roots = selectedRows
      .filter((row) => !row.parentId || !selectedReviewSet.has(row.parentId))
      .sort(compareThreadRoots);

    for (const root of roots) {
      selectedThreads.push({
        root: root as unknown as ComposeRootComment,
        replies: (repliesByParent.get(root.id) ?? []).sort(
          compareThreadReplies,
        ) as unknown as ComposeRootComment[],
      });
    }
  }

  const selectedTaskCommentText = selectedReferences
    .filter((r) => r.kind === "task_comment")
    .map((r) => {
      const row = taskCommentById.get(r.id);

      return row ? `- [comment:${row.id}] ${row.body}` : null;
    })
    .filter((line): line is string => line !== null);

  const instructions = (parsed.data.instructions ?? "").trim();
  const baseFormatted = composeReworkPayload(
    instructions,
    selectedThreads,
    [],
  );
  const combinedFeedback = [
    baseFormatted,
    selectedTaskCommentText.length > 0
      ? `### Selected task comments\n${selectedTaskCommentText.join("\n")}`
      : "",
  ]
    .filter((part) => part.trim().length > 0)
    .join("\n\n");
  const formattedFeedback = truncateUtf8(
    combinedFeedback,
    FORMATTED_FEEDBACK_MAX_BYTES,
  );

  const deliverySnapshot =
    run.deliveryPolicySnapshot &&
    typeof run.deliveryPolicySnapshot === "object" &&
    !Array.isArray(run.deliveryPolicySnapshot)
      ? (run.deliveryPolicySnapshot as Record<string, unknown>)
      : {};
  const launchDestination = {
    baseBranch:
      link.branchBase ?? task.baseBranch ?? project.mainBranch ?? "main",
    targetBranch:
      typeof deliverySnapshot.targetBranch === "string"
        ? deliverySnapshot.targetBranch
        : (task.targetBranch ?? project.mainBranch ?? "main"),
    strategy:
      typeof deliverySnapshot.strategy === "string"
        ? deliverySnapshot.strategy
        : "merge",
  };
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
        launchDestination.targetBranch;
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
  // F21: preserve dirty-worktree blockers even when continuing an existing branch!
  const effectiveSeedReady =
    branchContinuation !== null ? seed.hasDirtyWorktree === false : seed.seedReady;

  if (branchContinuation !== null && seed.hasDirtyWorktree === false) {
    const idx = blockers.indexOf("seed_unpreserved");

    if (idx !== -1) blockers.splice(idx, 1);
  }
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
  const destination = {
    baseBranch: launchDestination.baseBranch,
    targetBranch: handoffDeliveryPolicy?.targetBranch ?? launchDestination.targetBranch,
    strategy: handoffDeliveryPolicy?.strategy ?? launchDestination.strategy,
  };
  const handoffTargetBranch =
    obligation === "code_delivery" ? destination.targetBranch : undefined;

  const [additionalMcpRefs, effectiveProfile, settingsToken] =
    await Promise.all([
      loadTaskAgentAttachmentAdditionalMcpRefs(db, link.id),
      resolveEffectiveProjectAgentProfile(db, {
        projectId: project.id,
        agentId: link.agentId,
      }),
      taskLaunchHandoffSettingsToken(db, task.id, {
        agentId: link.agentId,
        relaunchOfRunId: run.id,
        ...(effectiveSeedSha ? { baseCommit: effectiveSeedSha } : {}),
        ...(handoffTargetBranch ? { targetBranch: handoffTargetBranch } : {}),
        ...(handoffDeliveryPolicy
          ? { deliveryPolicy: handoffDeliveryPolicy }
          : {}),
      }, branchContinuation),
    ]);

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
    deliveryObligation: obligation,
    destination,
    priorResultRevision: validResult?.revision ?? null,
    priorResultSha256,
    seedKind: seed.seedKind,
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
    deliveryObligation: obligation,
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

  if (!predecessorRow || !predecessorRow.projectId || !predecessorRow.taskId) {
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
    await authorizeReturn(db, principal, predecessorRow.projectId, input.runId);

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

    return {
      kind: "replayed",
      receipt: taskLaunchReceipt(existingIntent),
      predecessorRunId: predecessorRow.id,
      predecessorStatus: predecessorRow.status,
      predecessorSettledIntentId: null,
    };
  }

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
        // Re-verify no competing promotion claim landed between preview and lock.
        const [ws] = await tx
          .select({ promotionState: workspaces.promotionState })
          .from(workspaces)
          .where(eq(workspaces.runId, ctx.predecessor.id))
          .for("update");

        if (ws?.promotionState === "claiming") {
          throw new MaisterError(
            "CONFLICT",
            "Cannot return while promotion is in progress",
            { details: { reason: "promotion_in_progress" } },
          );
        }
      },
      afterSuccessorInsert: async (tx, { receipt }) => {
        await recordTaskActivity(tx, {
          taskId: preview.taskId,
          projectId: preview.projectId,
          actor: { type: "user", id: principal.userId },
          eventKind: "run_launched",
          payload: {
            cause: "return_for_corrections",
            predecessorRunId: preview.runId,
            successorIntentId: receipt.intentId,
            feedbackCount: feedbackIds.length,
            reopenedCompletedTask: preview.reopenRequired,
            seedKind: preview.seedKind,
          },
        });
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

  if (!returnContext) {
    return null;
  }

  // Re-verify predecessor knowledge disclosure before injecting into prompt.
  const actorUserId = intent?.actorUserId ?? run.createdByUserId ?? null;

  if (!actorUserId) {
    throw new MaisterError(
      "UNAUTHORIZED",
      "Return-for-corrections successor requires a verified actor for predecessor disclosure",
      { details: { reason: "return_actor_missing" } },
    );
  }

  try {
    await db.transaction((tx) =>
      authorizeRunKnowledgeDisclosure(
        tx,
        { kind: "user", userId: actorUserId },
        returnContext.predecessorRunId,
      ),
    );
  } catch (error) {
    log.error(
      {
        runId: run.id,
        predecessorRunId: returnContext.predecessorRunId,
        error: isMaisterError(error) ? error.code : "unknown",
      },
      "return-for-corrections predecessor disclosure refused during prompt assembly",
    );
    throw error;
  }

  const [priorResult] = returnContext.priorResultRevision
    ? await db
        .select({ value: runResults.value, validity: runResults.validity })
        .from(runResults)
        .where(
          and(
            eq(runResults.runId, returnContext.predecessorRunId),
            eq(runResults.revision, returnContext.priorResultRevision),
          ),
        )
    : [];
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
    lines.push(`Prior attempt summary: ${priorSummary}`);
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

  return truncateUtf8(lines.join("\n"), FORMATTED_FEEDBACK_MAX_BYTES + 2048);
}
