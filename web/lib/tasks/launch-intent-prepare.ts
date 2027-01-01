import "server-only";

import type { Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { InteractiveTaskLaunchPrincipal } from "./admission-types";
import type { PredecessorHandoffWitness } from "./execution-witness-types";
import type {
  LaunchAcceptanceAuthority,
  TaskLaunchAuditContext,
  TaskLaunchPreparationOutcome,
  VerifiedTaskLaunchSource,
} from "./launch-intent-authority";
import type { TaskLaunchRequest } from "./launch-schema";
import type { TaskLaunchServerSource } from "./launch-server-source";
import type { TaskLaunchReturnContext } from "./launch-types";

import pino from "pino";

import { resolveAgentFlowTaskLaunchSource } from "@/lib/agents/flow-launch-authority";
import { preparePackageDeliveryCapture } from "@/lib/capabilities/capture-package-delivery";
import { isMaisterError } from "@/lib/errors";
import {
  bindTaskLaunchPlacementToken,
  resolveTaskLaunchPlacement,
} from "@/lib/execution-host/project-preference";
import { assertLaunchIsolationBeforePreparation } from "@/lib/execution-isolation/preflight";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import { launchRefusal } from "@/lib/tasks/launch-refusal";
import { prepareTaskAgentFiles } from "./launch-agent-files";
import {
  resolveTaskLaunchAutomaticEvidenceCommit,
  resolveTaskLaunchBase,
} from "./launch-agent-resolution";
import { captureTaskLaunchCapabilityBundles } from "./launch-capabilities";
import { captureTaskLaunchRelaunchSource } from "./launch-continuation";
import { captureTaskLaunchFlowAssets } from "./launch-flow-assets";
import {
  assertLegacyTaskLaunchPlacement,
  assertProtectedFlowLaunchAuthority,
  interactiveTaskLaunchAuthority,
  launchPreparation,
  needsAtomicSource,
  scopedTask,
  serverTaskLaunchAuthority,
  sourceHandoffAuthority,
  taskLaunchPayloadDigest,
} from "./launch-intent-authority";
import { replayTaskLaunch } from "./launch-intent-locks";
import {
  assertProtectedTaskLaunchPlacement,
  resolveSettingsForAuthority,
  retryExecutionAuthority,
  selectionWithVerifiedPlacement,
  verifyHandoffSource,
} from "./launch-intent-settings";
import {
  composeTaskLaunchSettingsToken,
  taskLaunchPolicyNeutralPreview,
} from "./launch-resolution";
import {
  interactiveTaskLaunchBodySchema,
  taskLaunchBodySchema,
} from "./launch-schema";
import { assertTaskLaunchServerSource } from "./launch-server-source";
import { launchRequiresRepositorySource } from "./launch-source-authority";
import { resolveAssignedTaskLaunchSelection } from "./launch-target-assignment";

const log = pino({
  name: "task-launch-intent",
  level: process.env.LOG_LEVEL ?? "info",
});

/** Resolve read-only Git facts before any acceptance/replacement transaction. */
export async function prepareTaskLaunchRequest(
  db: Db,
  authority: LaunchAcceptanceAuthority,
  rawRequest: TaskLaunchRequest,
  requestKey: string,
  storedSource?: VerifiedTaskLaunchSource,
): Promise<TaskLaunchPreparationOutcome> {
  assertUpgradeMaintenanceAllows("run_admission");
  const browser =
    authority.basisKind === "manual" &&
    !authority.serverSource &&
    !authority[sourceHandoffAuthority];
  const parsed = (
    browser ? interactiveTaskLaunchBodySchema : taskLaunchBodySchema
  ).safeParse(rawRequest);

  if (!parsed.success || requestKey.length < 1 || requestKey.length > 256) {
    throw launchRefusal("launch_request_invalid", "CONFIG");
  }
  const request: TaskLaunchRequest = parsed.data;
  const payloadDigest =
    storedSource?.payloadDigest ?? taskLaunchPayloadDigest(authority, request);
  const initial = await scopedTask(db, request.taskId);

  try {
    await authority.assertVisibility(db, initial.project.id);
  } catch (error) {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED") {
      throw launchRefusal("launch_not_found", "PRECONDITION");
    }
    throw error;
  }
  if (authority.serverSource) {
    await authority.serverSource.assertCurrent(
      db,
      authority.serverSource.snapshot,
    );
  }
  await authority.assert(db, initial.project.id, [
    "launchRun",
    ...(request.flowRunnerDraft?.slots ? ["editSettings" as const] : []),
  ]);
  const replay = await replayTaskLaunch(
    db,
    authority,
    initial.project.id,
    requestKey,
    payloadDigest,
  );

  if (replay) {
    return {
      kind: "replayed",
      receipt: replay,
      projectId: initial.project.id,
      payloadDigest,
    };
  }
  const executionAuthority = await retryExecutionAuthority(
    db,
    initial.project.id,
    authority,
    request,
  );
  const verifiedSource = needsAtomicSource(executionAuthority)
    ? await verifyHandoffSource(
        db,
        initial.project,
        request,
        payloadDigest,
        executionAuthority,
      )
    : storedSource;

  if (!verifiedSource?.isolation) {
    await assertLaunchIsolationBeforePreparation(db, {
      projectId: initial.project.id,
      runnerIds: request.runnerId ? [request.runnerId] : [],
      allowOptionalCapture: true,
    });
  }
  if (!verifiedSource && authority.reservationLane === "ordinary") {
    await assertLegacyTaskLaunchPlacement(
      db,
      initial.project,
      request.executionHostId,
    );
  }
  const agentFiles = prepareTaskAgentFiles();
  const targetResolution = await resolveAssignedTaskLaunchSelection(
    db,
    initial.task,
    request,
    {
      helperAuxiliary: executionAuthority.helperAuxiliary,
      agentFiles: agentFiles.prepare,
      serverSource: authority.serverSource?.snapshot,
      reservationLane: authority.reservationLane,
      basisKind: authority.basisKind,
      placementPolicy: verifiedSource?.placement,
    },
  );
  const effectiveSelection: TaskLaunchRequest =
    targetResolution.effectiveSelection;

  const derivedSource =
    !authority.serverSource &&
    !authority.handoffOriginalRun &&
    !targetResolution.isAssignedPrimaryAgent &&
    effectiveSelection.agentId
      ? await resolveAgentFlowTaskLaunchSource(db, {
          agentId: effectiveSelection.agentId,
          projectId: initial.project.id,
          taskId: request.taskId,
          trigger: { source: "manual" },
          ...(request.runnerId
            ? { launchOverrideRunnerId: request.runnerId }
            : {}),
          ...(effectiveSelection.workspace
            ? { workspace: effectiveSelection.workspace }
            : {}),
        })
      : null;
  const acceptanceAuthority: LaunchAcceptanceAuthority = derivedSource
    ? { ...executionAuthority, serverSource: derivedSource }
    : executionAuthority;

  if (initial.task.revision !== request.expectedTaskRevision) {
    throw launchRefusal("launch_input_changed");
  }
  if (
    request.relaunchOfRunId &&
    authority.reservationLane === "ordinary" &&
    authority[sourceHandoffAuthority] !== true
  ) {
    await captureTaskLaunchRelaunchSource(db, {
      sourceRunId: request.relaunchOfRunId,
      projectId: initial.project.id,
      taskId: initial.task.id,
    });
  }
  const packageDelivery = preparePackageDeliveryCapture();
  const target = await resolveSettingsForAuthority(
    db,
    initial.task,
    initial.project,
    selectionWithVerifiedPlacement(effectiveSelection, verifiedSource),
    acceptanceAuthority,
    packageDelivery.prepare,
    verifiedSource?.flowAssets,
    {
      assignedPrimary: targetResolution.isAssignedPrimaryAgent,
      attachmentFormat: verifiedSource?.reservationFormat,
      agentFiles: agentFiles.prepare,
      branchContinuation:
        acceptanceAuthority.returnContext?.branchContinuation ?? null,
    },
  );
  const flowAssets =
    target.kind === "flow"
      ? (target.flowAssets ??
        (await captureTaskLaunchFlowAssets(db, {
          flowRevisionId: target.flowRevisionId,
        })))
      : null;
  const resolved = {
    ...target,
    acceptedTaskStatus: initial.task.status,
    ...(flowAssets ? { flowAssets } : {}),
    resolutionToken:
      target.kind === "flow"
        ? composeTaskLaunchSettingsToken(target.resolutionToken, flowAssets)
        : target.resolutionToken,
    capabilityBundles:
      target.workspace === "none"
        ? []
        : await captureTaskLaunchCapabilityBundles(db, initial.project.id),
  };

  const placement = verifiedSource
    ? null
    : await resolveTaskLaunchPlacement(
        db,
        initial.project,
        request.executionHostId,
        resolved.kind === "agent"
          ? resolved.agentSnapshot?.sharedRoot?.address?.hostId
          : undefined,
      );
  const verifiedSettingsToken =
    verifiedSource && authority.serverSource && !needsAtomicSource(authority)
      ? (
          await taskLaunchPolicyNeutralPreview(
            db,
            request.taskId,
            verifiedSource.requestPlacement
              ? { ...request, placement: verifiedSource.requestPlacement }
              : request,
            authority.serverSource.snapshot,
            { attachmentFormat: verifiedSource.reservationFormat },
          )
        ).metadataToken
      : resolved.resolutionToken;

  if (
    verifiedSource
      ? verifiedSource.metadataToken !== verifiedSettingsToken ||
        verifiedSource.sourceRevision !==
          initial.project.executionHostSourceRevision.toString()
      : bindTaskLaunchPlacementToken(resolved.resolutionToken, placement) !==
        request.expectedSettingsToken
  ) {
    throw launchRefusal("launch_settings_changed");
  }
  const requiresFlowIsolation =
    resolved.kind === "flow" &&
    (resolved.sessions.some(
      ({ isolationDecision }) => isolationDecision?.required,
    ) ||
      Boolean(resolved.isolationWorkspaceDecision?.required));

  if (verifiedSource?.isolation && requiresFlowIsolation) {
    assertProtectedFlowLaunchAuthority(acceptanceAuthority);
    if (resolved.capabilityBundles?.length) {
      throw launchRefusal("launch_isolation_unavailable", "PRECONDITION");
    }
    await assertProtectedTaskLaunchPlacement(
      db,
      initial.project.id,
      resolved,
      verifiedSource,
    );
  }
  const sourceHostId =
    verifiedSource?.sourceHost.hostId ??
    placement?.selection.effectiveExecutionHostId;
  const { baseCommit, currentBaseCommit: resourceCommit } =
    await resolveTaskLaunchBase(
      db,
      initial.project,
      resolved,
      request,
      sourceHostId,
      acceptanceAuthority.predecessorHandoff?.preservedSnapshotRef ?? null,
      acceptanceAuthority.returnContext?.branchContinuation ?? null,
    );
  const currentBaseCommit =
    resolved.workspace === "none" &&
    launchRequiresRepositorySource(
      resolved.workspace,
      acceptanceAuthority.basisKind,
      initial.task.qualificationMode,
    )
      ? await resolveTaskLaunchAutomaticEvidenceCommit(
          db,
          initial.project,
          request.taskId,
          sourceHostId,
        )
      : resourceCommit;

  log.debug(
    { taskId: request.taskId, currentBaseCommit, baseCommit },
    "task-launch-git-preflight-resolved",
  );

  return {
    kind: "prepared",
    [launchPreparation]: true,
    authority: acceptanceAuthority,
    requestKey,
    request,
    effectiveSelection,
    isAssignedPrimaryAgent: targetResolution.isAssignedPrimaryAgent,
    assignedLinkId: targetResolution.assignedLink?.id ?? null,
    payloadDigest,
    projectId: initial.project.id,
    resolved,
    metadataToken: target.resolutionToken,
    placement,
    recheckPackageDelivery: packageDelivery.recheck,
    recheckAgentFiles: agentFiles.recheck,
    baseCommit,
    currentBaseCommit,
    verifiedSource,
  };
}

