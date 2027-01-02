import "server-only";

import type { PackageDeliveryCapture } from "@/lib/capabilities/capture-package-delivery";
import type { Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { BranchContinuationWitnessV1 } from "@/lib/workbench-git/branch-continuation";
import type { TaskLaunchFlowAssetsSnapshot } from "./launch-flow-assets";
import type {
  LaunchAcceptanceAuthority,
  PreparedTaskLaunch,
  ResolveSettingsOptions,
  VerifiedTaskLaunchSource,
} from "./launch-intent-authority";
import type { ResolvedTaskLaunchSettings } from "./launch-resolution";
import type {
  TaskLaunchPlacementPolicy,
  TaskLaunchRequest,
  TaskLaunchV2Request,
} from "./launch-schema";
import type { TaskLaunchServerSource } from "./launch-server-source";
import type { TaskLaunchSettingsV2Snapshot } from "./launch-types";

import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import { projects, runs, tasks, workspaces } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  bindTaskLaunchPlacementToken,
  resolveTaskLaunchPlacement,
} from "@/lib/execution-host/project-preference";
import { launchRefusal } from "@/lib/tasks/launch-refusal";
import {
  resolveInteractiveTaskAgentHandoffSettings,
  resolvePreparedAgentTaskLaunchSettings,
  resolveServerAgentTaskLaunchSettings,
} from "./launch-agent-resolution";
import { captureTaskLaunchFlowAssets } from "./launch-flow-assets";
import {
  requiresVersionedTaskLaunchPlacement,
  scopedTask,
  sourceHandoffAuthority,
} from "./launch-intent-authority";
import { previewTaskIsolation } from "./launch-isolation";
import { taskIsolationWitness } from "./launch-isolation-capture";
import {
  assertPinnedPolicyScope,
  placementToken,
  resolvePolicy,
} from "./launch-placement-policy";
import {
  composeTaskLaunchSettingsToken,
  resolveServerFlowLaunchSettings,
  resolveTaskLaunchSettings,
  taskLaunchPolicyNeutralPreview,
} from "./launch-resolution";
import { taskLaunchBodySchema } from "./launch-schema";
import { assertTaskLaunchServerSource } from "./launch-server-source";
import {
  launchSourceHostIds,
  readLaunchSourceHost,
} from "./launch-source-authority";

const log = pino({
  name: "task-launch-intent",
  level: process.env.LOG_LEVEL ?? "info",
});

export function bindTaskLaunchSettingsBase(
  resolved: ResolvedTaskLaunchSettings,
  baseCommit: string | null,
): TaskLaunchSettingsV2Snapshot {
  if (resolved.kind === "flow") {
    if (!baseCommit) {
      throw launchRefusal("launch_target_unavailable", "PRECONDITION");
    }

    return { ...resolved, baseCommit };
  }

  return { ...resolved, baseCommit };
}

function sourceFlowSelection(
  request: Partial<TaskLaunchV2Request>,
  source: TaskLaunchServerSource,
): Partial<TaskLaunchV2Request> {
  if (!request.agentId) return request;
  const flowId = source.snapshot.execution.flowId;

  if (!flowId) {
    throw launchRefusal("launch_source_snapshot_incomplete", "PRECONDITION");
  }
  const { agentId: _agentId, workspace: _workspace, ...selection } = request;

  return {
    ...selection,
    flowId,
    ...(!selection.baseBranch && source.snapshot.branchBase
      ? { baseBranch: source.snapshot.branchBase }
      : {}),
  };
}

export function selectionWithVerifiedPlacement(
  request: TaskLaunchRequest,
  verifiedSource?: VerifiedTaskLaunchSource,
): Partial<TaskLaunchV2Request> {
  if (!verifiedSource) return request;
  if (verifiedSource.placement) {
    return { ...request, placement: verifiedSource.placement };
  }

  return {
    ...request,
    placement: {
      kind: "pinned",
      executionHostId: verifiedSource.sourceHost.hostId,
    },
  };
}

