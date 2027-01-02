import "server-only";

import { prepareTaskAgentFiles, type TaskAgentFiles } from "./launch-agent-files";
import { asLocalOperationalBaseline } from "@/lib/agents/operational-baseline";
import { requireLocalProjectPath } from "@/lib/project-source";
import { MaisterError } from "@/lib/errors";

import type { Db } from "@/lib/execution-host/db";
import type { AgentLaunchRuntime } from "@/lib/agents/launch-types";
import type { TaskAdmissionSnapshot } from "./qualification-types";
import type {
  TaskLaunchClaim,
  TaskLaunchAgentClaim,
} from "./launch-dispatch-claim";
import type { TaskLaunchSettingsV2Snapshot } from "./launch-types";
import type { Run } from "@/lib/db/schema";
import type { OperationalResourceKind } from "@/lib/run-results/operational-types";

import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { resolveAgentLaunchRuntime } from "@/lib/agents/launch-runtime";
import { taskLaunchAllowsTaskStatus } from "./launch-task-status";
import { explicitLaunchPlacement } from "./launch-placement-policy";
import {
  lockedTaskLaunchClaim,
  assertTaskLaunchAgentClaim,
} from "./launch-dispatch-claim";
import { assertTaskLaunchDispatchAuthority } from "./launch-dispatch-authority";
import { loadTaskSemanticInput } from "./launch-input";
import { launchRefusal, taskLaunchSelectedConfiguration } from "@/lib/tasks/launch-refusal";
import {
  storedTaskAgentLaunchTrigger,
  assertTaskAgentSharedRootCurrent,
  assertTaskAgentParentCheckout,
  agentTaskLaunchMetadataTokens,
  resolveTaskLaunchAutomaticEvidenceCommit,
  resolveTaskLaunchBase,
} from "./launch-agent-resolution";
import { pinnedTaskAgentDefinition } from "./launch-agent-definition";
import {
  armedAutomaticTaskLaunchBasis,
  automaticTaskLaunchBasis,
} from "./launch-automatic";
import { isManualTriageHold } from "./manual-launch-hold";
import {
  lockTaskLaunchProject,
  lockTaskLaunchReservation,
  lockTaskLaunchBoundRun,
} from "./launch-locks";
import { emitTaskLaunchChanged } from "./launch-events";
import {
  assertTaskLaunchRelaunchSource,
  captureTaskLaunchRelaunchSource,
} from "./launch-continuation";
import { evaluateAttachmentTaskEligibility } from "./execution-target";

import { recordTaskAgentTriggerRunBound } from "@/lib/agents/task-trigger-reservation";
import {
  taskLaunchIntents,
  tasks,
  projects,
  workspaces,
  runs,
  executionAssignments,
  hitlRequests,
} from "@/lib/db/schema";
import { resolveAgentConfig } from "@/lib/agents/config";
import { retryDigest } from "@/lib/agents/retry-digest";
import { countOpenBlockingClarifications } from "@/lib/tasks/clarification-gate";
import { getOpenRelationBlockers } from "@/lib/social/relations";
import {
  assertBaseCommitReachable,
  remoteBranchHead,
  resolveBaseCommit,
} from "@/lib/worktree";
import { assertValidBranchContinuationWitness } from "@/lib/workbench-git/branch-continuation";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { runtimeRoot } from "@/lib/runtime-root";
import { verifyOperationalIntegrity } from "@/lib/agents/operational-integrity";
import { findSharedTreeWorkspace } from "@/lib/runs/shared-tree";

const agentExecutionAuthority = Symbol("accepted task agent execution");
const log = pino({
  name: "task-launch-agent-execution",
  level: process.env.LOG_LEVEL ?? "info",
});

type AgentSettings = Extract<TaskLaunchSettingsV2Snapshot, { kind: "agent" }>;
type Intent = typeof taskLaunchIntents.$inferSelect;

