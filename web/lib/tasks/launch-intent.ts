import "server-only";

import { prepareTaskAgentFiles, type TaskAgentFiles } from "./launch-agent-files";
import type { Run } from "@/lib/db/schema";
import type { TaskLaunchServerSource } from "./launch-server-source";
import type { ProjectAction } from "@/lib/authz";
import type { DomainEventActor } from "@/lib/domain-events/outbox";
import type { Db } from "@/lib/execution-host/db";
import type { C2ClaimGuard } from "@/lib/scheduler/c2-eligibility";
import type { TaskLaunchAuditContext } from "./launch-receipt-types";
import type { InteractiveTaskLaunchPrincipal } from "./admission-types";
import type {
  TaskLaunchReceipt,
  TaskLaunchBasis,
  TaskLaunchReturnContext,
  TaskLaunchSettingsSnapshot,
  TaskLaunchSettingsV2Snapshot,
} from "./launch-types";
import type {
  TaskLaunchPlacementPolicy,
  TaskLaunchRequest,
  TaskLaunchV2Request,
} from "./launch-schema";
import type { TokenTaskLaunchPrincipal } from "./launch-token";
import type { TaskLaunchPlacement } from "@/lib/execution-host/project-preference";
import type { LaunchSourceHost } from "./launch-source-authority";
import type { TaskLaunchFlowAssetsSnapshot } from "./launch-flow-assets";
import type { BranchContinuationWitnessV1 } from "@/lib/workbench-git/branch-continuation";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, not, sql } from "drizzle-orm";
import pino from "pino";

import { actorForUserId, recordTaskActivity } from "@/lib/social/activity";
import {
  assertTaskLaunchServerSource,
  assertStoredTaskLaunchServerSource,
  isPrimaryFlowServerSourceKind,
} from "./launch-server-source";
import { assertAutomaticRequestKey, automaticTaskLaunchBasis } from "./launch-automatic";
import { resolveServerFlowLaunchSettings } from "./launch-resolution";
import { captureTaskLaunchRelaunchSource } from "./launch-continuation";
import { isManualTriageHold } from "./manual-launch-hold";
import { assertInteractiveTaskLaunchPrincipal } from "./admission-types";
import {
  assertTaskLaunchUserAuthority,
  assertTaskLaunchReadAuthority,
} from "./launch-authority";
import {
  interactiveTaskLaunchBodySchema,
  taskLaunchBodySchema,
} from "./launch-schema";
import { loadTaskSemanticInput } from "./launch-input";
import { launchRefusal } from "@/lib/tasks/launch-refusal";
import { resolveTaskLaunchSettings, taskLaunchPolicyNeutralPreview, type ResolvedTaskLaunchSettings } from "./launch-resolution";
import {
  buildTaskLaunchExecutionWitness,
  projectFlowLaunchTarget,
  resolveAssignedTaskLaunchSelection,
} from "./launch-target-assignment";
import { AGENT_TASK_CONTRACT_SHA256 } from "@/lib/run-results/agent-task-schema";
import type {
  PredecessorHandoffWitness,
  TaskLaunchExecutionWitness,
} from "./execution-witness-types";
import {
  resolveTaskLaunchBase,
  resolveInteractiveTaskAgentHandoffSettings,
  resolveServerAgentTaskLaunchSettings,
  resolveTaskLaunchAutomaticEvidenceCommit,
} from "./launch-agent-resolution";
import { taskExecutionChildAdmissionProof } from "./qualification-admission";
import { cancelledAutomaticArmPredicate } from "./qualification-predicates";
import { assertAddressedScratchBaseVisible } from "@/lib/scratch-runs/project-git-visibility";
import { captureTaskLaunchFlowAssets } from "./launch-flow-assets";
import { composeTaskLaunchSettingsToken } from "./launch-resolution";
import { resolvePreparedAgentTaskLaunchSettings } from "./launch-agent-resolution";
import { captureTaskLaunchCapabilityBundles } from "./launch-capabilities";
import { emitTaskLaunchChanged } from "./launch-events";
import { armedAutomaticTaskLaunchBasis } from "./launch-automatic";
import {
  assertTokenTaskLaunchPrincipal,
  assertTaskLaunchTokenAuthentication,
  assertTaskLaunchTokenAuthority,
  assertTaskLaunchTokenVisibility,
  storedTaskLaunchTokenPrincipal,
  taskLaunchTokenActorUserId,
} from "./launch-token";
import { assertNoPendingSourceReservation, lockTaskLaunchReservation } from "./launch-locks";
import { assertNoReopenedPrimaryReviewRun } from "./primary-execution";
import { assertPinnedPolicyScope, placementToken, resolvePolicy, pendingLaunchEnvelope } from "./launch-placement-policy";
import { assertLaunchSourceHostCurrent, launchRequiresRepositorySource, readLaunchSourceHost, launchSourceHostIds } from "./launch-source-authority";
import { lockTaskLaunchIsolationSettings, previewTaskIsolation } from "./launch-isolation";
import { lockedTaskIsolationWitness, taskIsolationWitness, type TaskIsolationWitness } from "./launch-isolation-capture";
import { taskIsolationCapture } from "@/lib/execution-host/operation-demand";
import { taskLaunchReceipt, taskLaunchSettingsDigest } from "./launch-receipt";
import { launchRequestRole } from "./launch-role";
import { taskLaunchReservationConflict } from "./launch-conflict";

import { recordTaskAgentTriggerIntentAccepted } from "@/lib/agents/task-trigger-reservation";
import { resolveAgentFlowTaskLaunchSource } from "@/lib/agents/flow-launch-authority";
import { executionHosts, workspaces, tasks, projects, taskLaunchIntents, taskLaunchRequests, runs } from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { assertLaunchIsolationBeforePreparation } from "@/lib/execution-isolation/preflight";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { MaisterError, isMaisterError } from "@/lib/errors";
import {
  preparePackageDeliveryCapture,
  type PackageDeliveryCapture,
} from "@/lib/capabilities/capture-package-delivery";
import { retryDigest } from "@/lib/agents/retry-digest";
import { requiresLaunchUnattended } from "@/lib/runs/execution-policy";
import { getOpenRelationBlockers } from "@/lib/social/relations";
import { countOpenBlockingClarifications } from "@/lib/tasks/clarification-gate";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import {
  bindTaskLaunchPlacementToken,
  resolveTaskLaunchPlacement,
} from "@/lib/execution-host/project-preference";

export { taskLaunchSettingsToken } from "./launch-resolution";
export { taskLaunchReceipt } from "./launch-receipt";

const log = pino({
  name: "task-launch-intent",
  level: process.env.LOG_LEVEL ?? "info",
});
const launchAuthority = Symbol("server task launch authority");
const sourceHandoffAuthority = Symbol("interactive source terminal handoff");
const launchPreparation = Symbol("prepared task launch");
const ACTIVE_INTENT_STATES = [
  "queued",
  "preparing",
  "run_bound",
  "held",
] as const;
const ACTIVE_RUN_STATUSES = [
  "Pending",
  "Running",
  "NeedsInput",
  "NeedsInputIdle",
  "HumanWorking",
  "WaitingOnChildren",
  "Waiting",
] as const;

async function scopedTask(db: Db, taskId: string) {
  const [row] = await db
    .select({ task: tasks, project: projects })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId));

  if (!row) throw launchRefusal("launch_not_found", "PRECONDITION");

  return row;
}

