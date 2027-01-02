import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { DomainEventActor } from "@/lib/domain-events/outbox";
import type { InteractiveTaskLaunchPrincipal } from "./admission-types";
import type { TokenTaskLaunchPrincipal } from "./launch-token";

import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import pino from "pino";

import { launchRefusal } from "@/lib/tasks/launch-refusal";
import { assertInteractiveTaskLaunchPrincipal } from "./admission-types";
import { assertTaskLaunchUserAuthority } from "./launch-authority";
import {
  assertTokenTaskLaunchPrincipal,
  assertTaskLaunchRecoveryTokenAuthority,
  taskLaunchTokenActorUserId,
} from "./launch-token";
import {
  lockTaskLaunchProject,
  lockTaskLaunchReservation,
} from "./launch-locks";
import { emitTaskLaunchChanged } from "./launch-events";
import {
  taskLaunchHostSelection,
  taskLaunchSettingsDigest,
} from "./launch-receipt";

import {
  executionAssignments,
  projects,
  runPublications,
  runs,
  tasks,
  taskLaunchIntents,
  workspaces,
} from "@/lib/db/schema";
import {
  matchesPublicationPullRequest,
  normalizePublicationOrigin,
} from "../../../runtime/workspace-publication";
import {
  assertContinuationBranchAllowed,
  branchContinuationReferenceDigests,
  buildAndVerifyBranchContinuationWitness,
  type BranchContinuationWitnessV1,
} from "@/lib/workbench-git/branch-continuation";
import { requireLocalProjectPath } from "@/lib/project-source";
import {
  getRemotePushUrls,
  getRemoteUrl,
  remoteBranchHead,
} from "@/lib/worktree";
import { retryDigest } from "@/lib/agents/retry-digest";
import {
  loadFlowScheduledRequestSource,
  loadAgentBudgetRestartRequest,
} from "@/lib/agents/scheduled-request-lineage";
import { scheduledRequestSnapshotSchema } from "@/lib/agents/scheduled-request";
import { deriveEvaluationParticipationFromSource } from "@/lib/evaluations/membership";
import { isSettledRunStatus } from "@/lib/runs/run-status-sets";
import { findHostRestartRecovery } from "@/lib/runs/host-restart-recovery";
import { MaisterError } from "@/lib/errors";

const identifier = z.string().min(1).max(256);
const log = pino({
  name: "task-launch-continuation",
  level: process.env.LOG_LEVEL ?? "info",
});
const evaluationSourceSchema = z
  .object({
    studyId: identifier,
    recipeId: identifier.nullable(),
    replicateGroup: z.string().nullable(),
    sourceRemoved: z.boolean(),
  })
  .strict();

export const taskLaunchRelaunchSourceSchema = z
  .object({
    version: z.literal(1),
    runId: identifier,
    projectId: identifier,
    taskId: identifier,
    flowId: identifier.nullable(),
    flowRevisionId: identifier.nullable(),
    packageInstallId: identifier.nullable(),
    agentId: identifier.nullable(),
    scheduledRequestSnapshot: scheduledRequestSnapshotSchema.nullable(),
    evaluation: evaluationSourceSchema.nullable(),
  })
  .strict();
export type TaskLaunchRelaunchSource = z.infer<
  typeof taskLaunchRelaunchSourceSchema
>;
type RelaunchSourceSelector = Readonly<{
  sourceRunId: string;
  projectId: string;
  taskId: string;
}>;

async function scopedRelaunchSource(
  db: Db,
  input: RelaunchSourceSelector,
): Promise<typeof runs.$inferSelect> {
  const [source] = await db
    .select()
    .from(runs)
    .where(eq(runs.id, input.sourceRunId));

  if (
    !source ||
    source.projectId !== input.projectId ||
    source.taskId !== input.taskId ||
    (source.runKind !== "flow" &&
      (source.runKind !== "agent" ||
        source.agentKind === "operational" ||
        !source.agentId))
  ) {
    throw launchRefusal("launch_source_unavailable", "PRECONDITION");
  }

  return source;
}