export async function assertProtectedTaskLaunchPlacement(
  db: Db,
  projectId: string,
  settings: Pick<
    TaskLaunchSettingsV2Snapshot,
    | "kind"
    | "flowRevisionId"
    | "agentId"
    | "sessions"
    | "workspace"
    | "isolationWorkspaceDecision"
  >,
  source: VerifiedTaskLaunchSource,
): Promise<void> {
  const placement =
    settings.kind === "flow"
      ? { kind: "pinned" as const, executionHostId: source.sourceHost.hostId }
      : (source.placement ?? null);
  const isolation = await previewTaskIsolation(db, {
    projectId,
    placement,
    flowRevisionId: settings.flowRevisionId ?? undefined,
    agentId: settings.agentId ?? undefined,
    slots: settings.sessions.map(
      ({ sessionName, runnerSnapshot, isolationDecision }) => ({
        slotKey: sessionName,
        runner: runnerSnapshot,
        workspace: settings.workspace,
        decision: isolationDecision,
        workspaceDecision: settings.isolationWorkspaceDecision,
      }),
    ),
  });
  const refusal = isolation.slots.find(
    (slot) => !slot.eligible || slot.class !== "isolated",
  );

  if (refusal) {
    throw launchRefusal(
      refusal.reason ?? "launch_isolation_unavailable",
      "PRECONDITION",
    );
  }
}

export async function resolveSettingsForAuthority(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  request: Partial<TaskLaunchV2Request>,
  authority: LaunchAcceptanceAuthority,
  captureDelivery?: PackageDeliveryCapture,
  flowAssets?: TaskLaunchFlowAssetsSnapshot,
  options?: ResolveSettingsOptions,
): Promise<ResolvedTaskLaunchSettings> {
  if (
    !authority.serverSource &&
    !authority.predecessorHandoff &&
    authority[sourceHandoffAuthority] &&
    authority.handoffOriginalRun &&
    request.agentId
  ) {
    return resolveInteractiveTaskAgentHandoffSettings(
      db,
      task,
      project,
      request,
      authority.handoffOriginalRun,
      options,
    );
  }
  if (!authority.serverSource) {
    return resolveTaskLaunchSettings(
      db,
      task,
      project,
      request,
      captureDelivery,
      flowAssets,
      { ...options, helperAuxiliary: authority.helperAuxiliary },
    );
  }

  return resolveSourceTaskLaunchSettings(
    db,
    task,
    project,
    request,
    authority.serverSource,
    captureDelivery,
    { ...options, helperAuxiliary: authority.helperAuxiliary },
    flowAssets,
  );
}

export async function resolveSourceTaskLaunchSettings(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  request: Partial<TaskLaunchV2Request>,
  source: TaskLaunchServerSource,
  captureDelivery?: PackageDeliveryCapture,
  options?: ResolveSettingsOptions,
  flowAssets?: TaskLaunchFlowAssetsSnapshot,
): Promise<ResolvedTaskLaunchSettings> {
  if (source.snapshot.execution.agentId && !source.snapshot.execution.flowId) {
    return resolveServerAgentTaskLaunchSettings(
      db,
      task,
      project,
      request,
      source.snapshot,
      options,
    );
  }
  if (["budget_restart", "agent_retry"].includes(source.snapshot.kind)) {
    return {
      ...(await resolveTaskLaunchSettings(
        db,
        task,
        project,
        request,
        captureDelivery,
        flowAssets,
        options,
      )),
      serverExecution: source.snapshot,
    };
  }

  return resolveServerFlowLaunchSettings(
    db,
    task,
    project,
    sourceFlowSelection(request, source),
    source.snapshot,
    captureDelivery,
  );
}

export async function resolvePreparedSettingsForAuthority(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  request: TaskLaunchRequest,
  prepared: PreparedTaskLaunch,
): Promise<ResolvedTaskLaunchSettings> {
  return prepared.resolved.kind === "agent"
    ? resolvePreparedAgentTaskLaunchSettings(
        db,
        task,
        project,
        selectionWithVerifiedPlacement(request, prepared.verifiedSource),
        prepared.resolved,
        prepared.recheckAgentFiles,
        prepared.verifiedSource?.reservationFormat,
      )
    : resolveSettingsForAuthority(
        db,
        task,
        project,
        selectionWithVerifiedPlacement(request, prepared.verifiedSource),
        prepared.authority,
        prepared.recheckPackageDelivery,
        prepared.resolved.flowAssets,
        { assignedPrimary: prepared.isAssignedPrimaryAgent },
      );
}

/**
 * The predecessor keeps its reservation until the successor is ready to be
 * inserted. Verify placement before transfer without publishing pending work
 * that would race the predecessor or outlive a refused handoff.
 */
