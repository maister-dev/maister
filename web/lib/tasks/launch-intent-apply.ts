import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type {
  LaunchAcceptanceAuthority,
  PreparedTaskLaunch,
  VerifiedTaskLaunchSource,
} from "./launch-intent-authority";
import type { TaskLaunchRequest } from "./launch-schema";
import type { TaskLaunchServerSource } from "./launch-server-source";
import type { TaskLaunchReceipt } from "./launch-types";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import { retryDigest } from "@/lib/agents/retry-digest";
import { recordTaskAgentTriggerIntentAccepted } from "@/lib/agents/task-trigger-reservation";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import {
  projects,
  taskLaunchIntents,
  taskLaunchRequests,
  tasks,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { launchRefusal } from "@/lib/tasks/launch-refusal";
import { emitTaskLaunchChanged } from "./launch-events";
import { loadTaskSemanticInput } from "./launch-input";
import {
  launchAuthority,
  schedulerTaskLaunchAuthority,
  scopedTask,
  serverTaskLaunchAuthority,
  sessionTaskLaunchAuthority,
  tokenTaskLaunchAuthority,
} from "./launch-intent-authority";
import {
  buildExecutionWitnessInTx,
  persistLaunchRequestEnvelopeInTx,
} from "./launch-intent-envelope";
import {
  acquireTaskLaunchKeyLock,
  commitTaskLaunchReplay,
  replayTaskLaunch,
} from "./launch-intent-locks";
import { prepareTaskLaunchRequest } from "./launch-intent-prepare";
import {
  bindTaskLaunchSettingsBase,
  resolvePreparedSettingsForAuthority,
} from "./launch-intent-settings";
import {
  applyInlineFlowTaskConfigUpdate,
  validateLockedTaskGates,
  validatePreparedLaunchGuards,
  verifyIsolationCaptureInTx,
  verifyPlacementAndSourceInTx,
} from "./launch-intent-tx-guards";
import {
  lockTaskLaunchProject,
  lockTaskLaunchReservation,
} from "./launch-locks";
import { taskLaunchReceipt, taskLaunchSettingsDigest } from "./launch-receipt";
import { launchRequestRole } from "./launch-role";
import { resolveAssignedTaskLaunchSelection } from "./launch-target-assignment";
import { storedTaskLaunchTokenPrincipal } from "./launch-token";

const log = pino({
  name: "task-launch-intent",
  level: process.env.LOG_LEVEL ?? "info",
});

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