async function snapshotRelaunchSource(
  db: Db,
  source: typeof runs.$inferSelect,
): Promise<TaskLaunchRelaunchSource> {
  if (!source.taskId || !source.projectId)
    throw launchRefusal("launch_source_unavailable", "PRECONDITION");
  const selector = {
    sourceRunId: source.id,
    projectId: source.projectId,
    taskId: source.taskId,
  };
  const agentRequest =
    source.runKind === "agent" && source.agentId
      ? await loadAgentBudgetRestartRequest(db, {
          ...selector,
          agentId: source.agentId,
        })
      : null;
  const scheduled =
    source.runKind === "flow"
      ? await loadFlowScheduledRequestSource(db, selector)
      : agentRequest && source.agentId
        ? { snapshot: agentRequest, agentId: source.agentId }
        : null;
  const evaluation = await deriveEvaluationParticipationFromSource(db, {
    sourceRunId: source.id,
    taskId: source.taskId,
  });
  const [origin] = source.taskLaunchIntentId
    ? await db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, source.taskLaunchIntentId))
    : [];
  const result = taskLaunchRelaunchSourceSchema.safeParse({
    version: 1,
    runId: source.id,
    projectId: source.projectId,
    taskId: source.taskId,
    flowId: source.flowId,
    flowRevisionId: source.flowRevisionId,
    packageInstallId: origin?.settingsSnapshot.packageInstallId ?? null,
    agentId: source.agentId,
    scheduledRequestSnapshot: scheduled?.snapshot ?? null,
    // Labels and ordinals are derived allocation/presentation, not source identity.
    evaluation: evaluation
      ? {
          studyId: evaluation.studyId,
          recipeId: evaluation.recipeId,
          replicateGroup: evaluation.replicateGroup,
          sourceRemoved: evaluation.sourceRemoved,
        }
      : null,
  });

  if (!result.success)
    throw launchRefusal("launch_source_snapshot_incomplete", "PRECONDITION");

  return result.data;
}

/** Ordinary successors cannot borrow a still-active run's launch authority. */
export async function captureTaskLaunchRelaunchSource(
  db: Db,
  input: RelaunchSourceSelector,
): Promise<TaskLaunchRelaunchSource> {
  const source = await scopedRelaunchSource(db, input);

  if (!isSettledRunStatus(source.status))
    throw launchRefusal("launch_source_status_invalid", "PRECONDITION");

  return snapshotRelaunchSource(db, source);
}

/** The separate server-side concurrent authority must be established by the caller. */
export async function captureConcurrentTaskLaunchRelaunchSource(
  db: Db,
  input: RelaunchSourceSelector,
): Promise<TaskLaunchRelaunchSource> {
  return snapshotRelaunchSource(db, await scopedRelaunchSource(db, input));
}

export async function assertTaskLaunchRelaunchSource(
  db: Db,
  accepted: TaskLaunchRelaunchSource,
): Promise<void> {
  const current = await snapshotRelaunchSource(
    db,
    await scopedRelaunchSource(db, {
      sourceRunId: accepted.runId,
      projectId: accepted.projectId,
      taskId: accepted.taskId,
    }),
  );

  if (retryDigest(current) !== retryDigest(accepted))
    throw launchRefusal("launch_source_changed", "PRECONDITION");
}

const recoveryAuthority = Symbol("task launch continuation authority");

export type TaskLaunchRecoveryAuthority = Readonly<{
  [recoveryAuthority]: true;
  actor: DomainEventActor;
  assert: (db: Db, projectId: string) => Promise<void>;
}>;

export function interactiveTaskLaunchRecoveryAuthority(
  principal: InteractiveTaskLaunchPrincipal,
): TaskLaunchRecoveryAuthority {
  assertInteractiveTaskLaunchPrincipal(principal);

  return {
    [recoveryAuthority]: true,
    actor: { type: "user", id: principal.userId },
    assert: (db, projectId) =>
      assertTaskLaunchUserAuthority(db, projectId, principal.userId, [
        "recoverRun",
      ]),
  };
}

