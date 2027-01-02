import "server-only";

import type { ProjectAction } from "@/lib/authz";
import type { PackageDeliveryCapture } from "@/lib/capabilities/capture-package-delivery";
import type { Run } from "@/lib/db/schema";
import type { DomainEventActor } from "@/lib/domain-events/outbox";
import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchPlacement } from "@/lib/execution-host/project-preference";
import type { C2ClaimGuard } from "@/lib/scheduler/c2-eligibility";
import type { BranchContinuationWitnessV1 } from "@/lib/workbench-git/branch-continuation";
import type { InteractiveTaskLaunchPrincipal } from "./admission-types";
import type { PredecessorHandoffWitness } from "./execution-witness-types";
import type { TaskAgentFiles } from "./launch-agent-files";
import type { TaskLaunchFlowAssetsSnapshot } from "./launch-flow-assets";
import type { TaskIsolationWitness } from "./launch-isolation-capture";
import type { TaskLaunchAuditContext } from "./launch-receipt-types";
import type { ResolvedTaskLaunchSettings } from "./launch-resolution";
import type {
  TaskLaunchPlacementPolicy,
  TaskLaunchRequest,
} from "./launch-schema";
import type { TaskLaunchServerSource } from "./launch-server-source";
import type { LaunchSourceHost } from "./launch-source-authority";
import type { TokenTaskLaunchPrincipal } from "./launch-token";
import type {
  TaskLaunchBasis,
  TaskLaunchReceipt,
  TaskLaunchReturnContext,
  TaskLaunchSettingsSnapshot,
} from "./launch-types";

import { eq } from "drizzle-orm";

import { retryDigest } from "@/lib/agents/retry-digest";
import {
  executionHosts,
  projects,
  taskLaunchIntents,
  tasks,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { launchRefusal } from "@/lib/tasks/launch-refusal";
import { assertInteractiveTaskLaunchPrincipal } from "./admission-types";
import {
  assertTaskLaunchReadAuthority,
  assertTaskLaunchUserAuthority,
} from "./launch-authority";
import {
  armedAutomaticTaskLaunchBasis,
  automaticTaskLaunchBasis,
} from "./launch-automatic";
import {
  assertStoredTaskLaunchServerSource,
  assertTaskLaunchServerSource,
} from "./launch-server-source";
import {
  assertTaskLaunchTokenAuthority,
  assertTaskLaunchTokenVisibility,
  assertTokenTaskLaunchPrincipal,
  taskLaunchTokenActorUserId,
} from "./launch-token";
import { isManualTriageHold } from "./manual-launch-hold";
import { taskExecutionChildAdmissionProof } from "./qualification-admission";

export type { TaskLaunchAuditContext };

export const launchAuthority = Symbol("server task launch authority");
export const sourceHandoffAuthority = Symbol("interactive source terminal handoff");
export const launchPreparation = Symbol("prepared task launch");

export async function scopedTask(db: Db, taskId: string) {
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

export type TaskLaunchPreparationOutcome =
  | PreparedTaskLaunch
  | Readonly<{
      kind: "replayed";
      receipt: TaskLaunchReceipt;
      projectId: string;
      payloadDigest: string;
    }>;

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

/** A retry or transfer must accept its envelope and intent in the same transaction. */
export function needsAtomicSource(authority: LaunchAcceptanceAuthority): boolean {
  return (
    authority[sourceHandoffAuthority] === true ||
    authority.serverSource?.snapshot.kind === "agent_retry"
  );
}

export function assertProtectedFlowLaunchAuthority(
  authority: LaunchAcceptanceAuthority,
): void {
  if (
    authority.principalKind !== "session_user" ||
    authority.launchSource !== "api" ||
    authority.basisKind !== "manual" ||
    authority.reservationLane !== "ordinary" ||
    authority.serverSource ||
    authority[sourceHandoffAuthority]
  ) {
    throw launchRefusal("launch_isolation_unavailable", "PRECONDITION");
  }
}

export function serverTaskLaunchAuthority(
  source: TaskLaunchServerSource,
  request: TaskLaunchRequest,
  audit?: TaskLaunchAuditContext,
): LaunchAcceptanceAuthority {
  assertTaskLaunchServerSource(source);
  if (["budget_restart", "agent_retry"].includes(source.snapshot.kind)) {
    throw launchRefusal("launch_interactive_origin_required", "PRECONDITION");
  }
  if (request.taskId !== source.snapshot.taskId) {
    throw launchRefusal("launch_source_unavailable", "PRECONDITION");
  }
  const assert = async (connection: Db, projectId: string): Promise<void> => {
    if (projectId !== source.snapshot.projectId) {
      throw launchRefusal("launch_source_unavailable", "PRECONDITION");
    }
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

export function sessionTaskLaunchAuthority(
  userId: string,
): LaunchAcceptanceAuthority {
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

      if (!project || project.archivedAt) {
        throw new MaisterError(
          "UNAUTHORIZED",
          "Automatic launch project is unavailable",
          {
            details: { reason: "launch_authority_revoked" },
          },
        );
      }
    },
    admit: armedAutomaticTaskLaunchBasis,
  };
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
  if (await requiresVersionedTaskLaunchPlacement(db, project, requestedHostId)) {
    throw launchRefusal("launch_policy_requires_v2");
  }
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
  const [host] = await db
    .select({ transport: executionHosts.transport })
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId));

  return host?.transport.kind === "outbound";
}

export type ResolveSettingsOptions = Readonly<{
  assignedPrimary?: boolean;
  attachmentFormat?: "legacy" | "current";
  agentFiles?: TaskAgentFiles;
  helperAuxiliary?: boolean;
  branchContinuation?: BranchContinuationWitnessV1 | null;
}>;