export type LaunchAcceptanceAuthority = Readonly<{
  [launchAuthority]: true;
  schedulerClaim?: C2ClaimGuard;
  [sourceHandoffAuthority]?: true;
  helperAuxiliary?: true;
  handoffOriginalRun?: Run;
  predecessorHandoff?: PredecessorHandoffWitness | null;
  returnContext?: TaskLaunchReturnContext | null;
  serverSource?: TaskLaunchServerSource;
  basisKind: "manual" | "automatic" | "execution_child";
  operation: "launch" | "retry" | "replace";
  reservationLane: "ordinary" | "concurrent";
  replacesIntentId: string | null;
  expectedStateVersion: number | null;
  principalKind: typeof taskLaunchIntents.$inferSelect.principalKind;
  principalId: string;
  actorUserId: string | null;
  launchSource: typeof taskLaunchIntents.$inferSelect.launchSource;
  actor: DomainEventActor;
  assertVisibility: (db: Db, projectId: string) => Promise<void>;
  assert: (
    db: Db,
    projectId: string,
    actions: readonly ProjectAction[],
  ) => Promise<void>;
  admit: (
    db: Db,
    task: typeof tasks.$inferSelect,
    settings: TaskLaunchSettingsSnapshot,
    currentBaseCommit: string | null,
    agentFiles: TaskAgentFiles,
  ) => Promise<TaskLaunchBasis>;
  recordSuccessAudit?: (db: Db, receipt: TaskLaunchReceipt) => Promise<void>;
}>;

export type { TaskLaunchAuditContext };

export function taskLaunchPayloadDigest(
  authority: LaunchAcceptanceAuthority,
  request: TaskLaunchRequest,
): string {
  return retryDigest({
    version: 1,
    operation: authority.operation,
    request,
    ...(authority.helperAuxiliary ? { helperAuxiliary: true } : {}),
    ...(authority.reservationLane === "concurrent"
      ? { reservationLane: "concurrent" }
      : {}),
    ...(authority.replacesIntentId
      ? {
          replacesIntentId: authority.replacesIntentId,
          expectedStateVersion: authority.expectedStateVersion,
        }
      : {}),
    ...(authority.predecessorHandoff
      ? { predecessorHandoff: authority.predecessorHandoff }
      : {}),
    ...(authority.returnContext
      ? { returnContext: authority.returnContext }
      : {}),
  });
}

type RequestKeyAuthority = Pick<LaunchAcceptanceAuthority, "principalKind" | "principalId" | "operation">;

function taskLaunchLockIdentity(authority: RequestKeyAuthority, projectId: string, requestKey: string): string {
  return `${authority.principalKind}:${authority.principalId}:${projectId}:${authority.operation}:${requestKey}`;
}

export async function acquireTaskLaunchKeyLock(
  tx: Db,
  authority: RequestKeyAuthority,
  projectId: string,
  requestKey: string,
): Promise<void> {
  const identity = taskLaunchLockIdentity(authority, projectId, requestKey);

  await tx.execute(sql`SELECT pg_advisory_xact_lock(1818326382, hashtext(${identity}))`);
}

