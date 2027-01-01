import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchExecutionWitness } from "./execution-witness-types";
import type {
  LaunchAcceptanceAuthority,
  PreparedTaskLaunch,
  VerifiedTaskLaunchSource,
} from "./launch-intent-authority";
import type { TaskIsolationWitness } from "./launch-isolation-capture";
import type { TaskLaunchRequest } from "./launch-schema";
import type { TaskLaunchServerSource } from "./launch-server-source";
import type {
  TaskLaunchReceipt,
  TaskLaunchSettingsV2Snapshot,
} from "./launch-types";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import { retryDigest } from "@/lib/agents/retry-digest";
import { recordTaskAgentTriggerIntentAccepted } from "@/lib/agents/task-trigger-reservation";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import {
  projects,
  runs,
  taskLaunchIntents,
  taskLaunchRequests,
  tasks,
} from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { taskIsolationCapture } from "@/lib/execution-host/operation-demand";
import { resolveTaskLaunchPlacement } from "@/lib/execution-host/project-preference";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import { AGENT_TASK_CONTRACT_SHA256 } from "@/lib/run-results/agent-task-schema";
import { requiresLaunchUnattended } from "@/lib/runs/execution-policy";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { assertAddressedScratchBaseVisible } from "@/lib/scratch-runs/project-git-visibility";
import { actorForUserId, recordTaskActivity } from "@/lib/social/activity";
import { getOpenRelationBlockers } from "@/lib/social/relations";
import { countOpenBlockingClarifications } from "@/lib/tasks/clarification-gate";
import { launchRefusal } from "@/lib/tasks/launch-refusal";
import { explicitTaskTargetChange } from "./execution-target";
import { assertAutomaticRequestKey } from "./launch-automatic";
import { captureTaskLaunchRelaunchSource } from "./launch-continuation";
import { emitTaskLaunchChanged } from "./launch-events";
import {
  assertLegacyTaskLaunchPlacement,
  assertProtectedFlowLaunchAuthority,
  launchAuthority,
  launchPreparation,
  needsAtomicSource,
  schedulerTaskLaunchAuthority,
  scopedTask,
  serverTaskLaunchAuthority,
  sessionTaskLaunchAuthority,
  sourceHandoffAuthority,
  tokenTaskLaunchAuthority,
} from "./launch-intent-authority";
import {
  acquireTaskLaunchKeyLock,
  assertAutomaticArmAvailable,
  assertNoOrdinaryReservationConflict,
  commitTaskLaunchReplay,
  replayTaskLaunch,
} from "./launch-intent-locks";
import { prepareTaskLaunchRequest } from "./launch-intent-prepare";
import {
  assertProtectedTaskLaunchPlacement,
  bindTaskLaunchSettingsBase,
  handoffPlacement,
  resolvePreparedSettingsForAuthority,
} from "./launch-intent-settings";
import { loadTaskSemanticInput } from "./launch-input";
import { lockTaskLaunchIsolationSettings } from "./launch-isolation";
import { lockedTaskIsolationWitness } from "./launch-isolation-capture";
import {
  lockTaskLaunchProject,
  lockTaskLaunchReservation,
} from "./launch-locks";
import {
  pendingLaunchEnvelope,
  placementToken,
} from "./launch-placement-policy";
import {
  taskLaunchReceipt,
  taskLaunchSettingsDigest,
} from "./launch-receipt";
import { launchRequestRole } from "./launch-role";
import {
  assertStoredTaskLaunchServerSource,
  isPrimaryFlowServerSourceKind,
} from "./launch-server-source";
import {
  assertLaunchSourceHostCurrent,
  launchRequiresRepositorySource,
} from "./launch-source-authority";
import {
  buildTaskLaunchExecutionWitness,
  projectFlowLaunchTarget,
  resolveAssignedTaskLaunchSelection,
} from "./launch-target-assignment";
import { storedTaskLaunchTokenPrincipal } from "./launch-token";

const log = pino({
  name: "task-launch-intent",
  level: process.env.LOG_LEVEL ?? "info",
});