export async function handoffPlacement(
  db: Db,
  project: typeof projects.$inferSelect,
  taskId: string,
  request: Partial<TaskLaunchRequest>,
): Promise<TaskLaunchPlacementPolicy | null> {
  if (!request.relaunchOfRunId) {
    throw launchRefusal("launch_handoff_source_required");
  }
  const [owned] = await db
    .select({ hostId: workspaces.executionHostId })
    .from(workspaces)
    .innerJoin(runs, eq(runs.id, workspaces.runId))
    .where(
      and(
        eq(runs.id, request.relaunchOfRunId),
        eq(runs.taskId, taskId),
        eq(runs.projectId, project.id),
        eq(workspaces.ownershipKind, "host_owned"),
      ),
    );

  if (
    !owned &&
    !(await requiresVersionedTaskLaunchPlacement(
      db,
      project,
      request.executionHostId,
    ))
  ) {
    return null;
  }
  if (owned && !owned.hostId) {
    throw launchRefusal("host_ineligible", "PRECONDITION");
  }
  const policy = await resolvePolicy(db, project, {
    executionHostId: owned?.hostId ?? request.executionHostId,
  });

  await assertPinnedPolicyScope(db, project, policy);

  return policy;
}

export async function retrySourceRole(
  db: Db,
  projectId: string,
  request: TaskLaunchRequest,
  retrySourceId: string,
): Promise<Run["executionRole"]> {
  if (retrySourceId !== request.relaunchOfRunId) {
    throw launchRefusal("launch_source_changed", "PRECONDITION");
  }
  const [predecessor] = await db
    .select({
      role: runs.executionRole,
      flowId: runs.flowId,
      agentId: runs.agentId,
      kind: runs.runKind,
    })
    .from(runs)
    .where(
      and(
        eq(runs.id, retrySourceId),
        eq(runs.taskId, request.taskId),
        eq(runs.projectId, projectId),
      ),
    );

  if (!predecessor) throw launchRefusal("launch_source_changed", "PRECONDITION");
  if (predecessor.role !== "auxiliary") return predecessor.role;
  const sameTarget =
    predecessor.kind === "flow"
      ? request.flowId === predecessor.flowId
      : request.agentId === predecessor.agentId;

  if (!sameTarget) throw launchRefusal("launch_source_changed", "PRECONDITION");

  return predecessor.role;
}

/** Only a validated retry or handoff can inherit an auxiliary execution role. */
export async function retryExecutionAuthority(
  db: Db,
  projectId: string,
  authority: LaunchAcceptanceAuthority,
  request: TaskLaunchRequest,
): Promise<LaunchAcceptanceAuthority> {
  const source = authority.serverSource?.snapshot;
  const retrySourceId =
    source?.kind === "agent_retry"
      ? source.id
      : source?.kind === "budget_restart"
        ? request.relaunchOfRunId
        : authority.handoffOriginalRun?.id;

  if (!retrySourceId) return authority;
  const role = await retrySourceRole(db, projectId, request, retrySourceId);

  if (role !== "auxiliary") return authority;
  log.debug(
    { taskId: request.taskId, retrySourceId },
    "retained auxiliary retry ownership",
  );

  return { ...authority, helperAuxiliary: true };
}

export async function verifyHandoffSource(
  db: Db,
  project: typeof projects.$inferSelect,
  request: TaskLaunchRequest,
  payloadDigest: string,
  authority: LaunchAcceptanceAuthority,
): Promise<VerifiedTaskLaunchSource | undefined> {
  const placement = await handoffPlacement(db, project, request.taskId, request);

  if (!placement) return undefined;
  const preview = await taskLaunchPolicyNeutralPreview(
    db,
    request.taskId,
    { ...request, placement },
    authority.serverSource?.snapshot.kind === "agent_retry"
      ? authority.serverSource.snapshot
      : undefined,
    {
      branchContinuation: authority.returnContext?.branchContinuation,
      helperAuxiliary: authority.helperAuxiliary,
    },
  );

  if (
    placementToken(preview.metadataToken, project, placement) !==
    request.expectedSettingsToken
  ) {
    throw launchRefusal("launch_settings_changed");
  }
  const sourceOptions = {
    requiresRepositorySource: preview.resolvedWorkspace !== "none",
  };
  const hosts = await launchSourceHostIds(
    db,
    project.id,
    placement,
    sourceOptions,
  );

  for (const hostId of hosts) {
    try {
      const sourceHost = await readLaunchSourceHost(
        db,
        project.id,
        hostId,
        sourceOptions,
      );

      return {
        requestId: randomUUID(),
        stateVersion: 1n,
        payloadDigest,
        sourceRevision: project.executionHostSourceRevision.toString(),
        metadataToken: preview.metadataToken,
        sourceHost,
        placement,
        ...(preview.isolationCapture
          ? { isolation: taskIsolationWitness(preview.isolationCapture) }
          : {}),
      };
    } catch (error) {
      if (
        !isMaisterError(error) ||
        error.code !== "EXECUTOR_UNAVAILABLE" ||
        placement.kind === "pinned"
      ) {
        throw error;
      }
      log.debug(
        { projectId: project.id, hostId, code: error.code },
        "handoff source unavailable",
      );
    }
  }
  throw launchRefusal("launch_source_host_unavailable", "PRECONDITION");
}