export function tokenTaskLaunchRecoveryAuthority(
  principal: TokenTaskLaunchPrincipal,
): TaskLaunchRecoveryAuthority {
  assertTokenTaskLaunchPrincipal(principal);
  const ownerId = taskLaunchTokenActorUserId(principal.origin);

  return {
    [recoveryAuthority]: true,
    actor: ownerId
      ? { type: "user", id: ownerId }
      : principal.origin.agentId
        ? { type: "agent", id: principal.origin.agentId }
        : { type: "system", id: null },
    assert: (db, projectId) =>
      assertTaskLaunchRecoveryTokenAuthority(db, principal, projectId),
  };
}

export function hostRestartTaskLaunchRecoveryAuthority(
  runId: string,
  assignmentId: string,
): TaskLaunchRecoveryAuthority {
  return {
    [recoveryAuthority]: true,
    actor: { type: "system", id: null },
    assert: async (db, projectId) => {
      await lockTaskLaunchProject(db, projectId);
      const witness = await findHostRestartRecovery(db, {
        runId,
        assignmentId,
      });

      if (witness?.projectId !== projectId)
        throw launchRefusal("launch_recovery_conflict");
    },
  };
}

export type PreparedTaskLaunchRecovery =
  | Readonly<{ kind: "conflict" | "unresumable" }>
  | Readonly<{ kind: "prepared"; apply: () => Promise<void> }>;

/** Caller holds the scheduler lock. Publish only together with the successful same-run recovery CAS. */
export async function prepareTaskLaunchRecovery(
  db: Db,
  runId: string,
  authority: TaskLaunchRecoveryAuthority | undefined,
  fromStatus: "Crashed" | "Failed" = "Crashed",
): Promise<PreparedTaskLaunchRecovery | null> {
  const [navigation] = await db
    .select({
      intentId: runs.taskLaunchIntentId,
      taskId: runs.taskId,
      projectId: runs.projectId,
    })
    .from(runs)
    .where(eq(runs.id, runId));

  if (!navigation?.intentId) return null;
  if (!authority || authority[recoveryAuthority] !== true) {
    throw new MaisterError(
      "UNAUTHORIZED",
      "Current authenticated recovery authority is required",
      { details: { reason: "launch_recovery_authority_required" } },
    );
  }
  if (!navigation.taskId || !navigation.projectId)
    return { kind: "unresumable" };
  await lockTaskLaunchProject(db, navigation.projectId);
  await authority.assert(db, navigation.projectId);
  await lockTaskLaunchReservation(db, navigation.taskId);
  // Canonical lock order: projects -> lockTaskLaunchReservation -> workspaces -> runs.
  await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.runId, runId))
    .orderBy(asc(workspaces.id))
    .for("update");
  const [run] = await db
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for("update");

  await db
    .select({ id: executionAssignments.id })
    .from(executionAssignments)
    .where(eq(executionAssignments.runId, runId))
    .orderBy(asc(executionAssignments.id))
    .for("update");
  const [intent] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, navigation.intentId))
    .for("update");

  await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(eq(tasks.id, navigation.taskId))
    .for("update");
  if (!run || run.status !== fromStatus) return null;
  if (run.runKind === "agent" && run.executionRole === "primary") {
    log.warn(
      { runId: run.id, taskId: run.taskId, fromStatus },
      "refusing Flow same-run recovery for primary agent run",
    );

    return { kind: "unresumable" };
  }
  if (
    !intent ||
    intent.runId !== run.id ||
    intent.originalRunId !== run.id ||
    intent.taskId !== run.taskId ||
    intent.projectId !== run.projectId ||
    run.taskLaunchIntentId !== intent.id
  )
    return { kind: "unresumable" };
  const [reserved] = await db
    .select({ id: taskLaunchIntents.id })
    .from(taskLaunchIntents)
    .where(
      and(
        eq(taskLaunchIntents.taskId, intent.taskId),
        ne(taskLaunchIntents.id, intent.id),
        eq(taskLaunchIntents.reservationLane, "ordinary"),
        inArray(taskLaunchIntents.state, [
          "queued",
          "preparing",
          "run_bound",
          "held",
        ]),
      ),
    )
    .limit(1);
  const [legacyOwner] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.taskId, intent.taskId),
        ne(runs.id, run.id),
        isNull(runs.taskLaunchIntentId),
        inArray(runs.runKind, ["flow", "agent"]),
        sql`${runs.agentKind} IS DISTINCT FROM 'operational'`,
        inArray(runs.status, [
          "Pending",
          "Running",
          "NeedsInput",
          "NeedsInputIdle",
          "HumanWorking",
          "WaitingOnChildren",
          "Waiting",
        ]),
      ),
    )
    .limit(1);

  if (reserved || legacyOwner) return { kind: "conflict" };
  const witness = intent.dispatchReceipt;

  if (
    intent.state !== "settled" ||
    intent.terminalOutcome !== fromStatus ||
    !intent.dispatchCommittedAt ||
    !witness ||
    witness.runId !== run.id ||
    witness.inputDigest !== intent.inputDigest ||
    witness.settingsDigest !== intent.settingsDigest ||
    intent.inputSnapshot.version !== 2 ||
    intent.settingsSnapshot.version !== 2 ||
    retryDigest(intent.inputSnapshot) !== intent.inputDigest ||
    taskLaunchSettingsDigest(
      intent.settingsSnapshot,
      taskLaunchHostSelection(intent),
    ) !== intent.settingsDigest ||
    run.taskAdmissionSnapshot?.version !== 2 ||
    run.taskAdmissionSnapshot.intentId !== intent.id ||
    run.taskAdmissionSnapshot.basis !== intent.basis.kind
  )
    return { kind: "unresumable" };

  return {
    kind: "prepared",
    apply: async () => {
      const [reacquired] = await db
        .update(taskLaunchIntents)
        .set({
          state: "run_bound",
          stateVersion: intent.stateVersion + 1,
          terminalOutcome: null,
          reason: null,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(taskLaunchIntents.id, intent.id),
            eq(taskLaunchIntents.state, "settled"),
            eq(taskLaunchIntents.stateVersion, intent.stateVersion),
          ),
        )
        .returning();

      if (!reacquired) throw launchRefusal("launch_worker_fenced");
      await emitTaskLaunchChanged(db, reacquired, authority.actor);
      log.info(
        {
          runId,
          intentId: intent.id,
          basis: intent.basis.kind,
          stateVersion: reacquired.stateVersion,
          firstDispatchAssignmentId: witness.assignmentId,
          firstDispatchEpoch: witness.assignmentEpoch,
        },
        "[FIX:LA08] same-run recovery reacquired its task reservation",
      );
    },
  };
}