async function validatePreparedLaunchGuards(
  tx: Db,
  prepared: PreparedTaskLaunch,
) {
  if (
    prepared[launchPreparation] !== true ||
    prepared.authority[launchAuthority] !== true
  ) {
    throw launchRefusal("launch_manual_authority_required", "PRECONDITION");
  }
  if (
    prepared.authority[sourceHandoffAuthority] &&
    !prepared.authority.serverSource &&
    !prepared.authority.predecessorHandoff
  ) {
    throw launchRefusal("launch_handoff_source_required", "PRECONDITION");
  }
  const { authority, request, projectId, resolved } = prepared;

  if (authority.serverSource) {
    await assertStoredTaskLaunchServerSource(
      tx,
      authority.serverSource.snapshot,
    );
  }
  if (resolved.flowPublicationRequired && !resolved.flowPublicationGrant) {
    throw launchRefusal("flow_publication_grant_required", "PRECONDITION");
  }
  if (
    (resolved.flowPublicationGrant || resolved.autonomousCompletionGrant) &&
    authority.principalKind !== "session_user"
  ) {
    throw launchRefusal("flow_publication_session_required", "PRECONDITION");
  }
  await authority.assert(tx, projectId, [
    "launchRun",
    ...(resolved.flowPublicationGrant ? ["promoteRun" as const] : []),
    ...(requiresLaunchUnattended(resolved.executionPolicy)
      ? ["launchUnattended" as const]
      : []),
    ...(request.flowRunnerDraft?.slots ? ["editSettings" as const] : []),
  ]);

  // Isolation takes the project share. Settings writers disarm tasks under that project lock.
  const isolationSettings = await lockTaskLaunchIsolationSettings(tx, projectId);

  if (request.relaunchOfRunId && authority.reservationLane === "ordinary") {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, request.relaunchOfRunId))
      .for("update");
    await captureTaskLaunchRelaunchSource(tx, {
      sourceRunId: request.relaunchOfRunId,
      projectId,
      taskId: request.taskId,
    });
  }

  return isolationSettings;
}

async function validateLockedTaskGates(
  tx: Db,
  locked: typeof tasks.$inferSelect,
  prepared: PreparedTaskLaunch,
): Promise<void> {
  const { authority, request, requestKey } = prepared;

  if (authority.reservationLane === "ordinary") {
    await assertNoOrdinaryReservationConflict(
      tx,
      locked.id,
      prepared.verifiedSource?.requestId,
    );
  }
  if (
    authority.principalKind === "system" &&
    authority.principalId === "scheduler" &&
    requestKey.startsWith("qualification:")
  ) {
    assertAutomaticRequestKey(locked, requestKey, authority.schedulerClaim);
  }
  if (
    (prepared.verifiedSource?.qualificationId &&
      locked.currentQualificationId !==
        prepared.verifiedSource.qualificationId) ||
    (prepared.verifiedSource?.attemptNumber !== undefined &&
      locked.attemptNumber !== prepared.verifiedSource.attemptNumber)
  ) {
    throw launchRefusal("qualification_stale", "PRECONDITION");
  }
  if (locked.revision !== request.expectedTaskRevision) {
    throw launchRefusal("launch_input_changed");
  }
  if (
    authority.basisKind === "automatic" &&
    authority.operation !== "retry" &&
    !authority.serverSource &&
    !prepared.verifiedSource
  ) {
    await assertAutomaticArmAvailable(tx, locked.id, authority.replacesIntentId);
  }
  if (
    authority.basisKind !== "manual" &&
    ["Done", "Abandoned"].includes(locked.status)
  ) {
    throw launchRefusal("target_terminal", "PRECONDITION");
  }
  if (locked.queuePaused) throw launchRefusal("queue_paused", "PRECONDITION");
  if ((await countOpenBlockingClarifications(locked.id, tx)) > 0) {
    throw launchRefusal("clarification_pending", "PRECONDITION");
  }
  if ((await getOpenRelationBlockers([locked.id], tx)).get(locked.id)?.length) {
    throw launchRefusal("blocked", "PRECONDITION");
  }
}