export type AcceptedTaskAgentLaunchExecution = Readonly<{
  [agentExecutionAuthority]: true;
  claim: TaskLaunchAgentClaim;
  intent: Intent;
  settings: AgentSettings;
  runtime: AgentLaunchRuntime;
  configuration: Record<string, unknown>;
  admission: Readonly<{
    snapshot: TaskAdmissionSnapshot;
    apply: (tx: Db) => Promise<TaskAdmissionSnapshot>;
  }>;
  assertCurrent: (db: Db) => Promise<void>;
  beginBinding: (tx: Db) => Promise<void>;
  bindRun: (tx: Db) => Promise<void>;
}>;

export function assertAcceptedTaskAgentLaunchExecution(
  execution: AcceptedTaskAgentLaunchExecution,
): void {
  if (execution?.[agentExecutionAuthority] !== true)
    throw launchRefusal("launch_worker_fenced");
}

/** The resource is the actual owned cwd; none uses runtimeRoot only as a non-Git ownership namespace. */
export async function taskAgentPreparationWorkspace(
  db: Db,
  run: Pick<Run, "id" | "taskLaunchIntentId" | "projectId">,
): Promise<{
  cwd: string;
  repoPath: string;
  projectSlug: string;
  resourceKind: OperationalResourceKind;
}> {
  const [intent] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, run.taskLaunchIntentId ?? ""));
  const settings = intent?.settingsSnapshot;
  const identity = intent?.preparationIdentity;
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, run.projectId ?? ""));

  if (
    !intent ||
    intent.originalRunId !== run.id ||
    !project ||
    settings?.version !== 2 ||
    settings.kind !== "agent" ||
    !settings.agentSnapshot ||
    identity?.version !== 2
  )
    throw launchRefusal("launch_agent_snapshot_incomplete", "PRECONDITION");
  if (settings.workspace === "none")
    return {
      cwd: identity.worktreePath,
      repoPath: runtimeRoot(),
      projectSlug: project.slug,
      resourceKind: "plain_directory",
    };
  if (settings.workspace === "repo_read")
    return {
      cwd: identity.worktreePath,
      repoPath: identity.parentRepoPath ?? requireLocalProjectPath(project.repoPath, "tasks/launch-agent-execution"),
      projectSlug: project.slug,
      resourceKind: settings.agentSnapshot.workspaceRef
        ? "ephemeral_checkout"
        : "shared_repository",
    };
  const shared = settings.agentSnapshot.sharedRoot
    ? await findSharedTreeWorkspace(
        db,
        settings.agentSnapshot.sharedRoot.rootRunId,
      )
    : null;
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(
      shared ? eq(workspaces.id, shared.id) : eq(workspaces.runId, run.id),
    );

  if (
    !workspace?.parentRepoPath ||
    workspace.removedAt ||
    workspace.worktreePath !== identity.worktreePath ||
    (settings.agentSnapshot.sharedRoot &&
      (!shared ||
        workspace.baseCommit !== settings.agentSnapshot.sharedRoot.baseCommit ||
        workspace.branch !== settings.agentSnapshot.sharedRoot.branch))
  )
    throw launchRefusal("launch_workspace_changed", "PRECONDITION");

  return {
    cwd: workspace.worktreePath,
    repoPath: workspace.parentRepoPath,
    projectSlug: project.slug,
    resourceKind: "worktree",
  };
}