export async function tryAcquireTaskLaunchKeyLock(
  tx: Db,
  authority: RequestKeyAuthority,
  projectId: string,
  requestKey: string,
): Promise<boolean> {
  const identity = taskLaunchLockIdentity(authority, projectId, requestKey);
  const result = await tx.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(1818326382, hashtext(${identity})) AS locked`,
  );

  return result.rows[0]?.locked === true;
}

export async function replayTaskLaunch(
  db: Db,
  authority: LaunchAcceptanceAuthority,
  projectId: string,
  requestKey: string,
  payloadDigest: string,
): Promise<TaskLaunchReceipt | null> {
  const [existing] = await db
    .select()
    .from(taskLaunchIntents)
    .where(
      and(
        eq(taskLaunchIntents.principalKind, authority.principalKind),
        eq(taskLaunchIntents.principalId, authority.principalId),
        eq(taskLaunchIntents.projectId, projectId),
        eq(taskLaunchIntents.operation, authority.operation),
        eq(taskLaunchIntents.requestKey, requestKey),
      ),
    );

  if (!existing) return null;
  if (existing.payloadDigest !== payloadDigest)
    throw launchRefusal("launch_request_key_conflict");
  await authority.assert(
    db,
    projectId,
    requiresLaunchUnattended(existing.settingsSnapshot.executionPolicy)
      ? ["launchRun", "launchUnattended"]
      : ["launchRun"],
  );
  log.debug(
    {
      intentId: existing.id,
      taskId: existing.taskId,
      principalKind: authority.principalKind,
    },
    "task-launch-replayed",
  );

  return taskLaunchReceipt(existing);
}

export type PreparedTaskLaunch = Readonly<{
  kind: "prepared";
  [launchPreparation]: true;
  authority: LaunchAcceptanceAuthority;
  requestKey: string;
  request: TaskLaunchRequest;
  effectiveSelection: TaskLaunchRequest;
  isAssignedPrimaryAgent: boolean;
  assignedLinkId: string | null;
  payloadDigest: string;
  projectId: string;
  resolved: ResolvedTaskLaunchSettings;
  metadataToken: string;
  placement: TaskLaunchPlacement | null;
  recheckPackageDelivery: PackageDeliveryCapture;
  recheckAgentFiles: TaskAgentFiles;
  baseCommit: string | null;
  currentBaseCommit: string | null;
  verifiedSource?: VerifiedTaskLaunchSource;
}>;
export type VerifiedTaskLaunchSource = Readonly<{
  reservationFormat?: "legacy" | "current";
  requestId: string;
  stateVersion: bigint;
  payloadDigest: string;
  sourceRevision: string;
  metadataToken: string;
  isolation?: TaskIsolationWitness;
  flowAssets?: TaskLaunchFlowAssetsSnapshot;
  sourceHost: LaunchSourceHost;
  placement?: TaskLaunchPlacementPolicy;
  requestPlacement?: TaskLaunchPlacementPolicy;
  qualificationId?: string;
  attemptNumber?: number;
}>;
export type TaskLaunchPreparationOutcome =
  | PreparedTaskLaunch
  | Readonly<{
      kind: "replayed";
      receipt: TaskLaunchReceipt;
      projectId: string;
      payloadDigest: string;
    }>;

function bindTaskLaunchSettingsBase(
  resolved: ResolvedTaskLaunchSettings,
  baseCommit: string | null,
): TaskLaunchSettingsV2Snapshot {
  if (resolved.kind === "flow") {
    if (!baseCommit)
      throw launchRefusal("launch_target_unavailable", "PRECONDITION");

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

  if (!flowId)
    throw launchRefusal("launch_source_snapshot_incomplete", "PRECONDITION");
  const { agentId: _agentId, workspace: _workspace, ...selection } = request;

  return {
    ...selection,
    flowId,
    ...(!selection.baseBranch && source.snapshot.branchBase
      ? { baseBranch: source.snapshot.branchBase }
      : {}),
  };
}

function selectionWithVerifiedPlacement(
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

function assertProtectedFlowLaunchAuthority(
  authority: LaunchAcceptanceAuthority,
): void {
  if (
    authority.principalKind !== "session_user" ||
    authority.launchSource !== "api" ||
    authority.basisKind !== "manual" ||
    authority.reservationLane !== "ordinary" ||
    authority.serverSource ||
    authority[sourceHandoffAuthority]
  )
    throw launchRefusal("launch_isolation_unavailable", "PRECONDITION");
}

async function assertProtectedTaskLaunchPlacement(
  db: Db,
  projectId: string,
  settings: Pick<
    TaskLaunchSettingsV2Snapshot,
    "kind" | "flowRevisionId" | "agentId" | "sessions" | "workspace" | "isolationWorkspaceDecision"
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

  if (refusal)
    throw launchRefusal(
      refusal.reason ?? "launch_isolation_unavailable",
      "PRECONDITION",
    );
}

async function resolveSettingsForAuthority(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  request: Partial<TaskLaunchV2Request>,
  authority: LaunchAcceptanceAuthority,
  captureDelivery?: PackageDeliveryCapture,
  flowAssets?: TaskLaunchFlowAssetsSnapshot,
  options?: Readonly<{
    assignedPrimary?: boolean;
    attachmentFormat?: "legacy" | "current";
    agentFiles?: TaskAgentFiles;
    branchContinuation?: BranchContinuationWitnessV1 | null;
  }>,
): Promise<ResolvedTaskLaunchSettings> {
  if (
    !authority.serverSource &&
    !authority.predecessorHandoff &&
    authority[sourceHandoffAuthority] &&
    authority.handoffOriginalRun &&
    request.agentId
  )
    return resolveInteractiveTaskAgentHandoffSettings(
      db,
      task,
      project,
      request,
      authority.handoffOriginalRun,
      options,
    );
  if (!authority.serverSource)
    return resolveTaskLaunchSettings(
      db,
      task,
      project,
      request,
      captureDelivery,
      flowAssets,
      { ...options, helperAuxiliary: authority.helperAuxiliary },
    );
  const settings = await resolveSourceTaskLaunchSettings(
    db,
    task,
    project,
    request,
    authority.serverSource,
    captureDelivery,
    { ...options, helperAuxiliary: authority.helperAuxiliary },
    flowAssets,
  );

  return settings;
}

async function resolveSourceTaskLaunchSettings(
  db: Db,
  task: typeof tasks.$inferSelect,
  project: typeof projects.$inferSelect,
  request: Partial<TaskLaunchV2Request>,
  source: TaskLaunchServerSource,
  captureDelivery?: PackageDeliveryCapture,
  options?: {
    assignedPrimary?: boolean;
    attachmentFormat?: "legacy" | "current";
    agentFiles?: TaskAgentFiles;
    helperAuxiliary?: boolean;
    branchContinuation?: BranchContinuationWitnessV1 | null;
  },
  flowAssets?: TaskLaunchFlowAssetsSnapshot,
): Promise<ResolvedTaskLaunchSettings> {
  if (source.snapshot.execution.agentId && !source.snapshot.execution.flowId)
    return resolveServerAgentTaskLaunchSettings(
      db,
      task,
      project,
      request,
      source.snapshot,
      options,
    );
  if (["budget_restart", "agent_retry"].includes(source.snapshot.kind))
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

  return resolveServerFlowLaunchSettings(
    db,
    task,
    project,
    sourceFlowSelection(request, source),
    source.snapshot,
    captureDelivery,
  );
}

async function resolvePreparedSettingsForAuthority(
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
  )
    throw launchRefusal("launch_source_unavailable", "PRECONDITION");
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
  const retryPlacement = source.snapshot.kind === "agent_retry"
    ? await handoffPlacement(db, current.project, current.task.id, parsed.data)
    : null;
  const settings = await resolveSourceTaskLaunchSettings(
    db,
    current.task,
    current.project,
    retryPlacement ? { ...parsed.data, placement: retryPlacement } : parsed.data,
    source,
    undefined,
    { assignedPrimary: source.snapshot.kind === "agent_retry" && (await retrySourceRole(
      db, current.project.id, parsed.data, source.snapshot.id,
    )) === "primary" },
  );
  if (retryPlacement)
    return {
      ...parsed.data,
      expectedSettingsToken: placementToken(settings.resolutionToken, current.project, retryPlacement),
    };
  const flowAssets =
    settings.kind === "flow"
      ? settings.flowAssets ?? await captureTaskLaunchFlowAssets(db, {
          flowRevisionId: settings.flowRevisionId,
        })
      : null;
  const placement = await resolveTaskLaunchPlacement(
    db,
    current.project,
    parsed.data.executionHostId,
    settings.kind === "agent" ? settings.agentSnapshot?.sharedRoot?.address?.hostId : undefined,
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

function serverTaskLaunchAuthority(
  source: TaskLaunchServerSource,
  request: TaskLaunchRequest,
  audit?: TaskLaunchAuditContext,
): LaunchAcceptanceAuthority {
  assertTaskLaunchServerSource(source);
  if (["budget_restart", "agent_retry"].includes(source.snapshot.kind))
    throw launchRefusal("launch_interactive_origin_required", "PRECONDITION");
  if (request.taskId !== source.snapshot.taskId)
    throw launchRefusal("launch_source_unavailable", "PRECONDITION");
  const assert = async (connection: Db, projectId: string): Promise<void> => {
    if (projectId !== source.snapshot.projectId)
      throw launchRefusal("launch_source_unavailable", "PRECONDITION");
    await assertStoredTaskLaunchServerSource(connection, source.snapshot);
  };

  return {
    [launchAuthority]: true,
    recordSuccessAudit: audit?.recordSuccessAudit,
    basisKind: "automatic",
    serverSource: source,
    operation: source.snapshot.kind === "ralph_retry" ? "retry" : "launch",
    reservationLane: source.snapshot.execution.allowConcurrent
      ? "concurrent"
      : "ordinary",
    replacesIntentId: null,
    expectedStateVersion: null,
    principalKind: "system",
    principalId: `${source.snapshot.kind}:${source.snapshot.id}`,
    actorUserId: null,
    launchSource:
      source.snapshot.kind === "ralph_retry" ? "retry" : "scheduler",
    actor: { type: "system", id: null },
    assertVisibility: assert,
    assert,
    admit: async (connection, task, settings, currentBaseCommit) =>
      task.qualificationMode === "execution_child"
        ? {
            kind: "execution_child",
            parent: await taskExecutionChildAdmissionProof(
              connection,
              task.projectId,
              task.id,
            ),
          }
        : automaticTaskLaunchBasis(
            connection,
            task,
            settings,
            currentBaseCommit,
          ),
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

/** Closed producer adapters retain source identity while current qualification supplies automated admission. */
export async function acceptServerTaskLaunch(
  db: Db,
  source: TaskLaunchServerSource,
  request: TaskLaunchRequest,
  requestKey: string,
  audit?: TaskLaunchAuditContext,
): Promise<TaskLaunchReceipt> {
  return acceptTaskLaunch(
    db,
    serverTaskLaunchAuthority(source, request, audit),
    request,
    requestKey,
  );
}

/**
 * The predecessor keeps its reservation until the successor is ready to be
 * inserted. Verify placement before transfer without publishing pending work
 * that would race the predecessor or outlive a refused handoff.
 */
async function handoffPlacement(
  db: Db,
  project: typeof projects.$inferSelect,
  taskId: string,
  request: Partial<TaskLaunchRequest>,
): Promise<TaskLaunchPlacementPolicy | null> {
  if (!request.relaunchOfRunId) throw launchRefusal("launch_handoff_source_required");
  const [owned] = await db.select({ hostId: workspaces.executionHostId })
    .from(workspaces)
    .innerJoin(runs, eq(runs.id, workspaces.runId))
    .where(and(
      eq(runs.id, request.relaunchOfRunId),
      eq(runs.taskId, taskId),
      eq(runs.projectId, project.id),
      eq(workspaces.ownershipKind, "host_owned"),
    ));
  if (!owned && !(await requiresVersionedTaskLaunchPlacement(db, project, request.executionHostId)))
    return null;
  if (owned && !owned.hostId) throw launchRefusal("host_ineligible", "PRECONDITION");
  const policy = await resolvePolicy(db, project, { executionHostId: owned?.hostId ?? request.executionHostId });

  await assertPinnedPolicyScope(db, project, policy);
  return policy;
}

export async function taskLaunchHandoffSettingsToken(
  db: Db,
  taskId: string,
  selection: Partial<TaskLaunchRequest>,
  branchContinuation?: BranchContinuationWitnessV1 | null,
  options?: Readonly<{ helperAuxiliary?: boolean }>,
): Promise<string> {
  return (await taskLaunchHandoffSettingsPreview(db, taskId, selection, branchContinuation, options)).settingsToken;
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
    db, taskId, placement ? { ...selection, placement } : selection, undefined, { ...options, branchContinuation },
  );
  const settingsToken = placement
    ? placementToken(preview.metadataToken, preview.project, placement)
    : bindTaskLaunchPlacementToken(
        preview.metadataToken,
        await resolveTaskLaunchPlacement(db, preview.project, selection.executionHostId),
      );

  return {
    settingsToken,
    baseBranch: preview.resolvedAgentBase,
    deliveryPolicy: preview.resolvedAgentDeliveryPolicy,
  };
}

/** A retry or transfer must accept its envelope and intent in the same transaction. */
function needsAtomicSource(authority: LaunchAcceptanceAuthority): boolean {
  return authority[sourceHandoffAuthority] === true ||
    authority.serverSource?.snapshot.kind === "agent_retry";
}

async function verifyHandoffSource(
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
    authority.serverSource?.snapshot.kind === "agent_retry" ? authority.serverSource.snapshot : undefined,
    {
      branchContinuation: authority.returnContext?.branchContinuation,
      helperAuxiliary: authority.helperAuxiliary,
    },
  );

  if (placementToken(preview.metadataToken, project, placement) !== request.expectedSettingsToken)
    throw launchRefusal("launch_settings_changed");
  const sourceOptions = { requiresRepositorySource: preview.resolvedWorkspace !== "none" };
  const hosts = await launchSourceHostIds(db, project.id, placement, sourceOptions);

  for (const hostId of hosts) {
    try {
      const sourceHost = await readLaunchSourceHost(db, project.id, hostId, sourceOptions);

      return {
        requestId: randomUUID(),
        stateVersion: 1n,
        payloadDigest,
        sourceRevision: project.executionHostSourceRevision.toString(),
        metadataToken: preview.metadataToken,
        sourceHost,
        placement,
        ...(preview.isolationCapture ? { isolation: taskIsolationWitness(preview.isolationCapture) } : {}),
      };
    } catch (error) {
      if (!isMaisterError(error) || error.code !== "EXECUTOR_UNAVAILABLE" || placement.kind === "pinned")
        throw error;
      log.debug({ projectId: project.id, hostId, code: error.code }, "handoff source unavailable");
    }
  }
  throw launchRefusal("launch_source_host_unavailable", "PRECONDITION");
}

/** Only a validated retry or handoff can inherit an auxiliary execution role. */
async function retryExecutionAuthority(
  db: Db,
  projectId: string,
  authority: LaunchAcceptanceAuthority,
  request: TaskLaunchRequest,
): Promise<LaunchAcceptanceAuthority> {
  const source = authority.serverSource?.snapshot;
  const retrySourceId = source?.kind === "agent_retry"
    ? source.id
    : source?.kind === "budget_restart"
      ? request.relaunchOfRunId
      : authority.handoffOriginalRun?.id;

  if (!retrySourceId) return authority;
  const role = await retrySourceRole(db, projectId, request, retrySourceId);
  if (role !== "auxiliary") return authority;
  log.debug({ taskId: request.taskId, retrySourceId }, "[FIX:P19] retained auxiliary retry ownership");
  return { ...authority, helperAuxiliary: true };
}

async function retrySourceRole(
  db: Db,
  projectId: string,
  request: TaskLaunchRequest,
  retrySourceId: string,
): Promise<Run["executionRole"]> {
  if (retrySourceId !== request.relaunchOfRunId)
    throw launchRefusal("launch_source_changed", "PRECONDITION");
  const [predecessor] = await db.select({
    role: runs.executionRole, flowId: runs.flowId, agentId: runs.agentId, kind: runs.runKind,
  }).from(runs).where(and(
    eq(runs.id, retrySourceId), eq(runs.taskId, request.taskId), eq(runs.projectId, projectId),
  ));

  if (!predecessor) throw launchRefusal("launch_source_changed", "PRECONDITION");
  if (predecessor.role !== "auxiliary") return predecessor.role;
  const sameTarget = predecessor.kind === "flow"
    ? request.flowId === predecessor.flowId
    : request.agentId === predecessor.agentId;

  if (!sameTarget) throw launchRefusal("launch_source_changed", "PRECONDITION");
  return predecessor.role;
}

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

  if (!parsed.success || requestKey.length < 1 || requestKey.length > 256)
    throw launchRefusal("launch_request_invalid", "CONFIG");
  const request: TaskLaunchRequest = parsed.data;
  const payloadDigest = storedSource?.payloadDigest ?? taskLaunchPayloadDigest(authority, request);
  const initial = await scopedTask(db, request.taskId);

  try {
    await authority.assertVisibility(db, initial.project.id);
  } catch (error) {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED")
      throw launchRefusal("launch_not_found", "PRECONDITION");
    throw error;
  }
  if (authority.serverSource)
    await authority.serverSource.assertCurrent(
      db,
      authority.serverSource.snapshot,
    );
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

  if (replay)
    return {
      kind: "replayed",
      receipt: replay,
      projectId: initial.project.id,
      payloadDigest,
    };
  const executionAuthority = await retryExecutionAuthority(db, initial.project.id, authority, request);
  const verifiedSource = needsAtomicSource(executionAuthority)
    ? await verifyHandoffSource(db, initial.project, request, payloadDigest, executionAuthority)
    : storedSource;

  if (!verifiedSource?.isolation)
    await assertLaunchIsolationBeforePreparation(db, {
      projectId: initial.project.id,
      runnerIds: request.runnerId ? [request.runnerId] : [],
      allowOptionalCapture: true,
    });
  if (!verifiedSource && authority.reservationLane === "ordinary")
    await assertLegacyTaskLaunchPlacement(db, initial.project, request.executionHostId);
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

  if (initial.task.revision !== request.expectedTaskRevision)
    throw launchRefusal("launch_input_changed");
  if (
    request.relaunchOfRunId &&
    authority.reservationLane === "ordinary" &&
    authority[sourceHandoffAuthority] !== true
  )
    await captureTaskLaunchRelaunchSource(db, {
      sourceRunId: request.relaunchOfRunId,
      projectId: initial.project.id,
      taskId: initial.task.id,
    });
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
      branchContinuation: acceptanceAuthority.returnContext?.branchContinuation ?? null,
    },
  );
  const flowAssets =
    target.kind === "flow"
      ? target.flowAssets ?? await captureTaskLaunchFlowAssets(db, {
          flowRevisionId: target.flowRevisionId,
        })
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

  const placement = verifiedSource ? null : await resolveTaskLaunchPlacement(
    db,
    initial.project,
    request.executionHostId,
    resolved.kind === "agent" ? resolved.agentSnapshot?.sharedRoot?.address?.hostId : undefined,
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
        verifiedSource.sourceRevision !== initial.project.executionHostSourceRevision.toString()
      : bindTaskLaunchPlacementToken(resolved.resolutionToken, placement) !== request.expectedSettingsToken
  )
    throw launchRefusal("launch_settings_changed");
  const requiresFlowIsolation =
    resolved.kind === "flow" &&
    (resolved.sessions.some(
      ({ isolationDecision }) => isolationDecision?.required,
    ) ||
      Boolean(resolved.isolationWorkspaceDecision?.required));

  if (verifiedSource?.isolation && requiresFlowIsolation) {
    assertProtectedFlowLaunchAuthority(acceptanceAuthority);
    if (resolved.capabilityBundles?.length)
      throw launchRefusal("launch_isolation_unavailable", "PRECONDITION");
    await assertProtectedTaskLaunchPlacement(
      db,
      initial.project.id,
      resolved,
      verifiedSource,
    );
  }
  const sourceHostId = verifiedSource?.sourceHost.hostId ?? placement?.selection.effectiveExecutionHostId;
  const { baseCommit, currentBaseCommit: resourceCommit } = await resolveTaskLaunchBase(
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
    launchRequiresRepositorySource(resolved.workspace, acceptanceAuthority.basisKind, initial.task.qualificationMode)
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
    await lockTaskLaunchReservation(tx, request.taskId);

    return applyPreparedTaskLaunch(tx, prepared);
  });
}

/** Check the locked task after replay and any atomic predecessor cancellation.
 * Only the automatic primary just retired by this transaction can transfer
 * its own arm, including across successive replacements. */
export async function assertAutomaticArmAvailable(
  tx: Db, taskId: string, predecessorId: string | null,
): Promise<void> {
  const [cancelled] = await tx.select({ id: tasks.id }).from(tasks)
    .where(and(
      eq(tasks.id, taskId),
      cancelledAutomaticArmPredicate(),
      predecessorId ? not(cancelledAutomaticArmPredicate(predecessorId)) : undefined,
    ));

  if (cancelled) {
    log.warn({ taskId, predecessorId }, "task-launch-automatic-arm-consumed");
    throw launchRefusal("launch_automation_not_armed", "PRECONDITION");
  }
}

/** Caller owns scoped key and task reservation, then any predecessor run/assignment/intent rows. */
export async function applyPreparedTaskLaunch(
  tx: Db,
  prepared: PreparedTaskLaunch,
): Promise<TaskLaunchReceipt> {
  assertUpgradeMaintenanceAllows("run_admission");
  if (
    prepared[launchPreparation] !== true ||
    prepared.authority[launchAuthority] !== true
  )
    throw launchRefusal("launch_manual_authority_required", "PRECONDITION");
  if (
    prepared.authority[sourceHandoffAuthority] &&
    !prepared.authority.serverSource &&
    !prepared.authority.predecessorHandoff
  )
    throw launchRefusal("launch_handoff_source_required", "PRECONDITION");
  const {
    authority,
    requestKey,
    request,
    payloadDigest,
    projectId,
    resolved,
    baseCommit,
  } = prepared;

  if (authority.serverSource)
    await assertStoredTaskLaunchServerSource(
      tx,
      authority.serverSource.snapshot,
    );
  if (resolved.flowPublicationRequired && !resolved.flowPublicationGrant)
    throw launchRefusal("flow_publication_grant_required", "PRECONDITION");
  if (
    (resolved.flowPublicationGrant || resolved.autonomousCompletionGrant) &&
    authority.principalKind !== "session_user"
  )
    throw launchRefusal("flow_publication_session_required", "PRECONDITION");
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

  const [locked] = await tx
    .select()
    .from(tasks)
    .where(eq(tasks.id, request.taskId))
    .for("update");

  if (!locked || locked.projectId !== projectId)
    throw launchRefusal("launch_task_missing", "PRECONDITION");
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
  if (authority.reservationLane === "ordinary") {
    await assertNoPendingSourceReservation(tx, locked.id, prepared.verifiedSource?.requestId);
    await assertNoReopenedPrimaryReviewRun(tx, locked.id, prepared.verifiedSource?.requestId);
    const [reserved] = await tx
      .select({
        id: taskLaunchIntents.id,
        runId: taskLaunchIntents.runId,
        basis: taskLaunchIntents.basis,
      })
      .from(taskLaunchIntents)
      .where(
        and(
          eq(taskLaunchIntents.taskId, locked.id),
          eq(taskLaunchIntents.reservationLane, "ordinary"),
          inArray(taskLaunchIntents.state, ACTIVE_INTENT_STATES),
        ),
      )
      .limit(1);

    if (reserved)
      throw taskLaunchReservationConflict({
        intentId: reserved.id,
        runId: reserved.runId,
        basis: reserved.basis.kind,
      });
    const [liveRun] = await tx
      .select({
        id: runs.id,
        intentId: runs.taskLaunchIntentId,
        admission: runs.taskAdmissionSnapshot,
      })
      .from(runs)
      .where(
        and(
          eq(runs.taskId, locked.id),
          sql`${runs.agentKind} IS DISTINCT FROM 'operational'`,
          sql`${runs.executionRole} IS DISTINCT FROM 'auxiliary'`,
          sql`NOT EXISTS (
            SELECT 1 FROM task_launch_intents owner
            WHERE owner.id = ${runs.taskLaunchIntentId}
              AND owner.reservation_lane <> 'ordinary'
          )`,
          sql`(${runs.taskAdmissionSnapshot}->>'version'='3' AND ${runs.taskAdmissionSnapshot}->>'mode'='execution_child' AND ${runs.taskAdmissionSnapshot}->>'scope'='consensus_draft') IS DISTINCT FROM TRUE`,
          inArray(runs.status, ACTIVE_RUN_STATUSES),
        ),
      )
      .limit(1);

    if (liveRun)
      throw taskLaunchReservationConflict({
        intentId: liveRun.intentId,
        runId: liveRun.id,
        basis:
          liveRun.admission?.version === 2
            ? liveRun.admission.basis
            : "historical",
      });
  }
  if (authority.principalKind === "system" && authority.principalId === "scheduler" &&
      requestKey.startsWith("qualification:"))
    assertAutomaticRequestKey(locked, requestKey, authority.schedulerClaim);
  if (
    (prepared.verifiedSource?.qualificationId &&
      locked.currentQualificationId !== prepared.verifiedSource.qualificationId) ||
    (prepared.verifiedSource?.attemptNumber !== undefined &&
      locked.attemptNumber !== prepared.verifiedSource.attemptNumber)
  )
    throw launchRefusal("qualification_stale", "PRECONDITION");
  if (locked.revision !== request.expectedTaskRevision)
    throw launchRefusal("launch_input_changed");
  if (authority.basisKind === "automatic" && authority.operation !== "retry" &&
      !authority.serverSource && !prepared.verifiedSource)
    await assertAutomaticArmAvailable(tx, locked.id, authority.replacesIntentId);
  if (
    authority.basisKind !== "manual" &&
    ["Done", "Abandoned"].includes(locked.status)
  )
    throw launchRefusal("target_terminal", "PRECONDITION");
  if (locked.queuePaused) throw launchRefusal("queue_paused", "PRECONDITION");
  if ((await countOpenBlockingClarifications(locked.id, tx)) > 0)
    throw launchRefusal("clarification_pending", "PRECONDITION");
  if ((await getOpenRelationBlockers([locked.id], tx)).get(locked.id)?.length)
    throw launchRefusal("blocked", "PRECONDITION");
  const beforeConfiguration = await scopedTask(tx, locked.id);
  if (!prepared.verifiedSource && authority.reservationLane === "ordinary")
    await assertLegacyTaskLaunchPlacement(tx, beforeConfiguration.project, request.executionHostId);
  const placement = prepared.verifiedSource ? null : await resolveTaskLaunchPlacement(
    tx,
    beforeConfiguration.project,
    request.executionHostId,
    resolved.kind === "agent" ? resolved.agentSnapshot?.sharedRoot?.address?.hostId : undefined,
  );
  if (retryDigest(placement) !== retryDigest(prepared.placement))
    throw launchRefusal("launch_settings_changed");
  if (prepared.verifiedSource &&
    prepared.verifiedSource.sourceRevision !== beforeConfiguration.project.executionHostSourceRevision.toString())
    throw launchRefusal("launch_workspace_changed", "PRECONDITION");
  if (prepared.verifiedSource) {
    if (needsAtomicSource(authority)) {
      const policy = await handoffPlacement(tx, beforeConfiguration.project, locked.id, request);

      if (!policy || placementToken(prepared.verifiedSource.metadataToken, beforeConfiguration.project, policy) !== request.expectedSettingsToken)
        throw launchRefusal("launch_settings_changed");
    }
    await assertLaunchSourceHostCurrent(
      tx,
      projectId,
      prepared.verifiedSource.sourceHost,
      { requiresRepositorySource: launchRequiresRepositorySource(
        resolved.workspace, authority.basisKind, locked.qualificationMode,
      ) },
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

  if (currentResolution.resolutionToken !== prepared.metadataToken)
    throw launchRefusal("launch_settings_changed");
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

  const { flowId: persistedFlowId, targetRevision: nextTargetRevision } =
    projectFlowLaunchTarget(locked, beforeConfiguration.project.mainBranch, request, resolved.flowId);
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
  let launchTask = locked;

  if (
    resolved.kind === "flow" &&
    !authority.serverSource &&
    authority.reservationLane === "ordinary" &&
    retryDigest(configuration) !== retryDigest(previousConfiguration)
  ) {
    await authority.assert(tx, locked.projectId, ["launchRun", "editTask"]);
    const flowAssigned = persistedFlowId !== locked.flowId;

    [launchTask] = await tx
      .update(tasks)
      .set({
        ...configuration,
        ...(flowAssigned
          ? { targetRevision: nextTargetRevision, targetSource: "explicit" }
          : {}),
        revision: locked.revision + 1,
      })
      .where(eq(tasks.id, locked.id))
      .returning();

    if (flowAssigned && persistedFlowId !== null) {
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
  }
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
  )
    throw launchRefusal("launch_settings_changed");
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
    )
      throw launchRefusal("launch_isolation_unavailable", "PRECONDITION");
    const currentWitness = lockedTaskIsolationWitness(
      isolationSettings,
      capture ?? null,
    );
    if (
      retryDigest(currentWitness ?? null) !==
      retryDigest(expectedIsolation ?? null)
    )
      throw launchRefusal("launch_settings_changed");
  } else if (isolationSettings.admissionState === "prepare") {
    if (
      settings.isolationWorkspaceDecision !== undefined ||
      settings.sessions.some(
        ({ isolationDecision }) => isolationDecision !== undefined,
      )
    )
      throw launchRefusal("launch_isolation_unavailable", "PRECONDITION");
    capture = undefined;
  } else {
    // V1 task launch in active/drain: support only optional (required: false)
    // isolation decisions via a mirrored policy_version = 1 request envelope.
    capture = taskIsolationCapture(1, settings);
    if (
      !capture ||
      capture.slots.some(({ required }) => required) ||
      capture.workspace?.required
    )
      throw launchRefusal("launch_isolation_unavailable", "PRECONDITION");
    const witness = lockedTaskIsolationWitness(isolationSettings, capture);
    if (!witness) throw launchRefusal("launch_settings_changed");
    optionalMirrorWitness = witness;
    intentIsolationCaptureVersion = witness.version;
  }
  if (
    capture?.slots.some(({ required }) => required) ||
    capture?.workspace?.required
  ) {
    if (authority.principalKind !== "session_user" || authority.launchSource !== "api" ||
        !prepared.verifiedSource?.placement)
      throw launchRefusal("launch_isolation_unavailable", "PRECONDITION");
    if (settings.kind === "flow") assertProtectedFlowLaunchAuthority(authority);
    await assertProtectedTaskLaunchPlacement(tx, projectId, settings, prepared.verifiedSource);
  }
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
  )
    throw launchRefusal("launch_input_limit", "CONFIG");
  const basis = await authority.admit(
    tx,
    launchTask,
    settings,
    prepared.currentBaseCommit,
    prepared.recheckAgentFiles,
  );
  const executionWitness: TaskLaunchExecutionWitness | null = (() => {
    // The 0552 reservation and all its descendants retain one immutable
    // null witness. It can never authorize a newly assigned primary agent.
    if (prepared.verifiedSource?.reservationFormat === "legacy") {
      if (lockedTarget.isAssignedPrimaryAgent || request.expectedTargetRevision !== undefined)
        throw launchRefusal("assignment_changed");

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
  })();

  const intentId = prepared.verifiedSource?.requestId ?? randomUUID();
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
          requestedRef: authority.returnContext?.branchContinuation?.published.branch ?? settings.baseBranch,
          sourceRevision: witness.sourceRevision,
          preferenceRevision: beforeConfiguration.project.executionHostPreferenceRevision,
          metadataToken: witness.metadataToken,
          ...(witness.isolation ? { isolation: witness.isolation } : {}),
        },
      });
      const [created] = await tx.insert(taskLaunchRequests).values(envelope).onConflictDoNothing().returning({ id: taskLaunchRequests.id });

      if (!created) throw launchRefusal("launch_request_key_conflict");
      log.debug({ projectId, intentId, taskId: locked.id, hostId: witness.sourceHost.hostId }, "handoff source verified");
    }
    const [envelope] = await tx.update(taskLaunchRequests).set({
      state: "accepted", stateVersion: witness.stateVersion + 1n,
      sourceWitness: { commit: baseCommit, sourceRevision: witness.sourceRevision, ...witness.sourceHost },
    }).where(and(
      eq(taskLaunchRequests.id, witness.requestId),
      eq(taskLaunchRequests.policyVersion, 2),
      eq(taskLaunchRequests.stateVersion, witness.stateVersion),
      eq(taskLaunchRequests.state, "pending_source"),
      eq(taskLaunchRequests.payloadDigest, payloadDigest),
      sql`${taskLaunchRequests.requestWitness}->>'metadataToken' = ${witness.metadataToken}`,
      expectedIsolation
        ? and(eq(taskLaunchRequests.isolationCaptureVersion, expectedIsolation.version),
            sql`${taskLaunchRequests.requestWitness}->'isolation' = ${JSON.stringify(expectedIsolation)}::jsonb`)
        : sql`${taskLaunchRequests.isolationCaptureVersion} IS NULL AND ${taskLaunchRequests.requestWitness}->'isolation' IS NULL`,
      sql`(${taskLaunchRequests.policyKind} = 'anyEligible' OR ${taskLaunchRequests.policyHostId} = ${witness.sourceHost.hostId})`,
      sql`${taskLaunchRequests.sourceDeadline} > statement_timestamp()`,
    )).returning({ executionWitness: taskLaunchRequests.executionWitness });
    if (!envelope) throw launchRefusal("launch_request_state_changed");
    if (retryDigest(envelope.executionWitness) !== retryDigest(executionWitness))
      throw launchRefusal("launch_settings_changed");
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
        ? { acceptedAt: sql`greatest(clock_timestamp(), ${locked.launchArmedAt}::timestamptz)` }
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
  if (authority[launchAuthority] !== true)
    throw launchRefusal("launch_manual_authority_required", "PRECONDITION");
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

    if (prepared.kind === "prepared")
      return await commitPreparedTaskLaunch(db, prepared);

    return await commitTaskLaunchReplay(db, authority, prepared, requestKey);
  } catch (error) {
    const context = {
      taskId: request.taskId,
      principalKind: authority.principalKind,
    };

    if (isMaisterError(error))
      log.warn(
        { ...context, code: error.code, reason: error.details?.reason },
        "task-launch-refused",
      );
    else
      log.error(
        { ...context, ...queryErrorDiagnostics(error) },
        "task-launch-storage-failed",
      );
    throw error;
  }
}

/** Replays audit with current access in a short key-scoped transaction. */
export async function commitTaskLaunchReplay(
  db: Db,
  authority: LaunchAcceptanceAuthority,
  prepared: Extract<TaskLaunchPreparationOutcome, { kind: "replayed" }>,
  requestKey: string,
): Promise<TaskLaunchReceipt> {
  return db.transaction(async (tx) => {
    await acquireTaskLaunchKeyLock(tx, authority, prepared.projectId, requestKey);
    const replay = await replayTaskLaunch(
      tx,
      authority,
      prepared.projectId,
      requestKey,
      prepared.payloadDigest,
    );

    if (!replay) throw launchRefusal("launch_state_changed");
    await authority.recordSuccessAudit?.(tx, replay);

    return replay;
  });
}

/** Accept one explicit session action. No client-provided actor, source or flag can create its authority. */
export async function acceptInteractiveTaskLaunch(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  request: TaskLaunchRequest,
  requestKey: string,
): Promise<TaskLaunchReceipt> {
  return acceptTaskLaunch(
    db,
    interactiveTaskLaunchAuthority(principal),
    request,
    requestKey,
  );
}

/**
 * Helper launches invoked via `POST /api/projects/{slug}/agents/{agentId}/launch`
 * ALWAYS stay `auxiliary` even when the task is assigned to a project agent.
 */
export async function acceptInteractiveHelperAgentTaskLaunch(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  request: TaskLaunchRequest,
  requestKey: string,
): Promise<TaskLaunchReceipt> {
  return acceptTaskLaunch(
    db,
    { ...interactiveTaskLaunchAuthority(principal), helperAuxiliary: true },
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
  if (!request.relaunchOfRunId)
    throw launchRefusal("launch_source_unavailable", "PRECONDITION");
  if (!source && !predecessorHandoff && request.agentId && !originalRun)
    throw launchRefusal("launch_handoff_source_required", "PRECONDITION");
  if (
    predecessorHandoff &&
    predecessorHandoff.predecessorRunId !== request.relaunchOfRunId
  )
    throw launchRefusal("launch_source_unavailable", "PRECONDITION");
  const authority = interactiveTaskLaunchAuthority(principal);

  if (source) {
    assertTaskLaunchServerSource(source);
    if (
      source.snapshot.taskId !== request.taskId ||
      source.snapshot.kind !== "budget_restart"
    )
      throw launchRefusal("launch_source_unavailable", "PRECONDITION");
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

/** A real session decision can select a database-owned Flow-driving facade without becoming automation. */
export async function acceptInteractiveSourceTaskLaunch(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  source: TaskLaunchServerSource,
  request: TaskLaunchRequest,
  requestKey: string,
): Promise<TaskLaunchReceipt> {
  assertTaskLaunchServerSource(source);
  if (
    source.snapshot.kind !== "agent_trigger" ||
    source.snapshot.taskId !== request.taskId
  )
    throw launchRefusal("launch_source_authority_required", "PRECONDITION");
  const authority = interactiveTaskLaunchAuthority(principal);

  return acceptTaskLaunch(
    db,
    { ...authority, serverSource: source },
    request,
    requestKey,
  );
}

/** A task agent retry is a fresh session decision; the failed run supplies provenance, never a permanent grant. */
export async function acceptInteractiveAgentTaskRetry(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  source: TaskLaunchServerSource,
  request: TaskLaunchRequest,
  requestKey: string,
): Promise<TaskLaunchReceipt> {
  assertTaskLaunchServerSource(source);
  if (
    source.snapshot.kind !== "agent_retry" ||
    source.snapshot.taskId !== request.taskId
  )
    throw launchRefusal("launch_source_authority_required", "PRECONDITION");
  const authority = interactiveTaskLaunchAuthority(principal);

  return acceptTaskLaunch(
    db,
    {
      ...authority,
      serverSource: source,
      operation: "retry",
      launchSource: "retry",
    },
    request,
    requestKey,
  );
}

/** Explicit session relaunch has its own lane; normal clicks and bearer callers cannot select it. */
export async function acceptConcurrentInteractiveTaskLaunch(
  db: Db,
  principal: InteractiveTaskLaunchPrincipal,
  request: TaskLaunchRequest,
  requestKey: string,
): Promise<TaskLaunchReceipt> {
  const authority = interactiveTaskLaunchAuthority(principal);

  return acceptTaskLaunch(
    db,
    { ...authority, reservationLane: "concurrent" },
    request,
    requestKey,
  );
}

export async function acceptTokenTaskLaunch(
  db: Db,
  principal: TokenTaskLaunchPrincipal,
  request: TaskLaunchRequest,
  requestKey: string,
  audit?: TaskLaunchAuditContext,
): Promise<TaskLaunchReceipt> {
  assertTokenTaskLaunchPrincipal(principal);
  log.debug(
    { tokenId: principal.origin.tokenId },
    "task-launch-token-authenticating",
  );
  try {
    await assertTaskLaunchTokenAuthentication(db, principal);
  } catch (error) {
    if (isMaisterError(error))
      log.warn(
        {
          tokenId: principal.origin.tokenId,
          code: error.code,
          reason: error.details?.reason,
        },
        "task-launch-token-authentication-refused",
      );
    else
      log.error(
        { tokenId: principal.origin.tokenId, ...queryErrorDiagnostics(error) },
        "task-launch-token-authentication-failed",
      );
    throw error;
  }

  return acceptTaskLaunch(
    db,
    tokenTaskLaunchAuthority(principal, audit),
    request,
    requestKey,
  );
}

/** A bearer constructor preserves automated admission even when the token has a human owner. */
export function tokenTaskLaunchAuthority(
  principal: TokenTaskLaunchPrincipal,
  audit?: TaskLaunchAuditContext,
): LaunchAcceptanceAuthority {
  assertTokenTaskLaunchPrincipal(principal);
  const actorUserId = taskLaunchTokenActorUserId(principal.origin);

  return {
    [launchAuthority]: true,
    basisKind: "automatic",
    operation: "launch",
    reservationLane: "ordinary",
    replacesIntentId: null,
    expectedStateVersion: null,
    principalKind: "project_token",
    principalId: principal.origin.tokenId,
    actorUserId,
    launchSource: "api",
    actor: actorUserId
      ? { type: "user", id: actorUserId }
      : principal.origin.agentId
        ? { type: "agent", id: principal.origin.agentId }
        : { type: "system", id: null },
    assertVisibility: (tx, projectId) =>
      assertTaskLaunchTokenVisibility(tx, principal, projectId),
    assert: (tx, projectId, actions) =>
      assertTaskLaunchTokenAuthority(tx, principal, projectId, actions),
    admit: async (tx, task, settings, currentBaseCommit, agentFiles) => ({
      ...(await armedAutomaticTaskLaunchBasis(
        tx,
        task,
        settings,
        currentBaseCommit,
        agentFiles,
      )),
      origin: principal.origin,
    }),
    recordSuccessAudit: audit?.recordSuccessAudit,
  };
}

/** Internal constructor; session proof stays opaque even to other launch adapters. */
export function interactiveTaskLaunchAuthority(
  principal: InteractiveTaskLaunchPrincipal,
): LaunchAcceptanceAuthority {
  assertInteractiveTaskLaunchPrincipal(principal);
  return sessionTaskLaunchAuthority(principal.userId);
}

function sessionTaskLaunchAuthority(userId: string): LaunchAcceptanceAuthority {
  return {
    [launchAuthority]: true,
    basisKind: "manual",
    operation: "launch",
    reservationLane: "ordinary",
    replacesIntentId: null,
    expectedStateVersion: null,
    principalKind: "session_user",
    principalId: userId,
    actorUserId: userId,
    launchSource: "api",
    actor: { type: "user", id: userId },
    assertVisibility: (tx, projectId) =>
      assertTaskLaunchReadAuthority(tx, projectId, userId),
    assert: (tx, projectId, actions) =>
      assertTaskLaunchUserAuthority(tx, projectId, userId, actions),
    admit: async (_tx, task) => {
      if (isManualTriageHold(task)) throw launchRefusal("launch_task_held");

      return { kind: "manual", userId };
    },
  };
}

export async function promoteStoredTaskLaunch(
  db: Db,
  request: TaskLaunchRequest,
  witness: VerifiedTaskLaunchSource,
  serverSource?: TaskLaunchServerSource,
): Promise<TaskLaunchReceipt | null> {
  const [row] = await db.select().from(taskLaunchRequests).where(and(
    eq(taskLaunchRequests.id, witness.requestId),
    eq(taskLaunchRequests.policyVersion, 2),
    eq(taskLaunchRequests.stateVersion, witness.stateVersion),
    eq(taskLaunchRequests.state, "pending_source"),
    inArray(taskLaunchRequests.principalKind, ["session_user", "project_token", "system"]),
    inArray(taskLaunchRequests.operation, ["launch", "replace"]),
    eq(taskLaunchRequests.taskId, request.taskId),
    eq(taskLaunchRequests.payloadDigest, witness.payloadDigest),
    sql`${taskLaunchRequests.sourceDeadline} > statement_timestamp()`,
  ));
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
    decision = tokenTaskLaunchAuthority(await storedTaskLaunchTokenPrincipal(db, row.id));
  }
  const authority = { ...decision, operation: row.operation, reservationLane: row.reservationLane };
  const verifiedWitness: VerifiedTaskLaunchSource = {
    ...witness,
    reservationFormat: row.executionWitness === null ? "legacy" : "current",
    placement: witness.placement ?? (row.policyKind === "pinned" && row.policyHostId
      ? { kind: "pinned", executionHostId: row.policyHostId }
      : { kind: "anyEligible" }),
  };
  const prepared = await prepareTaskLaunchRequest(db, authority, request, row.requestKey, verifiedWitness);
  return prepared.kind === "prepared" ? commitPreparedTaskLaunch(db, prepared) : prepared.receipt;
}

/** Replays resolve before this guard so retained v1 operation receipts stay readable. */
export async function assertLegacyTaskLaunchPlacement(
  db: Db,
  project: Pick<
    typeof projects.$inferSelect,
    "executionHostAutoPlacement" | "defaultExecutionHostId"
  > & { sourceKind?: "local" | "remote" },
  requestedHostId?: string,
): Promise<void> {
  if (await requiresVersionedTaskLaunchPlacement(db, project, requestedHostId))
    throw launchRefusal("launch_policy_requires_v2");
}

export async function requiresVersionedTaskLaunchPlacement(
  db: Db,
  project: Pick<
    typeof projects.$inferSelect,
    "executionHostAutoPlacement" | "defaultExecutionHostId"
  > & { sourceKind?: "local" | "remote" },
  requestedHostId?: string,
): Promise<boolean> {
  if (project.sourceKind === "remote") return true;
  const hostId = requestedHostId ?? project.defaultExecutionHostId;
  if (!hostId) return project.executionHostAutoPlacement;
  const [host] = await db.select({ transport: executionHosts.transport }).from(executionHosts)
    .where(eq(executionHosts.id, hostId));
  return host?.transport.kind === "outbound";
}

/** Scheduler-owned root admission. An existing manual intent never arms this operation. */
export async function acceptAutomaticTaskLaunch(
  db: Db,
  request: TaskLaunchRequest,
  requestKey: string,
  schedulerClaim?: C2ClaimGuard,
): Promise<TaskLaunchReceipt> {
  return acceptTaskLaunch(db, { ...schedulerTaskLaunchAuthority(), schedulerClaim }, request, requestKey);
}

export function schedulerTaskLaunchAuthority(): LaunchAcceptanceAuthority {
  return {
      [launchAuthority]: true,
      basisKind: "automatic",
      operation: "launch",
      reservationLane: "ordinary",
      replacesIntentId: null,
      expectedStateVersion: null,
      principalKind: "system",
      principalId: "scheduler",
      actorUserId: null,
      launchSource: "scheduler",
      actor: { type: "system", id: null },
      assertVisibility: async () => {},
      assert: async (tx, projectId) => {
        const [project] = await tx
          .select()
          .from(projects)
          .where(eq(projects.id, projectId));

        if (!project || project.archivedAt)
          throw new MaisterError(
            "UNAUTHORIZED",
            "Automatic launch project is unavailable",
            {
              details: { reason: "launch_authority_revoked" },
            },
          );
      },
      admit: armedAutomaticTaskLaunchBasis,
  };
}