async function verifyPlacementAndSourceInTx(
  tx: Db,
  locked: typeof tasks.$inferSelect,
  beforeConfiguration: Awaited<ReturnType<typeof scopedTask>>,
  prepared: PreparedTaskLaunch,
): Promise<void> {
  const { authority, request, projectId, resolved } = prepared;

  if (!prepared.verifiedSource && authority.reservationLane === "ordinary") {
    await assertLegacyTaskLaunchPlacement(
      tx,
      beforeConfiguration.project,
      request.executionHostId,
    );
  }
  const placement = prepared.verifiedSource
    ? null
    : await resolveTaskLaunchPlacement(
        tx,
        beforeConfiguration.project,
        request.executionHostId,
        resolved.kind === "agent"
          ? resolved.agentSnapshot?.sharedRoot?.address?.hostId
          : undefined,
      );

  if (retryDigest(placement) !== retryDigest(prepared.placement)) {
    throw launchRefusal("launch_settings_changed");
  }
  if (
    prepared.verifiedSource &&
    prepared.verifiedSource.sourceRevision !==
      beforeConfiguration.project.executionHostSourceRevision.toString()
  ) {
    throw launchRefusal("launch_workspace_changed", "PRECONDITION");
  }
  if (!prepared.verifiedSource) return;

  if (needsAtomicSource(authority)) {
    const policy = await handoffPlacement(
      tx,
      beforeConfiguration.project,
      locked.id,
      request,
    );

    if (
      !policy ||
      placementToken(
        prepared.verifiedSource.metadataToken,
        beforeConfiguration.project,
        policy,
      ) !== request.expectedSettingsToken
    ) {
      throw launchRefusal("launch_settings_changed");
    }
  }
  await assertLaunchSourceHostCurrent(
    tx,
    projectId,
    prepared.verifiedSource.sourceHost,
    {
      requiresRepositorySource: launchRequiresRepositorySource(
        resolved.workspace,
        authority.basisKind,
        locked.qualificationMode,
      ),
    },
  );
  if (
    resolved.workspace !== "none" &&
    !resolved.agentSnapshot?.sharedRoot?.address
  ) {
    for (const baseBranch of new Set([
      resolved.baseBranch,
      resolved.targetBranch,
    ])) {
      await assertAddressedScratchBaseVisible({
        db: tx,
        projectId,
        viewerUserId: null,
        baseBranch,
      });
    }
  }
}

async function applyInlineFlowTaskConfigUpdate(
  tx: Db,
  locked: typeof tasks.$inferSelect,
  beforeConfiguration: Awaited<ReturnType<typeof scopedTask>>,
  prepared: PreparedTaskLaunch,
): Promise<typeof tasks.$inferSelect> {
  const { authority, request, resolved } = prepared;
  const { flowId: persistedFlowId, targetRevision: nextTargetRevision } =
    projectFlowLaunchTarget(
      locked,
      beforeConfiguration.project.mainBranch,
      request,
      resolved.flowId,
    );
  const configuration = {
    flowId: persistedFlowId,
    runnerId: request.runnerId ?? locked.runnerId,
    baseBranch: request.baseBranch ?? locked.baseBranch,
    targetBranch: request.targetBranch ?? locked.targetBranch,
  };
  const previousConfiguration = {
    flowId: locked.flowId,
    runnerId: locked.runnerId,
    baseBranch: locked.baseBranch,
    targetBranch: locked.targetBranch,
  };

  if (
    resolved.kind !== "flow" ||
    authority.serverSource ||
    authority.reservationLane !== "ordinary" ||
    retryDigest(configuration) === retryDigest(previousConfiguration)
  ) {
    return locked;
  }

  await authority.assert(tx, locked.projectId, ["launchRun", "editTask"]);
  const flowAssigned = persistedFlowId !== locked.flowId;
  const [launchTask] = await tx
    .update(tasks)
    .set({
      ...configuration,
      ...(flowAssigned ? explicitTaskTargetChange(locked, nextTargetRevision) : {}),
      revision: locked.revision + 1,
    })
    .where(eq(tasks.id, locked.id))
    .returning();

  if (flowAssigned && persistedFlowId !== null) {
    log.info(
      {
        projectId: locked.projectId,
        taskId: locked.id,
        previousTargetRevision: locked.targetRevision,
        nextTargetRevision,
        previousLaunchMode: locked.launchMode,
      },
      "[FIX:assignment] Inline Flow reassignment invalidated prior launch authorization",
    );
    await recordTaskActivity(tx, {
      taskId: locked.id,
      projectId: locked.projectId,
      actor:
        authority.actorUserId !== null
          ? actorForUserId(authority.actorUserId)
          : { type: "system", id: null },
      eventKind: "execution_target_changed",
      payload: {
        previousTarget: locked.flowId
          ? { kind: "flow", flowId: locked.flowId }
          : { kind: "unassigned" },
        nextTarget: { kind: "flow", flowId: persistedFlowId },
        previousTargetRevision: locked.targetRevision,
        nextTargetRevision,
        targetSource: "explicit",
        viaLegacyFlowId: true,
      },
    });
  }

  return launchTask;
}