/** Current kill switches and config/runner identities are checked without replacing accepted settings. */
export async function assertFrozenTaskAgentCurrent(
  db: Db,
  intent: Intent,
  agentFiles?: TaskAgentFiles,
): Promise<void> {
  const settings = intent.settingsSnapshot;

  if (
    settings.version !== 2 ||
    settings.kind !== "agent" ||
    !settings.agentSnapshot ||
    intent.inputSnapshot.version !== 2
  )
    throw launchRefusal("launch_agent_snapshot_incomplete", "PRECONDITION");
  if (settings.relaunchSource) {
    if (intent.sourceRunId !== settings.relaunchSource.runId)
      throw launchRefusal("launch_source_snapshot_incomplete", "PRECONDITION");
    if (intent.reservationLane === "ordinary")
      await captureTaskLaunchRelaunchSource(db, {
        sourceRunId: settings.relaunchSource.runId,
        projectId: intent.projectId,
        taskId: intent.taskId,
      });
    await assertTaskLaunchRelaunchSource(db, settings.relaunchSource);
  } else if (intent.sourceRunId)
    throw launchRefusal("launch_source_snapshot_incomplete", "PRECONDITION");
  await assertTaskLaunchDispatchAuthority(db, intent);
  await assertTaskAgentSharedRootCurrent(db, settings, intent.runId);
  const { task, snapshot } = await loadTaskSemanticInput(
    db,
    intent.projectId,
    intent.taskId,
  );

  if (
    retryDigest({
      ...snapshot,
      target: intent.inputSnapshot.target,
      deliveryTarget: intent.inputSnapshot.deliveryTarget,
    }) !== intent.inputDigest
  )
    throw launchRefusal("launch_input_changed");
  if (
    retryDigest(taskLaunchSelectedConfiguration(task)) !==
    settings.taskSettingsDigest
  )
    throw launchRefusal("launch_settings_changed");
  const acceptedSelection = settings.agentSnapshot.selection;
  const selectedHost = acceptedSelection.executionHostId ?? intent.requestedExecutionHostId;
  const placement = explicitLaunchPlacement({
    placement: acceptedSelection.placement, executionHostId: selectedHost ?? undefined,
  });

  if (
    intent.executionWitness?.role === "primary" &&
    intent.executionWitness.targetKind === "agent"
  ) {
    if (
      !intent.executionWitness.attachmentId ||
      task.assignedAgentLinkId !== intent.executionWitness.attachmentId ||
      task.targetRevision !== intent.executionWitness.targetRevision
    ) {
      throw launchRefusal("assignment_changed", "CONFLICT");
    }
    const eligibility = await evaluateAttachmentTaskEligibility(db, {
      projectId: intent.projectId,
      linkId: intent.executionWitness.attachmentId,
      agentFiles,
      requireOptIn: true,
      runnerOverrideId: settings.agentSnapshot.selection.runnerId ?? undefined,
      placementPolicy: placement,
    });

    if (!eligibility.eligible) {
      throw new MaisterError(
        "PRECONDITION",
        "Assigned project agent is no longer eligible for task execution",
        {
          details: {
            reason: "target_ineligible",
            blockers: eligibility.blockers,
          },
        },
      );
    }
  }
  if (task.queuePaused) throw launchRefusal("queue_paused", "PRECONDITION");
  if (isManualTriageHold(task))
    throw launchRefusal("launch_task_held", "PRECONDITION");
  if (!taskLaunchAllowsTaskStatus(intent, task.status))
    throw launchRefusal("launch_task_terminal", "PRECONDITION");
  if (await countOpenBlockingClarifications(task.id, db))
    throw launchRefusal("clarification_pending", "PRECONDITION");
  if ((await getOpenRelationBlockers([task.id], db)).get(task.id)?.length)
    throw launchRefusal("blocked", "PRECONDITION");
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, intent.projectId));

  if (!project || settings.sessions.length !== 1)
    throw launchRefusal("launch_agent_snapshot_incomplete", "PRECONDITION");
  const metadata = await agentTaskLaunchMetadataTokens(db, task, project, {
    agentId: settings.agentId,
    placement,
    ...(acceptedSelection.runnerId
      ? { runnerId: acceptedSelection.runnerId }
      : {}),
    ...(acceptedSelection.workspace
      ? { workspace: acceptedSelection.workspace }
      : {}),
    ...(settings.relaunchSource
      ? { relaunchOfRunId: settings.relaunchSource.runId }
      : {}),
  }, agentFiles);

  const legacyMatch = intent.executionWitness === null &&
    metadata.legacy !== null && metadata.legacy === settings.agentSnapshot.metadataDigest;

  if (metadata.current !== settings.agentSnapshot.metadataDigest && !legacyMatch)
    throw launchRefusal("launch_settings_changed");
  if (intent.basis.kind === "automatic") {
    const readBasis = settings.serverExecution
      ? automaticTaskLaunchBasis
      : armedAutomaticTaskLaunchBasis;
    const current = await readBasis(
      db,
      task,
      settings,
      intent.basis.evidenceSha,
      agentFiles,
    );
    const { origin: _origin, ...accepted } = intent.basis;

    if (retryDigest(current) !== retryDigest(accepted))
      throw launchRefusal("qualification_stale", "PRECONDITION");
  }
}