/** Prepare a source-owned acceptance for atomic token audit or a larger admission transaction. */
export async function prepareServerTaskLaunch(
  db: Db,
  source: TaskLaunchServerSource,
  request: TaskLaunchRequest,
  requestKey: string,
  audit?: TaskLaunchAuditContext,
): Promise<TaskLaunchPreparationOutcome> {
  return prepareTaskLaunchRequest(
    db,
    serverTaskLaunchAuthority(source, request, audit),
    request,
    requestKey,
  );
}

/** Read-only preparation for an interactive decision whose caller atomically terminalizes its source before apply. */
export async function prepareInteractiveTaskLaunchHandoff(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  request: TaskLaunchRequest,
  requestKey: string,
  source?: TaskLaunchServerSource,
  originalRun?: Run,
  predecessorHandoff?: PredecessorHandoffWitness,
  returnContext?: TaskLaunchReturnContext,
): Promise<TaskLaunchPreparationOutcome> {
  if (!request.relaunchOfRunId) {
    throw launchRefusal("launch_source_unavailable", "PRECONDITION");
  }
  if (!source && !predecessorHandoff && request.agentId && !originalRun) {
    throw launchRefusal("launch_handoff_source_required", "PRECONDITION");
  }
  if (
    predecessorHandoff &&
    predecessorHandoff.predecessorRunId !== request.relaunchOfRunId
  ) {
    throw launchRefusal("launch_source_unavailable", "PRECONDITION");
  }
  const authority = interactiveTaskLaunchAuthority(principal);

  if (source) {
    assertTaskLaunchServerSource(source);
    if (
      source.snapshot.taskId !== request.taskId ||
      source.snapshot.kind !== "budget_restart"
    ) {
      throw launchRefusal("launch_source_unavailable", "PRECONDITION");
    }
  }

  return prepareTaskLaunchRequest(
    db,
    {
      ...authority,
      ...(originalRun ? { handoffOriginalRun: originalRun } : {}),
      ...(predecessorHandoff ? { predecessorHandoff } : {}),
      ...(returnContext ? { returnContext } : {}),
      ...(source
        ? {
            serverSource: source,
            operation: "retry" as const,
            launchSource: "retry" as const,
          }
        : {}),
      [sourceHandoffAuthority]: true,
    },
    request,
    requestKey,
  );
}