async function verifyIsolationCaptureInTx(
  tx: Db,
  isolationSettings: Awaited<ReturnType<typeof lockTaskLaunchIsolationSettings>>,
  settings: TaskLaunchSettingsV2Snapshot,
  prepared: PreparedTaskLaunch,
): Promise<{
  optionalMirrorWitness: TaskIsolationWitness | null;
  intentIsolationCaptureVersion: number | null;
}> {
  const { authority, projectId } = prepared;
  const expectedIsolation = prepared.verifiedSource?.isolation;
  let capture: ReturnType<typeof taskIsolationCapture>;
  let optionalMirrorWitness: TaskIsolationWitness | null = null;
  let intentIsolationCaptureVersion: number | null =
    expectedIsolation?.version ?? null;

  if (prepared.verifiedSource) {
    capture = taskIsolationCapture(expectedIsolation?.version, settings);
    if (
      capture === null ||
      (!expectedIsolation &&
        (settings.isolationWorkspaceDecision !== undefined ||
          settings.sessions.some(
            ({ isolationDecision }) => isolationDecision !== undefined,
          )))
    ) {
      throw launchRefusal("launch_isolation_unavailable", "PRECONDITION");
    }
    const currentWitness = lockedTaskIsolationWitness(
      isolationSettings,
      capture ?? null,
    );

    if (
      retryDigest(currentWitness ?? null) !==
      retryDigest(expectedIsolation ?? null)
    ) {
      throw launchRefusal("launch_settings_changed");
    }
  } else if (isolationSettings.admissionState === "prepare") {
    if (
      settings.isolationWorkspaceDecision !== undefined ||
      settings.sessions.some(
        ({ isolationDecision }) => isolationDecision !== undefined,
      )
    ) {
      throw launchRefusal("launch_isolation_unavailable", "PRECONDITION");
    }
    capture = undefined;
  } else {
    // V1 task launch in active/drain: support only optional (required: false)
    // isolation decisions via a mirrored policy_version = 1 request envelope.
    capture = taskIsolationCapture(1, settings);
    if (
      !capture ||
      capture.slots.some(({ required }) => required) ||
      capture.workspace?.required
    ) {
      throw launchRefusal("launch_isolation_unavailable", "PRECONDITION");
    }
    const witness = lockedTaskIsolationWitness(isolationSettings, capture);

    if (!witness) throw launchRefusal("launch_settings_changed");
    optionalMirrorWitness = witness;
    intentIsolationCaptureVersion = witness.version;
  }

  if (
    capture?.slots.some(({ required }) => required) ||
    capture?.workspace?.required
  ) {
    if (
      authority.principalKind !== "session_user" ||
      authority.launchSource !== "api" ||
      !prepared.verifiedSource?.placement
    ) {
      throw launchRefusal("launch_isolation_unavailable", "PRECONDITION");
    }
    if (settings.kind === "flow") assertProtectedFlowLaunchAuthority(authority);
    await assertProtectedTaskLaunchPlacement(
      tx,
      projectId,
      settings,
      prepared.verifiedSource,
    );
  }

  return { optionalMirrorWitness, intentIsolationCaptureVersion };
}

function buildExecutionWitnessInTx(
  launchTask: typeof tasks.$inferSelect,
  settings: TaskLaunchSettingsV2Snapshot,
  lockedTarget: Awaited<ReturnType<typeof resolveAssignedTaskLaunchSelection>>,
  prepared: PreparedTaskLaunch,
): TaskLaunchExecutionWitness | null {
  const { authority, request } = prepared;

  // The 0552 reservation and all its descendants retain one immutable
  // null witness. It can never authorize a newly assigned primary agent.
  if (prepared.verifiedSource?.reservationFormat === "legacy") {
    if (
      lockedTarget.isAssignedPrimaryAgent ||
      request.expectedTargetRevision !== undefined
    ) {
      throw launchRefusal("assignment_changed");
    }

    return null;
  }
  if (settings.kind === "agent") {
    const attachmentId =
      lockedTarget.assignedLink?.id ?? settings.agentSnapshot?.linkId ?? null;
    const attachmentDigest = settings.agentSnapshot?.attachmentDigest ?? null;

    if (!attachmentId) return null;

    return buildTaskLaunchExecutionWitness({
      role: lockedTarget.isAssignedPrimaryAgent ? "primary" : "auxiliary",
      task: launchTask,
      targetKind: "agent",
      flowId: null,
      attachmentId,
      attachmentDigest,
      resultContractSha256: lockedTarget.isAssignedPrimaryAgent
        ? AGENT_TASK_CONTRACT_SHA256
        : null,
      predecessorRunId: request.relaunchOfRunId ?? null,
      predecessorHandoff: authority.predecessorHandoff ?? null,
    });
  }

  const serverSourceKind = authority.serverSource?.snapshot.kind ?? null;

  if (authority.helperAuxiliary || serverSourceKind === "agent_trigger") {
    return buildTaskLaunchExecutionWitness({
      role: "auxiliary",
      task: launchTask,
      targetKind: "flow",
      flowId: settings.flowId,
      attachmentId: null,
      attachmentDigest: null,
      resultContractSha256: null,
      predecessorRunId: request.relaunchOfRunId ?? null,
      predecessorHandoff: authority.predecessorHandoff ?? null,
    });
  }

  const allowsPrimaryFlowStamp =
    serverSourceKind === null ||
    isPrimaryFlowServerSourceKind(serverSourceKind);

  // Manual concurrent Flows own their distinct allocated attempt too (ADR-119).
  // The lane controls reservation exclusion, not execution identity.
  if (allowsPrimaryFlowStamp) {
    return buildTaskLaunchExecutionWitness({
      role: "primary",
      task: launchTask,
      targetKind: "flow",
      flowId: settings.flowId,
      attachmentId: null,
      attachmentDigest: null,
      resultContractSha256: null,
      predecessorRunId: request.relaunchOfRunId ?? null,
      predecessorHandoff: authority.predecessorHandoff ?? null,
    });
  }

  return null;
}