/** Repository-less agents do not acquire a synthetic Git identity. */
export async function assertFrozenTaskAgentRepository(
  db: Db,
  intent: Intent,
): Promise<void> {
  const settings = intent.settingsSnapshot;

  if (
    settings.version !== 2 ||
    settings.kind !== "agent" ||
    !settings.agentSnapshot
  )
    throw launchRefusal("launch_agent_snapshot_incomplete", "PRECONDITION");
  await pinnedTaskAgentDefinition(db, {
    agentId: settings.agentId,
    ...settings.agentSnapshot,
  });
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, intent.projectId));

  if (!project) throw launchRefusal("launch_task_missing", "PRECONDITION");
  const preservedRef =
    intent.executionWitness?.predecessorHandoff?.kind ===
      "return_for_corrections" ||
    intent.executionWitness?.predecessorHandoff?.kind === "question_new_attempt"
      ? intent.executionWitness.predecessorHandoff.preservedSnapshotRef
      : null;
  if (intent.preparationIdentity?.version === 4) {
    const hostId = intent.preparationIdentity.executionHostId;
    await assertTaskAgentSharedRootCurrent(db, settings, intent.runId);
    if (settings.workspace !== "none") {
      if (!settings.baseCommit)
        throw launchRefusal("launch_agent_snapshot_incomplete", "PRECONDITION");
      const verified = await resolveTaskLaunchBase(
        db,
        project,
        settings,
        { baseCommit: settings.baseCommit },
        hostId,
        preservedRef,
        settings.returnContext?.branchContinuation ?? null,
      );
      if (verified.baseCommit !== settings.baseCommit)
        throw launchRefusal("launch_workspace_changed", "PRECONDITION");
    }
    if (intent.effectiveExecutionHostId !== null && hostId !== intent.effectiveExecutionHostId)
      throw launchRefusal("launch_workspace_changed", "PRECONDITION");
    if (
      intent.basis.kind === "automatic" &&
      (await resolveTaskLaunchAutomaticEvidenceCommit(
        db, project, intent.taskId, hostId,
      )) !== intent.basis.evidenceSha
    )
      throw launchRefusal("qualification_evidence_stale", "PRECONDITION");
    return;
  }
  const [bound] = intent.runId
    ? await db.select().from(runs).where(eq(runs.id, intent.runId))
    : [];
  const baseline = asLocalOperationalBaseline(
    bound?.operationalIntegrityBaseline,
  );

  if (bound && baseline && !intent.dispatchCommittedAt) {
    const descriptor = await taskAgentPreparationWorkspace(db, bound);

    if (baseline.owner?.cwd !== descriptor.cwd)
      throw launchRefusal("launch_workspace_changed", "PRECONDITION");
    const integrity = await verifyOperationalIntegrity(
      db,
      descriptor.cwd,
      baseline,
      [],
      { stage: "dispatch" },
    );

    if (integrity.verdict !== "clean")
      throw new MaisterError(
        "PRECONDITION",
        "Task launch requires a new decision",
        {
          details: {
            reason: "launch_agent_integrity_refused",
            integrityLimit: integrity.integrityLimit,
          },
        },
      );
  }
  if (settings.workspace !== "none") {
    if (!settings.baseCommit)
      throw launchRefusal("launch_agent_snapshot_incomplete", "PRECONDITION");
    const projectRepoPath = requireLocalProjectPath(
      project.repoPath,
      "tasks/launch-agent-execution",
    );
    const continuationWitness = settings.returnContext?.branchContinuation
      ? assertValidBranchContinuationWitness(
          settings.returnContext.branchContinuation,
        )
      : null;

    if (continuationWitness) {
      const liveHead = await remoteBranchHead({
        projectRepoPath,
        remote: continuationWitness.preparation.remote,
        branch: continuationWitness.published.branch,
      });

      if (
        !liveHead ||
        liveHead.toLowerCase() !==
          continuationWitness.preparation.commitSha.toLowerCase() ||
        continuationWitness.preparation.commitSha.toLowerCase() !==
          settings.baseCommit.toLowerCase()
      ) {
        log.error(
          {
            intentId: intent.id,
            publishedBranch: continuationWitness.published.branch,
            expectedBaseCommit: settings.baseCommit,
            observedRemoteHead: liveHead,
          },
          "branch continuation preparation ref changed or unavailable",
        );
        throw new MaisterError(
          "CONFLICT",
          "Approved existing-branch preparation head changed or is unavailable",
          {
            details: {
              reason: liveHead ? "prior_head_changed" : "target_ref_missing",
            },
          },
        );
      }
      log.info(
        {
          intentId: intent.id,
          witnessDigest: continuationWitness.witnessDigest,
          preparationRef: continuationWitness.preparation.ref,
          baseCommit: settings.baseCommit,
        },
        "verified cross-run branch continuation preparation seed",
      );
    } else if (preservedRef) {
      let resolvedRef: string;

      try {
        resolvedRef = await resolveBaseCommit({
          projectRepoPath,
          baseRef: preservedRef,
        });
      } catch {
        log.error(
          { intentId: intent.id, preservedRef },
          "preserved return seed ref unavailable",
        );
        throw new MaisterError(
          "PRECONDITION",
          "Preserved return seed ref is no longer available",
          { details: { reason: "seed_preservation_unavailable" } },
        );
      }
      if (resolvedRef.toLowerCase() !== settings.baseCommit.toLowerCase()) {
        log.error(
          {
            intentId: intent.id,
            preservedRef,
            expectedBaseCommit: settings.baseCommit,
            observedCommit: resolvedRef,
          },
          "preserved return seed ref mismatch",
        );
        throw new MaisterError(
          "PRECONDITION",
          "Preserved return seed ref no longer matches the accepted commit",
          { details: { reason: "seed_preservation_unavailable" } },
        );
      }
      log.info(
        { intentId: intent.id, preservedRef, baseCommit: settings.baseCommit },
        "verified preserved return seed",
      );
    } else {
      await assertBaseCommitReachable({
        projectRepoPath,
        baseRef: settings.baseBranch,
        baseCommit: settings.baseCommit,
        preferRemote: "origin",
      });
    }
    if (
      !baseline &&
      settings.workspace === "repo_read" &&
      !settings.agentSnapshot.workspaceRef
    )
      await assertTaskAgentParentCheckout(projectRepoPath, settings.baseCommit);
  }
  if (
    intent.basis.kind === "automatic" &&
    (await resolveTaskLaunchAutomaticEvidenceCommit(
      db,
      project,
      intent.taskId,
    )) !== intent.basis.evidenceSha
  ) {
    log.warn(
      {
        intentId: intent.id,
        taskId: intent.taskId,
        projectId: intent.projectId,
        expectedSha: intent.basis.evidenceSha,
      },
      "agent-launch-qualification-evidence-stale",
    );
    throw launchRefusal("qualification_evidence_stale", "PRECONDITION");
  }
}