export async function taskLaunchHandoffSettingsToken(
  db: Db,
  taskId: string,
  selection: Partial<TaskLaunchRequest>,
  branchContinuation?: BranchContinuationWitnessV1 | null,
  options?: Readonly<{ helperAuxiliary?: boolean }>,
): Promise<string> {
  return (
    await taskLaunchHandoffSettingsPreview(
      db,
      taskId,
      selection,
      branchContinuation,
      options,
    )
  ).settingsToken;
}

/** The correction screen must describe the exact policy behind its admission token. */
export async function taskLaunchHandoffSettingsPreview(
  db: Db,
  taskId: string,
  selection: Partial<TaskLaunchRequest>,
  branchContinuation?: BranchContinuationWitnessV1 | null,
  options?: Readonly<{ helperAuxiliary?: boolean }>,
) {
  const { project } = await scopedTask(db, taskId);
  const placement = await handoffPlacement(db, project, taskId, selection);
  const preview = await taskLaunchPolicyNeutralPreview(
    db,
    taskId,
    placement ? { ...selection, placement } : selection,
    undefined,
    { ...options, branchContinuation },
  );
  const settingsToken = placement
    ? placementToken(preview.metadataToken, preview.project, placement)
    : bindTaskLaunchPlacementToken(
        preview.metadataToken,
        await resolveTaskLaunchPlacement(
          db,
          preview.project,
          selection.executionHostId,
        ),
      );

  return {
    settingsToken,
    baseBranch: preview.resolvedAgentBase,
    deliveryPolicy: preview.resolvedAgentDeliveryPolicy,
  };
}

/** Builds an optimistic request against the actual server-owned pinned target. */
export async function serverTaskLaunchRequest(
  db: Db,
  source: TaskLaunchServerSource,
  selection: Omit<
    TaskLaunchRequest,
    "expectedTaskRevision" | "expectedSettingsToken"
  >,
): Promise<TaskLaunchRequest> {
  assertTaskLaunchServerSource(source);
  const current = await scopedTask(db, selection.taskId);

  if (
    current.project.id !== source.snapshot.projectId ||
    current.task.id !== source.snapshot.taskId
  ) {
    throw launchRefusal("launch_source_unavailable", "PRECONDITION");
  }
  await source.assertCurrent(db, source.snapshot);
  const cleanSelection = Object.fromEntries(
    Object.entries(selection).filter(([, value]) => value !== undefined),
  );
  const parsed = taskLaunchBodySchema.safeParse({
    ...cleanSelection,
    expectedTaskRevision: current.task.revision,
    expectedSettingsToken: "server-preflight",
  });

  if (!parsed.success) throw launchRefusal("launch_request_invalid", "CONFIG");
  const retryPlacement =
    source.snapshot.kind === "agent_retry"
      ? await handoffPlacement(db, current.project, current.task.id, parsed.data)
      : null;
  const settings = await resolveSourceTaskLaunchSettings(
    db,
    current.task,
    current.project,
    retryPlacement
      ? { ...parsed.data, placement: retryPlacement }
      : parsed.data,
    source,
    undefined,
    {
      assignedPrimary:
        source.snapshot.kind === "agent_retry" &&
        (await retrySourceRole(
          db,
          current.project.id,
          parsed.data,
          source.snapshot.id,
        )) === "primary",
    },
  );

  if (retryPlacement) {
    return {
      ...parsed.data,
      expectedSettingsToken: placementToken(
        settings.resolutionToken,
        current.project,
        retryPlacement,
      ),
    };
  }
  const flowAssets =
    settings.kind === "flow"
      ? (settings.flowAssets ??
        (await captureTaskLaunchFlowAssets(db, {
          flowRevisionId: settings.flowRevisionId,
        })))
      : null;
  const placement = await resolveTaskLaunchPlacement(
    db,
    current.project,
    parsed.data.executionHostId,
    settings.kind === "agent"
      ? settings.agentSnapshot?.sharedRoot?.address?.hostId
      : undefined,
  );

  return {
    ...parsed.data,
    expectedSettingsToken: bindTaskLaunchPlacementToken(
      settings.kind === "flow"
        ? composeTaskLaunchSettingsToken(settings.resolutionToken, flowAssets)
        : settings.resolutionToken,
      placement,
    ),
  };
}