async function persistLaunchRequestEnvelopeInTx(
  tx: Db,
  intentId: string,
  locked: typeof tasks.$inferSelect,
  beforeConfiguration: Awaited<ReturnType<typeof scopedTask>>,
  settings: TaskLaunchSettingsV2Snapshot,
  executionWitness: TaskLaunchExecutionWitness | null,
  prepared: PreparedTaskLaunch,
  optionalMirrorWitness: TaskIsolationWitness | null,
): Promise<void> {
  const { authority, requestKey, request, payloadDigest, projectId, baseCommit } =
    prepared;
  const expectedIsolation = prepared.verifiedSource?.isolation;

  if (prepared.verifiedSource) {
    const witness = prepared.verifiedSource;

    await declareStageDPlacementWriter(tx);
    if (needsAtomicSource(authority)) {
      const policy = witness.placement;

      if (!policy) throw launchRefusal("launch_policy_requires_v2");
      const envelope = await pendingLaunchEnvelope(tx, policy, {
        id: intentId,
        projectId,
        taskId: locked.id,
        principalKind: authority.principalKind,
        principalId: authority.principalId,
        operation: authority.operation,
        requestKey,
        payloadDigest,
        reservationLane: authority.reservationLane,
        isolationCaptureVersion: witness.isolation?.version ?? null,
        executionWitness,
        requestWitness: {
          request,
          requestedRef:
            authority.returnContext?.branchContinuation?.published.branch ??
            settings.baseBranch,
          sourceRevision: witness.sourceRevision,
          preferenceRevision:
            beforeConfiguration.project.executionHostPreferenceRevision,
          metadataToken: witness.metadataToken,
          ...(witness.isolation ? { isolation: witness.isolation } : {}),
        },
      });
      const [created] = await tx
        .insert(taskLaunchRequests)
        .values(envelope)
        .onConflictDoNothing()
        .returning({ id: taskLaunchRequests.id });

      if (!created) throw launchRefusal("launch_request_key_conflict");
      log.debug(
        {
          projectId,
          intentId,
          taskId: locked.id,
          hostId: witness.sourceHost.hostId,
        },
        "handoff source verified",
      );
    }
    const [envelope] = await tx
      .update(taskLaunchRequests)
      .set({
        state: "accepted",
        stateVersion: witness.stateVersion + 1n,
        sourceWitness: {
          commit: baseCommit,
          sourceRevision: witness.sourceRevision,
          ...witness.sourceHost,
        },
      })
      .where(
        and(
          eq(taskLaunchRequests.id, witness.requestId),
          eq(taskLaunchRequests.policyVersion, 2),
          eq(taskLaunchRequests.stateVersion, witness.stateVersion),
          eq(taskLaunchRequests.state, "pending_source"),
          eq(taskLaunchRequests.payloadDigest, payloadDigest),
          sql`${taskLaunchRequests.requestWitness}->>'metadataToken' = ${witness.metadataToken}`,
          expectedIsolation
            ? and(
                eq(
                  taskLaunchRequests.isolationCaptureVersion,
                  expectedIsolation.version,
                ),
                sql`${taskLaunchRequests.requestWitness}->'isolation' = ${JSON.stringify(expectedIsolation)}::jsonb`,
              )
            : sql`${taskLaunchRequests.isolationCaptureVersion} IS NULL AND ${taskLaunchRequests.requestWitness}->'isolation' IS NULL`,
          sql`(${taskLaunchRequests.policyKind} = 'anyEligible' OR ${taskLaunchRequests.policyHostId} = ${witness.sourceHost.hostId})`,
          sql`${taskLaunchRequests.sourceDeadline} > statement_timestamp()`,
        ),
      )
      .returning({ executionWitness: taskLaunchRequests.executionWitness });

    if (!envelope) throw launchRefusal("launch_request_state_changed");
    if (retryDigest(envelope.executionWitness) !== retryDigest(executionWitness)) {
      throw launchRefusal("launch_settings_changed");
    }
  } else if (optionalMirrorWitness) {
    await tx.insert(taskLaunchRequests).values({
      id: intentId,
      projectId: locked.projectId,
      taskId: locked.id,
      principalKind: authority.principalKind,
      principalId: authority.principalId,
      operation: authority.operation,
      requestKey,
      payloadDigest,
      state: "accepted",
      reservationLane: authority.reservationLane,
      stateVersion: 1n,
      policyVersion: 1,
      policyKind: null,
      policyHostId: null,
      requestedAt: sql`clock_timestamp()`,
      isolationCaptureVersion: optionalMirrorWitness.version,
      requestWitness: { isolation: optionalMirrorWitness },
      executionWitness,
    });
  }
}