/** The host row and current assignment witness replace path and inode proof for addressed agents. */
export async function assertBoundAddressedTaskAgentWorkspace(
  db: Db,
  intent: Intent,
  assignmentId: string,
): Promise<typeof workspaces.$inferSelect> {
  const identity = intent.preparationIdentity;
  const settings = intent.settingsSnapshot;
  if (
    identity?.version !== 4 ||
    identity.runId !== intent.runId ||
    (intent.effectiveExecutionHostId !== null && identity.executionHostId !== intent.effectiveExecutionHostId) ||
    settings.version !== 2 ||
    settings.kind !== "agent"
  )
    throw launchRefusal("launch_worker_fenced");

  const [row] = await db
    .select()
    .from(workspaces)
    .where(and(
      eq(workspaces.runId, identity.runId),
      eq(workspaces.projectId, intent.projectId),
      eq(workspaces.executionHostId, identity.executionHostId),
      eq(workspaces.ownershipKind, "host_owned"),
      isNull(workspaces.removedAt),
    ))
    .for("share");
  const [assignment] = await db
    .select()
    .from(executionAssignments)
    .where(and(
      eq(executionAssignments.id, assignmentId),
      eq(executionAssignments.runId, identity.runId),
      eq(executionAssignments.executionHostId, identity.executionHostId),
      eq(executionAssignments.state, "active"),
    ));
  const root = settings.agentSnapshot?.sharedRoot;
  if (
    !assignment ||
    assignment.addressedStopRequestedAt ||
    !row ||
    row.baseCommit !== identity.baseCommit ||
    (identity.branch !== null && row.branch !== identity.branch) ||
    row.rootWorkspaceId !== (root?.workspaceId ?? null)
  )
    throw launchRefusal("launch_workspace_changed", "PRECONDITION");
  await assertTaskAgentSharedRootCurrent(db, settings, intent.runId);
  return row;
}

