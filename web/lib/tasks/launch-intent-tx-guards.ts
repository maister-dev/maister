import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { PreparedTaskLaunch } from "./launch-intent-authority";
import type { TaskIsolationWitness } from "./launch-isolation-capture";
import type { TaskLaunchSettingsV2Snapshot } from "./launch-types";

import { eq } from "drizzle-orm";
import pino from "pino";

import { retryDigest } from "@/lib/agents/retry-digest";
import { runs, tasks } from "@/lib/db/schema";
import { taskIsolationCapture } from "@/lib/execution-host/operation-demand";
import { resolveTaskLaunchPlacement } from "@/lib/execution-host/project-preference";
import { requiresLaunchUnattended } from "@/lib/runs/execution-policy";
import { assertAddressedScratchBaseVisible } from "@/lib/scratch-runs/project-git-visibility";
import { actorForUserId, recordTaskActivity } from "@/lib/social/activity";
import { getOpenRelationBlockers } from "@/lib/social/relations";
import { countOpenBlockingClarifications } from "@/lib/tasks/clarification-gate";
import { launchRefusal } from "@/lib/tasks/launch-refusal";
import { explicitTaskTargetChange } from "./execution-target";
import { assertAutomaticRequestKey } from "./launch-automatic";
import { captureTaskLaunchRelaunchSource } from "./launch-continuation";
import {
  assertLegacyTaskLaunchPlacement,
  assertProtectedFlowLaunchAuthority,
  launchAuthority,
  launchPreparation,
  needsAtomicSource,
  type scopedTask,
  sourceHandoffAuthority,
} from "./launch-intent-authority";
import {
  assertAutomaticArmAvailable,
  assertNoOrdinaryReservationConflict,
} from "./launch-intent-locks";
import {
  assertProtectedTaskLaunchPlacement,
  handoffPlacement,
} from "./launch-intent-settings";
import { lockTaskLaunchIsolationSettings } from "./launch-isolation";
import { lockedTaskIsolationWitness } from "./launch-isolation-capture";
import { placementToken } from "./launch-placement-policy";
import { assertStoredTaskLaunchServerSource } from "./launch-server-source";
import {
  assertLaunchSourceHostCurrent,
  launchRequiresRepositorySource,
} from "./launch-source-authority";
import { projectFlowLaunchTarget } from "./launch-target-assignment";

const log = pino({
  name: "task-launch-intent",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function validatePreparedLaunchGuards(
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

export async function validateLockedTaskGates(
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

export async function verifyPlacementAndSourceInTx(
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

export async function applyInlineFlowTaskConfigUpdate(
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

export async function verifyIsolationCaptureInTx(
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