/** DB-only application; the caller may include old-request cancellation in this transaction. */
export async function commitPreparedTaskLaunch(
  db: Db,
  prepared: PreparedTaskLaunch,
): Promise<TaskLaunchReceipt> {
  assertUpgradeMaintenanceAllows("run_admission");
  const { authority, requestKey, projectId, request } = prepared;

  return db.transaction(async (tx) => {
    if (prepared.verifiedSource) await takeSchedulerLock(tx);
    await acquireTaskLaunchKeyLock(tx, authority, projectId, requestKey);
    // Acquire the final projects lock strength BEFORE lockTaskLaunchReservation.
    // V1 token launch audit (e.g. lockPublicProjectAuthority for launchRun)
    // requires FOR NO KEY UPDATE; taking it up front eliminates FOR SHARE ->
    // FOR NO KEY UPDATE lock-upgrade deadlocks.
    if (authority.principalKind === "project_token") {
      const [project] = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, projectId))
        .for("no key update");

      if (!project) throw launchRefusal("launch_task_missing", "PRECONDITION");
    } else {
      await lockTaskLaunchProject(tx, projectId);
    }
    await lockTaskLaunchReservation(tx, request.taskId);

    return applyPreparedTaskLaunch(tx, prepared);
  });
}

/** Caller owns scoped key and task reservation, then any predecessor run/assignment/intent rows. */
export async function applyPreparedTaskLaunch(
  tx: Db,
  prepared: PreparedTaskLaunch,
): Promise<TaskLaunchReceipt> {
  assertUpgradeMaintenanceAllows("run_admission");
  const isolationSettings = await validatePreparedLaunchGuards(tx, prepared);
  const {
    authority,
    requestKey,
    request,
    payloadDigest,
    projectId,
    resolved,
    baseCommit,
    placement,
  } = prepared;

  const [locked] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.id, request.taskId))
    .for("update");

  if (!locked || locked.projectId !== projectId) {
    throw launchRefusal("launch_task_missing", "PRECONDITION");
  }
  const existing = await replayTaskLaunch(
    tx,
    authority,
    locked.projectId,
    requestKey,
    payloadDigest,
  );

  if (existing) {
    await authority.recordSuccessAudit?.(tx, existing);

    return existing;
  }

  await validateLockedTaskGates(tx, locked, prepared);
  const beforeConfiguration = await scopedTask(tx, locked.id);

  await verifyPlacementAndSourceInTx(tx, locked, beforeConfiguration, prepared);

  const lockedTarget = await resolveAssignedTaskLaunchSelection(
    tx,
    locked,
    request,
    {
      helperAuxiliary: authority.helperAuxiliary,
      serverSource: authority.serverSource?.snapshot,
      reservationLane: authority.reservationLane,
      basisKind: authority.basisKind,
      placementPolicy: prepared.verifiedSource?.placement,
      agentFiles: prepared.recheckAgentFiles,
    },
  );

  if (
    lockedTarget.isAssignedPrimaryAgent !== prepared.isAssignedPrimaryAgent ||
    (lockedTarget.assignedLink?.id ?? null) !== prepared.assignedLinkId
  ) {
    throw launchRefusal("assignment_changed", "CONFLICT");
  }

  const currentResolution = await resolvePreparedSettingsForAuthority(
    tx,
    locked,
    beforeConfiguration.project,
    prepared.effectiveSelection,
    prepared,
  );

  if (currentResolution.resolutionToken !== prepared.metadataToken) {
    throw launchRefusal("launch_settings_changed");
  }
  if (
    resolved.kind === "flow" &&
    (!authority.serverSource ||
      authority.serverSource.snapshot.kind === "scheduled_task") &&
    locked.assignedAgentLinkId !== null
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Change the task execution target before launching a Flow",
      { details: { reason: "assignment_changed" } },
    );
  }

  const launchTask = await applyInlineFlowTaskConfigUpdate(
    tx,
    locked,
    beforeConfiguration,
    prepared,
  );
  const current = await scopedTask(tx, locked.id);
  const settings = {
    ...bindTaskLaunchSettingsBase(
      await resolvePreparedSettingsForAuthority(
        tx,
        launchTask,
        current.project,
        prepared.effectiveSelection,
        prepared,
      ),
      baseCommit,
    ),
    ...(prepared.resolved.flowAssets
      ? { flowAssets: prepared.resolved.flowAssets }
      : {}),
    capabilityBundles: prepared.resolved.capabilityBundles,
    acceptedTaskStatus: locked.status,
  };
  const {
    taskSettingsDigest: _oldTaskSettings,
    resolutionToken: _oldToken,
    ...beforeExecution
  } = resolved;
  const {
    taskSettingsDigest: _newTaskSettings,
    resolutionToken: _newToken,
    ...acceptedExecution
  } = settings;

  if (
    retryDigest({ ...beforeExecution, baseCommit }) !==
    retryDigest(acceptedExecution)
  ) {
    throw launchRefusal("launch_settings_changed");
  }

  const { optionalMirrorWitness, intentIsolationCaptureVersion } =
    await verifyIsolationCaptureInTx(tx, isolationSettings, settings, prepared);

  const { snapshot } = await loadTaskSemanticInput(
    tx,
    locked.projectId,
    locked.id,
  );
  const sizes = await tx.execute<{
    inputBytes: number;
    settingsBytes: number;
  }>(sql`SELECT
    octet_length(${JSON.stringify(snapshot)}::jsonb::text) AS "inputBytes",
    octet_length(${JSON.stringify(settings)}::jsonb::text) AS "settingsBytes"`);

  if (
    sizes.rows[0].inputBytes > 262_144 ||
    sizes.rows[0].settingsBytes > 131_072
  ) {
    throw launchRefusal("launch_input_limit", "CONFIG");
  }
  const basis = await authority.admit(
    tx,
    launchTask,
    settings,
    prepared.currentBaseCommit,
    prepared.recheckAgentFiles,
  );
  const executionWitness = buildExecutionWitnessInTx(
    launchTask,
    settings,
    lockedTarget,
    prepared,
  );
  const intentId = prepared.verifiedSource?.requestId ?? randomUUID();

  await persistLaunchRequestEnvelopeInTx(
    tx,
    intentId,
    locked,
    beforeConfiguration,
    settings,
    executionWitness,
    prepared,
    optionalMirrorWitness,
  );

  const settingsWithReturn = authority.returnContext
    ? { ...settings, returnContext: authority.returnContext }
    : settings;
  const [accepted] = await tx
    .insert(taskLaunchIntents)
    .values({
      id: intentId,
      projectId: locked.projectId,
      taskId: locked.id,
      principalKind: authority.principalKind,
      principalId: authority.principalId,
      actorUserId: authority.actorUserId,
      launchSource:
        basis.kind === "execution_child"
          ? "execution_child"
          : authority.launchSource,
      operation: authority.operation,
      reservationLane: authority.reservationLane,
      replacesIntentId: authority.replacesIntentId,
      sourceRunId: request.relaunchOfRunId ?? null,
      requestKey,
      payloadDigest,
      taskRevision: launchTask.revision,
      inputRevision: launchTask.qualificationInputRevision,
      inputDigest: retryDigest(snapshot),
      inputSnapshot: snapshot,
      isolationCaptureVersion: intentIsolationCaptureVersion,
      settingsDigest: taskLaunchSettingsDigest(
        settingsWithReturn,
        placement?.selection ?? null,
      ),
      settingsSnapshot: settingsWithReturn,
      executionWitness,
      agentLinkId:
        settings.kind === "agent"
          ? (lockedTarget.assignedLink?.id ??
            settings.agentSnapshot?.linkId ??
            null)
          : null,
      ...(placement
        ? {
            requestedExecutionHostId:
              placement.selection.requestedExecutionHostId,
            effectiveExecutionHostId:
              placement.selection.effectiveExecutionHostId,
            executionHostProvenance: placement.selection.provenance,
            executionHostEligibilityRevision:
              placement.selection.eligibilityRevision,
          }
        : {}),
      basis,
      ...(basis.kind === "automatic" && locked.launchArmedAt
        ? {
            acceptedAt: sql`greatest(clock_timestamp(), ${locked.launchArmedAt}::timestamptz)`,
          }
        : {}),
      dueAt: sql`clock_timestamp()`,
    })
    .returning();

  await recordTaskAgentTriggerIntentAccepted(tx, accepted);
  await emitTaskLaunchChanged(tx, accepted, authority.actor);
  log.info(
    {
      intentId: accepted.id,
      taskId: locked.id,
      principalKind: authority.principalKind,
      basis: accepted.basis.kind,
      taskRevision: accepted.taskRevision,
      inputRevision: accepted.inputRevision,
      inputDigest: accepted.inputDigest,
      settingsDigest: accepted.settingsDigest,
      triageStatus: locked.triageStatus,
    },
    "task-launch-accepted",
  );

  const receipt = taskLaunchReceipt(accepted);

  await authority.recordSuccessAudit?.(tx, receipt);

  return receipt;
}