export type CaptureBranchContinuationWitnessInput = Readonly<{
  projectId: string;
  predecessorRunId: string;
  localBranch: string | null;
  localDetached: boolean;
  logicalRunId: string;
  targetBranch: string;
  expectedTargetCommit?: string | null;
  observedRemoteHead?: string | null;
  observedRepositoryIdentity?: string | null;
}>;

/**
 * ADR-257 (P9 / T44 / XRB-01): build and verify a four-ref cross-run branch
 * continuation witness from attributable predecessor publication evidence.
 *
 * Prior publication is identity only, never authorization to write; protected
 * base/main/target branches and unattributable legacy publications are refused.
 */
export async function captureBranchContinuationWitness(
  db: Db,
  input: CaptureBranchContinuationWitnessInput,
): Promise<BranchContinuationWitnessV1> {
  const [[predecessorRun], [predecessorWorkspace], [project]] =
    await Promise.all([
      db.select().from(runs).where(eq(runs.id, input.predecessorRunId)),
      db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, input.predecessorRunId)),
      db.select().from(projects).where(eq(projects.id, input.projectId)),
    ]);

  if (!predecessorRun || !predecessorWorkspace || !project) {
    throw new MaisterError(
      "PRECONDITION",
      "Predecessor run, workspace, or project is unavailable for branch continuation",
      { details: { reason: "predecessor_unavailable" } },
    );
  }

  if (
    predecessorRun.projectId !== project.id ||
    predecessorWorkspace.projectId !== project.id
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Predecessor publication does not belong to the target project",
      { details: { reason: "repository_identity_mismatch" } },
    );
  }

  const [latestPub] = await db
    .select()
    .from(runPublications)
    .where(
      and(
        eq(runPublications.projectId, project.id),
        eq(runPublications.runId, predecessorRun.id),
        eq(runPublications.phase, "observed"),
      ),
    )
    .orderBy(desc(runPublications.generation))
    .limit(1);

  // The supervisor's approved source is the publication destination. A local
  // project served by that host may have no upstream, or a different one.
  const addressed = predecessorWorkspace.ownershipKind === "host_owned";
  const localRepoPath = addressed
    ? null
    : predecessorWorkspace.parentRepoPath ??
      (project.sourceKind === "local" && project.repoPath
        ? requireLocalProjectPath(project.repoPath, "tasks/launch-continuation")
        : null);
  const locator = project.repoUrl ?? (addressed ? project.repoPath : null);
  let canonicalRepoIdentity = locator ? normalizePublicationOrigin(locator) : null;
  const localPushUrls = localRepoPath
    ? await getRemotePushUrls({
        projectRepoPath: localRepoPath,
        name: "origin",
      }).catch(() => [])
    : [];
  const localFetchUrl = localRepoPath
    ? await getRemoteUrl({
        projectRepoPath: localRepoPath,
        name: "origin",
      }).catch(() => null)
    : null;

  if (!canonicalRepoIdentity && localFetchUrl) {
    canonicalRepoIdentity = normalizePublicationOrigin(localFetchUrl);
  }
  if (!addressed && !canonicalRepoIdentity && input.observedRepositoryIdentity) {
    canonicalRepoIdentity = normalizePublicationOrigin(
      input.observedRepositoryIdentity,
    );
  }
  if (!addressed && !canonicalRepoIdentity && latestPub?.repoIdentity) {
    canonicalRepoIdentity = latestPub.repoIdentity;
  }

  if (!canonicalRepoIdentity) {
    throw new MaisterError(
      "PRECONDITION",
      "Cannot verify canonical repository identity for existing-branch continuation",
      { details: { reason: "repository_identity_mismatch" } },
    );
  }

  if (localRepoPath) {
    const normalizedLocalPushes = localPushUrls.map((url) =>
      normalizePublicationOrigin(url),
    );

    if (
      normalizedLocalPushes.length !== 1 ||
      normalizedLocalPushes[0] !== canonicalRepoIdentity ||
      !localFetchUrl ||
      normalizePublicationOrigin(localFetchUrl) !== canonicalRepoIdentity
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "Origin fetch and push URLs must match the project repository",
        { details: { reason: "repository_identity_mismatch" } },
      );
    }
  }

  if (input.observedRepositoryIdentity) {
    const normalizedObserved =
      normalizePublicationOrigin(input.observedRepositoryIdentity) ??
      input.observedRepositoryIdentity;
    if (normalizedObserved !== canonicalRepoIdentity) {
      throw new MaisterError(
        "PRECONDITION",
        "Observed repository identity does not match the project repository",
        { details: { reason: "repository_identity_mismatch" } },
      );
    }
  }

  if (
    latestPub?.repoIdentity &&
    latestPub.repoIdentity !== canonicalRepoIdentity
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Predecessor publication receipt belongs to a different repository",
      { details: { reason: "repository_identity_mismatch" } },
    );
  }

  const priorReceiptRepo =
    predecessorWorkspace.branchDelivery?.continuationReceipt
      ?.canonicalRepository ??
    predecessorWorkspace.branchDelivery?.continuationWitness?.predecessor
      .repositoryIdentity ??
    null;

  if (priorReceiptRepo && priorReceiptRepo !== canonicalRepoIdentity) {
    throw new MaisterError(
      "PRECONDITION",
      "Predecessor continuation receipt repository identity does not match",
      { details: { reason: "repository_identity_mismatch" } },
    );
  }

  // Verify attributable publication evidence: either an observed `run_publications`
  // generation row or a complete `workspaces.published_*` triple paired with an
  // attributable commit SHA (never an unverified legacy branch or bare PR URL).
  const hasWorkspacePublication = Boolean(
    predecessorWorkspace.publishedBranch &&
      predecessorWorkspace.publishedRemote &&
      predecessorWorkspace.publishedAt,
  );

  if (!latestPub && !hasWorkspacePublication) {
    throw new MaisterError(
      "PRECONDITION",
      "Predecessor run has no attributable publication receipt for existing-branch continuation",
      { details: { reason: "prior_publication_unattributable" } },
    );
  }

  const publishedRemote =
    latestPub?.remoteName ?? predecessorWorkspace.publishedRemote ?? "";
  const publishedBranch =
    latestPub?.headRef.replace(/^refs\/heads\//, "") ??
    predecessorWorkspace.publishedBranch ??
    "";
  const publishedAt = (
    latestPub?.observedAt ??
    latestPub?.createdAt ??
    predecessorWorkspace.publishedAt
  )?.toISOString();

  if (publishedRemote !== "origin" || !publishedBranch || !publishedAt) {
    throw new MaisterError(
      "PRECONDITION",
      "Predecessor publication must target the approved origin remote with a recorded publication timestamp",
      { details: { reason: "prior_publication_unattributable" } },
    );
  }

  const protectedBranches = [
    project.mainBranch,
    predecessorWorkspace.baseBranch,
    predecessorWorkspace.targetBranch,
    input.targetBranch,
  ];
  assertContinuationBranchAllowed(publishedBranch, protectedBranches);
  // The live checkout or a later archive can contain someone else's update.
  // Compare the remote against immutable evidence from the publication itself.
  let attributableSha: string | null = null;
  let publicationReceiptKind:
    | "workspace_published"
    | "run_publication_generation" = "workspace_published";
  let publicationGeneration: number | null = null;

  const priorReceipt = predecessorWorkspace.branchDelivery?.continuationReceipt;
  if (latestPub) {
    if (latestPub.observedHead && latestPub.observedHead !== latestPub.sourceHead)
      throw new MaisterError("CONFLICT", "Publication observation does not match its source commit", {
        details: { reason: "prior_head_changed" },
      });
    attributableSha = latestPub.observedHead ?? latestPub.sourceHead;
    publicationReceiptKind = "run_publication_generation";
    publicationGeneration = latestPub.generation;
  } else {
    const source = predecessorWorkspace.branchDelivery?.publishedSource;
    if (
      source &&
      (source.repositoryDigest !== retryDigest(canonicalRepoIdentity) ||
        source.remote !== publishedRemote ||
        source.branch !== publishedBranch)
    )
      throw new MaisterError(
        "PRECONDITION",
        "The recorded publication belongs to another repository or branch",
        { details: { reason: "repository_identity_mismatch" } },
      );

    if (
      priorReceipt?.state === "verified" &&
      priorReceipt.remote === publishedRemote &&
      priorReceipt.remoteBranch === publishedBranch &&
      priorReceipt.observedHead === priorReceipt.expectedNewHead
    ) {
      attributableSha = priorReceipt.observedHead;
    } else if (source) {
      attributableSha = source.head;
    }
    if (
      attributableSha &&
      predecessorWorkspace.promotionState === "done" &&
      predecessorRun.promotedHeadSha &&
      attributableSha !== predecessorRun.promotedHeadSha
    )
      throw new MaisterError(
        "CONFLICT",
        "The recorded publication no longer matches the promoted Run",
        { details: { reason: "prior_head_changed" } },
      );
  }

  if (!attributableSha) {
    throw new MaisterError(
      "PRECONDITION",
      "Older publication lacks verifiable commit attribution; start a fresh branch instead",
      { details: { reason: "prior_publication_unattributable" } },
    );
  }

  // Verify live remote head matches attributable prior SHA.
  const liveRemoteHead =
    input.observedRemoteHead !== undefined
      ? input.observedRemoteHead
      : localRepoPath
        ? await remoteBranchHead({
            projectRepoPath: localRepoPath,
            remote: publishedRemote,
            branch: publishedBranch,
          })
        : null;

  if (!liveRemoteHead) {
    throw new MaisterError(
      "CONFLICT",
      `Published remote branch ${publishedRemote}/${publishedBranch} no longer exists`,
      { details: { reason: "target_ref_missing" } },
    );
  }

  if (liveRemoteHead.toLowerCase() !== attributableSha.toLowerCase()) {
    throw new MaisterError(
      "CONFLICT",
      `Published remote branch ${publishedRemote}/${publishedBranch} moved past the attributable predecessor head`,
      {
        details: {
          reason: "prior_head_changed",
          expectedPriorHead: attributableSha.toLowerCase(),
          observedRemoteHead: liveRemoteHead.toLowerCase(),
        },
      },
    );
  }

  // Freeze optional open PR identity.
  let prIdentity: BranchContinuationWitnessV1["predecessor"]["pr"] = null;
  const verifiedPr = priorReceipt?.state === "verified" ? priorReceipt : null;
  const prUrl = latestPub?.prUrl ?? verifiedPr?.confirmedPrUrl ?? predecessorWorkspace.prUrl ?? null;
  const prNumber = latestPub?.prNumber ?? verifiedPr?.confirmedPrNumber ?? predecessorWorkspace.prNumber ?? null;

  if (prUrl !== null || prNumber !== null) {
    if (
      predecessorWorkspace.prState === "merged" ||
      predecessorWorkspace.prState === "closed"
    ) {
      throw new MaisterError(
        "CONFLICT",
        `Original pull request is already ${predecessorWorkspace.prState} and cannot receive continuation updates`,
        {
          details: {
            reason: "pr_not_open",
            prState: predecessorWorkspace.prState,
          },
        },
      );
    }
    // Local Git transports identify the bare repository by path. Validate the
    // provider URL and number there, and also match the origin for network Git.
    const provider = canonicalRepoIdentity.startsWith("file:")
      ? prUrl?.match(/^https:\/\/(.+)\/(?:pulls?|-\/merge_requests)\/[1-9][0-9]*$/u)?.[1]
      : canonicalRepoIdentity;
    if (
      !prUrl ||
      !prNumber ||
      !provider ||
      !matchesPublicationPullRequest(provider, prUrl, prNumber) ||
      (predecessorWorkspace.prUrl && predecessorWorkspace.prUrl !== prUrl) ||
      (predecessorWorkspace.prNumber && predecessorWorkspace.prNumber !== prNumber)
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "Predecessor pull request identity is incomplete or inconsistent",
        { details: { reason: "pr_identity_mismatch" } },
      );
    }
    const prBaseBranch =
      latestPub?.baseRef.replace(/^refs\/heads\//, "") ??
      predecessorWorkspace.targetBranch ??
      input.targetBranch;

    prIdentity = {
      url: prUrl,
      number: prNumber,
      baseBranch: prBaseBranch,
      headBranch: publishedBranch,
    };
  }

  const expectedTargetCommit = input.expectedTargetCommit !== undefined
    ? input.expectedTargetCommit
    : localRepoPath
      ? await remoteBranchHead({
          projectRepoPath: localRepoPath,
          remote: "origin",
          branch: input.targetBranch,
        })
      : null;

  if (!expectedTargetCommit) {
    throw new MaisterError(
      "PRECONDITION",
      "Verify the integration target on the publication remote before continuing the branch",
      { details: { reason: "target_ref_missing" } },
    );
  }

  const witness = buildAndVerifyBranchContinuationWitness({
    preparationRemote: publishedRemote,
    preparationBranch: publishedBranch,
    preparationCommitSha: attributableSha.toLowerCase(),
    localBranch: input.localDetached ? null : input.localBranch,
    localDetached: input.localDetached,
    logicalRunId: input.logicalRunId,
    publishedRemote,
    publishedBranch,
    expectedPriorHead: attributableSha.toLowerCase(),
    targetRemote: "origin",
    targetBranch: input.targetBranch,
    expectedTargetCommit: expectedTargetCommit.toLowerCase(),
    protectedBranches,
    predecessor: {
      runId: predecessorRun.id,
      workspaceId: predecessorWorkspace.id,
      publicationReceiptKind,
      publicationGeneration,
      repositoryIdentity: canonicalRepoIdentity,
      publishedAt,
      pr: prIdentity,
    },
  });

  log.debug(
    {
      projectId: project.id,
      predecessorRunId: predecessorRun.id,
      ...branchContinuationReferenceDigests(witness),
      localDetached: witness.local.detached,
      hasPr: witness.predecessor.pr !== null,
    },
    "verified cross-run branch continuation reference digests",
  );

  return witness;
}