/** The physical preparation owner validates the accepted source before freezing its first baseline. */
export async function assertTaskAgentPreparationSource(
  db: Db,
  run: Pick<Run, "id" | "projectId" | "taskId" | "taskLaunchIntentId">,
): Promise<void> {
  const [intent] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, run.taskLaunchIntentId ?? ""));

  if (
    !intent ||
    intent.runId !== run.id ||
    intent.originalRunId !== run.id ||
    intent.projectId !== run.projectId ||
    intent.taskId !== run.taskId
  )
    throw launchRefusal("launch_worker_fenced");
  await assertFrozenTaskAgentRepository(db, intent);
}

/** Only a durable current claim can construct the private allocator context. */
export async function acceptedTaskAgentLaunchExecution(
  db: Db,
  claim: TaskLaunchClaim,
): Promise<AcceptedTaskAgentLaunchExecution> {
  assertTaskLaunchAgentClaim(claim);
  const intent = await lockedTaskLaunchClaim(db, claim);

  const agentFiles = prepareTaskAgentFiles();
  await assertFrozenTaskAgentCurrent(db, intent, agentFiles.prepare);
  await assertFrozenTaskAgentRepository(db, intent);
  const settings = intent.settingsSnapshot;

  if (
    settings.version !== 2 ||
    settings.kind !== "agent" ||
    !settings.agentSnapshot
  )
    throw launchRefusal("launch_agent_snapshot_incomplete", "PRECONDITION");
  const currentRuntime = await resolveAgentLaunchRuntime({
    agentId: settings.agentId,
    projectId: intent.projectId,
    taskId: intent.taskId,
    workspace: settings.workspace,
    launchOverrideRunnerId: settings.sessions[0]?.runnerId,
    placement: settings.agentSnapshot.selection.placement ??
      (claim.identity.version === 4
        ? { kind: "pinned", executionHostId: claim.identity.executionHostId } : undefined),
    trigger: settings.serverExecution
      ? storedTaskAgentLaunchTrigger(settings.serverExecution)
      : { source: "manual" },
    db,
  });
  const resolutionTier = settings.sessions[0]?.runnerResolutionTier;

  if (!resolutionTier)
    throw launchRefusal("launch_agent_snapshot_incomplete", "PRECONDITION");
  const runtime: AgentLaunchRuntime = {
    ...currentRuntime,
    resolution: {
      ...currentRuntime.resolution,
      runnerResolutionTier: resolutionTier,
    },
    effective: await pinnedTaskAgentDefinition(db, {
      agentId: settings.agentId,
      ...settings.agentSnapshot,
    }),
    project: { ...currentRuntime.project, ...settings.agentSnapshot.project },
    link: {
      ...currentRuntime.link,
      branchBase: settings.agentSnapshot.branchBase,
    },
  };
  const configuration = resolveAgentConfig(
    runtime.effective.parsed.config,
    runtime.link.config ?? null,
  );

  if (
    retryDigest(configuration) !== settings.agentSnapshot.configurationDigest ||
    retryDigest(runtime.resolution.runnerSnapshot) !==
      settings.sessions[0].runnerConfigDigest
  )
    throw launchRefusal("launch_settings_changed");
  const basis = intent.basis;
  const snapshot: TaskAdmissionSnapshot = {
    version: 2,
    policyVersion: 2,
    mode:
      basis.kind === "manual"
        ? "manual"
        : basis.kind === "automatic"
          ? "required"
          : "execution_child",
    intentId: intent.id,
    basis: basis.kind,
    inputRevision: intent.inputRevision,
    qualificationId: basis.kind === "automatic" ? basis.qualificationId : null,
    qualificationRevision:
      basis.kind === "automatic" ? basis.qualificationRevision : null,
    evidenceTarget:
      basis.kind === "automatic" ? basis.evidenceTarget : settings.baseBranch,
    evidenceSha:
      basis.kind === "automatic" ? basis.evidenceSha : settings.baseCommit,
    parent: basis.kind === "execution_child" ? basis.parent : null,
  };
  const assertCurrent = async (connection: Db): Promise<void> => {
    await assertFrozenTaskAgentCurrent(
      connection,
      await lockedTaskLaunchClaim(connection, claim),
      agentFiles.recheck,
    );
  };

  return {
    [agentExecutionAuthority]: true,
    claim,
    intent,
    settings,
    runtime,
    configuration,
    admission: {
      snapshot,
      apply: async (tx) => {
        await assertCurrent(tx);

        return snapshot;
      },
    },
    assertCurrent,
    beginBinding: async (tx) => {
      await takeSchedulerLock(tx);
      await lockTaskLaunchProject(tx, intent.projectId);
      await lockTaskLaunchReservation(tx, intent.taskId);
      await lockTaskLaunchBoundRun(tx, intent.id);
      await lockedTaskLaunchClaim(tx, claim);
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, intent.taskId))
        .for("update");
      await assertCurrent(tx);
    },
    bindRun: async (tx) => {
      const current = await lockedTaskLaunchClaim(tx, claim);
      const [bound] = await tx
        .update(taskLaunchIntents)
        .set({
          state: "run_bound",
          stateVersion: current.stateVersion + 1,
          runId: claim.identity.runId,
          originalRunId: claim.identity.runId,
          preparationPhase: "run_bound",
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: sql`clock_timestamp()`,
        })
        .where(
          and(
            eq(taskLaunchIntents.id, current.id),
            eq(taskLaunchIntents.state, "preparing"),
          ),
        )
        .returning();

      if (!bound) throw launchRefusal("launch_worker_fenced");
      const handoff = bound.executionWitness?.predecessorHandoff;
      if (handoff?.kind === "question_new_attempt" && handoff.hitlRequestId) {
        await tx
          .update(hitlRequests)
          .set({
            successorRunId: claim.identity.runId,
            continuationOutcome: "queued",
            continuationReason: "new_attempt_bound",
          })
          .where(
            and(
              eq(hitlRequests.id, handoff.hitlRequestId),
              eq(hitlRequests.runId, handoff.predecessorRunId),
              eq(hitlRequests.kind, "agent_question"),
              isNotNull(hitlRequests.assignedQuestionVersion),
              isNull(hitlRequests.successorRunId),
            ),
          );
      }
      await recordTaskAgentTriggerRunBound(tx, bound, claim.identity.runId);
      await emitTaskLaunchChanged(tx, bound, { type: "system", id: null });
    },
  };
}