export async function acceptTaskLaunch(
  db: Db,
  authority: LaunchAcceptanceAuthority,
  request: TaskLaunchRequest,
  requestKey: string,
): Promise<TaskLaunchReceipt> {
  if (authority[launchAuthority] !== true) {
    throw launchRefusal("launch_manual_authority_required", "PRECONDITION");
  }
  log.debug(
    { taskId: request.taskId, principalKind: authority.principalKind },
    "task-launch-requested",
  );
  try {
    const prepared = await prepareTaskLaunchRequest(
      db,
      authority,
      request,
      requestKey,
    );

    if (prepared.kind === "prepared") {
      return await commitPreparedTaskLaunch(db, prepared);
    }

    return await commitTaskLaunchReplay(db, authority, prepared, requestKey);
  } catch (error) {
    const context = {
      taskId: request.taskId,
      principalKind: authority.principalKind,
    };

    if (isMaisterError(error)) {
      log.warn(
        { ...context, code: error.code, reason: error.details?.reason },
        "task-launch-refused",
      );
    } else {
      log.error(
        { ...context, ...queryErrorDiagnostics(error) },
        "task-launch-storage-failed",
      );
    }
    throw error;
  }
}

export async function promoteStoredTaskLaunch(
  db: Db,
  request: TaskLaunchRequest,
  witness: VerifiedTaskLaunchSource,
  serverSource?: TaskLaunchServerSource,
): Promise<TaskLaunchReceipt | null> {
  const [row] = await db
    .select()
    .from(taskLaunchRequests)
    .where(
      and(
        eq(taskLaunchRequests.id, witness.requestId),
        eq(taskLaunchRequests.policyVersion, 2),
        eq(taskLaunchRequests.stateVersion, witness.stateVersion),
        eq(taskLaunchRequests.state, "pending_source"),
        inArray(taskLaunchRequests.principalKind, [
          "session_user",
          "project_token",
          "system",
        ]),
        inArray(taskLaunchRequests.operation, ["launch", "replace"]),
        eq(taskLaunchRequests.taskId, request.taskId),
        eq(taskLaunchRequests.payloadDigest, witness.payloadDigest),
        sql`${taskLaunchRequests.sourceDeadline} > statement_timestamp()`,
      ),
    );

  if (!row) return null;
  let decision: LaunchAcceptanceAuthority;

  if (row.principalKind === "session_user") {
    const baseDecision =
      serverSource && serverSource.snapshot.kind === "agent_trigger"
        ? { ...sessionTaskLaunchAuthority(row.principalId), serverSource }
        : sessionTaskLaunchAuthority(row.principalId);

    decision =
      launchRequestRole(row) === "auxiliary"
        ? { ...baseDecision, helperAuxiliary: true }
        : baseDecision;
  } else if (row.principalKind === "system" && row.principalId === "scheduler") {
    decision = schedulerTaskLaunchAuthority();
  } else if (
    row.principalKind === "system" &&
    serverSource &&
    row.principalId === `${serverSource.snapshot.kind}:${serverSource.snapshot.id}`
  ) {
    decision = serverTaskLaunchAuthority(serverSource, request);
  } else {
    decision = tokenTaskLaunchAuthority(
      await storedTaskLaunchTokenPrincipal(db, row.id),
    );
  }
  const authority = {
    ...decision,
    operation: row.operation,
    reservationLane: row.reservationLane,
  };
  const verifiedWitness: VerifiedTaskLaunchSource = {
    ...witness,
    reservationFormat: row.executionWitness === null ? "legacy" : "current",
    placement:
      witness.placement ??
      (row.policyKind === "pinned" && row.policyHostId
        ? { kind: "pinned", executionHostId: row.policyHostId }
        : { kind: "anyEligible" }),
  };
  const prepared = await prepareTaskLaunchRequest(
    db,
    authority,
    request,
    row.requestKey,
    verifiedWitness,
  );

  return prepared.kind === "prepared"
    ? commitPreparedTaskLaunch(db, prepared)
    : prepared.receipt;
}
