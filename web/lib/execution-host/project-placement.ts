import "server-only";

import type { Db } from "./db";
import type { ExecutionAssignment, ExecutionHost, taskLaunchRequests } from "@/lib/db/schema";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";

import { and, eq, inArray, sql } from "drizzle-orm";

import { evidenceMatchesActiveLease } from "./capability-evidence";
import { evaluateIsolationDemand, evaluateOperationDemand, requiresIsolation, taskIsolationCapture, type PlacementDemand } from "./operation-demand";
import { PROJECT_DEFAULT_RUNNER_READINESS } from "../../../runtime/execution-host-project-binding";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  executionAssignments, executionHostEnrollments, executionHostObservations, executionHostPressure,
  executionHosts, executionHostSlotReservations, platformAcpRunners, projects, runs, taskLaunchHostReservations,
  taskLaunchIntents,
} from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError, isMaisterError } from "@/lib/errors";
import { launchRequiresRepositorySource, launchSourceHostIds, readLaunchSourceHost } from "@/lib/tasks/launch-source-authority";
import { automaticTaskLaunchDrainSql, requeueLockedBoundLaunches } from "@/lib/tasks/launch-capacity";
import { resolveEdgeDrain } from "@/lib/tasks/queue-settings";
import { taskLaunchPlacementSchema } from "@/lib/tasks/launch-schema";
import { lockPlacementHost, readActiveDeliveryLease } from "./enrollment/session-lease";
import { configuredExecutionEndpointForHost } from "./selected-endpoint";
import { reservedHostOccupancy, retainedExecutionRisk } from "./host-capacity-evidence";
import { directRunnersAreReady, readyDirectRunners } from "./direct-runner-readiness";
import { z } from "zod";
import { runnerTransportRefusal } from "./project-readiness-predicate";
import {
  noteInteractiveRunnerDemand,
  readRunnerEvidence,
  assessRunnerEvidence,
  assertRetainedProjectDemand,
} from "./project-admission";
import {
  assertPinnedHostInProjectScope,
  assertProjectExecutionHost,
  eligibleDirectHostIds,
  isPinnedHostInProjectScope,
  previewDirectHostIds,
} from "./project-preference";
import { usesHostWorkspacePreparation, workspacePreparationReadySql } from "@/lib/execution-host/workspace-prep-predicates";

type Intent = typeof taskLaunchIntents.$inferSelect;
type Request = typeof taskLaunchRequests.$inferSelect;
type Reservation = typeof taskLaunchHostReservations.$inferSelect;
type InteractiveWorkspace = Pick<PlacementDemand, "isolation"> & (
  | Readonly<{
      flowRevisionId: string;
      maxUploadBytes?: number;
      requireWorkspaceFileRef?: boolean;
      requiresRepositorySource?: boolean;
      operationalIntegrity?: boolean;
      sessionRunners?: Readonly<Record<string, string>>;
      runnerConfigs?: Readonly<Record<string, string>>;
    }>
  | Readonly<{
      agentId: string;
      readOnlyCheckout: boolean;
      requiresRepositorySource?: boolean;
      operationalIntegrity?: boolean;
      operationalWorktreeBranch?: boolean;
      requireSessionResume?: boolean;
      maxUploadBytes?: number;
      requireWorkspaceFileRef?: boolean;
    }>
  | Readonly<{
      readOnlyCheckout: false;
      requiresRepositorySource?: boolean;
      operationalIntegrity?: boolean;
      maxUploadBytes?: number;
      requireWorkspaceFileRef?: boolean;
    }>);
type Candidate = Readonly<{
  hostId: string;
  occupied: number;
  total: number;
  lastAssigned: number;
  witness: Record<string, unknown>;
}>;
type Selection = { candidate: Candidate; reason?: never } | { candidate?: never; reason: string };

export type InteractiveProjectPlacement = Candidate;

type InteractiveProject = Pick<typeof projects.$inferSelect,
  "id" | "defaultExecutionHostId" | "executionHostAutoPlacement" |
  "executionHostPreferenceRevision" | "executionHostSourceRevision">;

export function effectiveTaskLaunchHostId(intent: Pick<Intent, "preparationIdentity" | "effectiveExecutionHostId">): string | null {
  const identity = intent.preparationIdentity;
  if (identity?.version === 3 || identity?.version === 4) return identity.executionHostId;
  return intent.effectiveExecutionHostId;
}

async function occupancy(db: Db, hostId: string, exceptIntentId: string | undefined, firstEffect?: Reservation): Promise<{ occupied: number; lastAssigned: number }> {
  const assignmentOrder = firstEffect ? sql`
    ${executionAssignments.id} IS DISTINCT FROM ${firstEffect.assignmentId}
    AND NOT EXISTS (SELECT 1 FROM task_launch_host_reservations pending
      WHERE pending.run_id = ${executionAssignments.runId} AND pending.state = 'transferred'
        AND (pending.reserved_at, pending.intent_id) > (${firstEffect.reservedAt}, ${firstEffect.intentId})
        AND NOT EXISTS (SELECT 1 FROM execution_commands started
          WHERE started.run_id = pending.run_id AND started.attempts > 0
            AND started.kind IN ('workspace.prepare','workspace.materialize','workspace.run','session.create','session.prompt')))
  ` : sql`true`;
  const provisionalOrder = firstEffect
    ? sql`AND (${taskLaunchHostReservations.reservedAt}, ${taskLaunchHostReservations.intentId}) < (${firstEffect.reservedAt}, ${firstEffect.intentId})`
    : sql``;
  const otherIntent = exceptIntentId ? sql`AND ${taskLaunchHostReservations.intentId} <> ${exceptIntentId}` : sql``;
  const { rows: [current] } = await db.execute<{ occupied: number; last_assigned: string }>(sql`
    SELECT ${reservedHostOccupancy(hostId, {
      assignment: assignmentOrder,
      provisional: sql`true ${otherIntent} ${provisionalOrder}`,
    })}::int AS occupied,
      coalesce((SELECT extract(epoch FROM max(${taskLaunchHostReservations.reservedAt}))
        FROM ${taskLaunchHostReservations} WHERE ${taskLaunchHostReservations.hostId} = ${hostId}), 0)::text AS last_assigned
  `);
  return { occupied: current.occupied, lastAssigned: Number(current.last_assigned) };
}

type EnrolledEvidence =
  | { total: number; witness: Candidate["witness"]; reason?: never; runnerId?: never }
  | { reason: string; runnerId?: string; total?: never; witness?: never };

async function enrolledRunnerScope(
  db: Db,
  host: ExecutionHost,
  demand: PlacementDemand,
  directHostIds = eligibleDirectHostIds,
) {
  const lease = await readActiveDeliveryLease(db, host.id);
  if (!lease) return { reason: "launch_execution_host_unavailable" } as const;
  const sourceOpts = {
    requiresRepositorySource: demand.requiresRepositorySource,
    directHostIds,
  };
  const refusal = runnerTransportRefusal(lease.effectiveOperations, sourceOpts);
  if (refusal) return { reason: refusal } as const;
  const readSource = () =>
    readLaunchSourceHost(db, demand.projectId, host.id, sourceOpts).catch(
      (error: unknown) => {
        if (
          isMaisterError(error) &&
          error.code === "EXECUTOR_UNAVAILABLE" &&
          error.details?.reason === "launch_source_host_unavailable"
        )
          return null;
        throw error;
      },
    );
  const operationDemand = await evaluateOperationDemand(db, host, lease, demand);
  if (operationDemand.reason) {
    if (operationDemand.reason === "operational_integrity_unsupported") {
      const source = await readSource();
      if (!source?.binding || source.binding.sessionId !== lease.sessionId)
        return { reason: "project_binding_required" } as const;
    }
    return { reason: operationDemand.reason } as const;
  }
  const [scoped] = await db.select({ enrollment: executionHostEnrollments, observed: executionHostObservations })
    .from(executionHostEnrollments).innerJoin(executionHostObservations,
      eq(executionHostObservations.hostId, executionHostEnrollments.hostId))
    .where(eq(executionHostEnrollments.hostId, host.id));
  if (!scoped || scoped.observed.ownerSlots === null) return { reason: "launch_execution_host_unavailable" } as const;
  if (scoped.enrollment.drainRequestedAt) return { reason: "launch_execution_host_draining" } as const;
  const total = Math.min(scoped.observed.ownerSlots, scoped.enrollment.slotCeiling ?? scoped.observed.ownerSlots);
  const source = await readSource();
  if (!source?.binding || source.binding.sessionId !== lease.sessionId)
    return { reason: "project_binding_required" } as const;
  for (const siblingProjectId of operationDemand.contextRepositoryIds) {
    const siblingSource = await readLaunchSourceHost(
      db,
      siblingProjectId,
      host.id,
      { requiresRepositorySource: true, directHostIds },
    ).catch((error: unknown) => {
      if (
        isMaisterError(error) &&
        error.code === "EXECUTOR_UNAVAILABLE" &&
        error.details?.reason === "launch_source_host_unavailable"
      )
        return null;
      throw error;
    });
    if (
      !siblingSource?.binding ||
      siblingSource.binding.sessionId !== lease.sessionId
    )
      return { reason: "project_binding_required" } as const;
  }
  if (scoped.observed.observationId !== lease.observationId)
    return { reason: "launch_execution_host_unavailable" } as const;
  return { lease, source: source.binding, total, operationDemand } as const;
}

async function enrolledPlacementEvidence(
  db: Db,
  host: ExecutionHost,
  demand: PlacementDemand,
  directHostIds = eligibleDirectHostIds,
): Promise<EnrolledEvidence> {
  const scope = await enrolledRunnerScope(db, host, demand, directHostIds);
  if (!scope.lease) return scope;
  const { lease, source, total, operationDemand } = scope;
  const readiness = await assessRunnerEvidence(
    db,
    lease,
    demand,
    source.grantRevision,
  );
  if (readiness.reason !== undefined) return readiness;
  return {
    total,
    witness: {
      kind: "outbound",
      policyKind: demand.policyKind,
      source,
      observationId: lease.observationId,
      ...readiness,
      demandDigest: operationDemand.digest,
      ...(operationDemand.isolationCapabilityDigest
        ? { isolationCapabilityDigest: operationDemand.isolationCapabilityDigest }
        : {}),
    },
  } as const;
}

const runnerReadiness = z.enum(PROJECT_DEFAULT_RUNNER_READINESS);

type FlowPlacement = Readonly<{
  flowRevisionId: string;
  sessionRunners: Readonly<Record<string, string>>;
}>;
export function flowPlacement(
  flowRevisionId: string,
  sessions: readonly { sessionName: string; runnerId: string | null }[],
  isolation?: PlacementDemand["isolation"],
): FlowPlacement & Pick<PlacementDemand, "isolation"> {
  return {
    flowRevisionId,
    sessionRunners: Object.fromEntries(
      sessions.flatMap(({ sessionName, runnerId }) =>
        runnerId ? [[sessionName, runnerId] as const] : [],
      ),
    ),
    ...(isolation === undefined ? {} : { isolation }),
  };
}

export async function enrolledLaunchRunnerPreview(
  db: Db,
  projectId: string,
  hostId: string,
  runnerIds: readonly string[],
  workspace?: InteractiveWorkspace,
  isolation?: PlacementDemand["isolation"],
) {
  const [host] = await db.select().from(executionHosts).where(eq(executionHosts.id, hostId));
  if (!host || host.retiredAt || host.kind !== "outbound") return null;
  await noteInteractiveRunnerDemand(db, projectId, runnerIds);
  const result = await enrolledPlacementEvidence(db, host, {
    projectId,
    runnerIds,
    ...workspace,
    ...(isolation === undefined ? {} : { isolation }),
  });
  const reason = runnerReadiness.safeParse(result.reason);
  const readiness =
    result.total !== undefined
      ? "ready"
      : reason.success
        ? reason.data
        : result.reason === "project_binding_required"
          ? "binding_pending"
          : result.reason === "structured_ask_version_unavailable" || result.reason === "isolation_unavailable"
            ? "host_transport_operations_unavailable"
            : result.reason === "launch_execution_host_unavailable"
              ? "host_disconnected"
              : "probe_pending";
  return {
    id: hostId, displayName: host.displayName, readiness,
    ...(result.reason === "isolation_unavailable" ? { isolationUnavailable: true as const } : {}),
    ...(result.runnerId ? { runnerId: result.runnerId } : {}),
  };
}

export async function readyInteractiveProjectRunnerIds(
  db: Db,
  projectId: string,
  hostIds: readonly string[],
  runnerIds: readonly string[],
  policy: TaskLaunchPlacementPolicy | null,
  workspace: Pick<PlacementDemand, "isolation" | "requiresRepositorySource"> = {},
): Promise<ReadonlySet<string>> {
  const { isolation } = workspace;
  const ids = new Set<string>();
  if (!hostIds.length || !runnerIds.length) return ids;
  const hosts = await db
    .select()
    .from(executionHosts)
    .where(inArray(executionHosts.id, hostIds));
  const [project] = hosts.some((host) => host.kind === "local_direct")
    ? await db
        .select({ sourceKind: projects.sourceKind })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1)
    : [];
  const directAllowed = project?.sourceKind !== "remote";
  if (hosts.some((host) => host.kind === "outbound"))
    await noteInteractiveRunnerDemand(db, projectId, runnerIds);
  const enabled =
    directAllowed && hosts.some((host) => host.kind === "local_direct")
      ? await db
          .select()
          .from(platformAcpRunners)
          .where(
            and(
              eq(platformAcpRunners.enabled, true),
              inArray(platformAcpRunners.id, runnerIds),
            ),
          )
      : [];
  for (const host of hosts) {
    if (host.retiredAt) continue;
    if (host.kind === "outbound") {
      const demand = { projectId, runnerIds, readOnlyCheckout: false, ...workspace };
      const scope = await enrolledRunnerScope(db, host, demand);
      if (!scope.lease) continue;
      const evidence = await readRunnerEvidence(
        db,
        scope.lease,
        demand,
        scope.source.grantRevision,
      );
      if (!evidence.current) continue;
      for (const [id, reason] of evidence.current) if (!reason) ids.add(id);
    } else {
      if (!directAllowed) continue;
      const direct = configuredExecutionEndpointForHost(host.hostKey);
      if (
        !direct ||
        direct.draining ||
        host.readiness !== "ready" ||
        !usesHostWorkspacePreparation(host)
      )
        continue;
      if (policy && direct.maxConcurrentRuns === undefined) continue;
      if (evaluateIsolationDemand(host, null, { runnerIds, isolation }).reason) continue;
      for (const runner of readyDirectRunners(
        host,
        enabled,
        policy?.kind === "anyEligible" || requiresIsolation(isolation),
      ))
        ids.add(runner.id);
    }
  }
  return ids;
}

/** Children queue behind the parent on its original host. Capacity is charged
 * at dispatch, after the parent can park and release its own slot. */
export async function assertChildPlacement(
  db: Db,
  host: ExecutionHost,
  demand: PlacementDemand,
): Promise<void> {
  if (host.retiredAt) throw ineligibleHostError();
  if (host.kind === "outbound") {
    const evidence = await enrolledPlacementEvidence(db, host, demand);
    if (evidence.reason !== undefined)
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The parent supervisor cannot prepare this participant",
        { details: { reason: evidence.reason } },
      );
    return;
  }
  if (
    host.kind !== "local_direct" ||
    host.readiness !== "ready" ||
    !configuredExecutionEndpointForHost(host.hostKey)
  )
    throw ineligibleHostError();
  const decision = await evaluateOperationDemand(db, host, null, demand);
  if (
    decision.reason ||
    !(await directRunnersAreReady(db, host, demand.runnerIds, {
      requireEvidence: requiresIsolation(demand.isolation),
      lockRows: true,
    }))
  )
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The parent supervisor cannot run the selected participant",
      {
        details: {
          reason: decision.reason ?? "launch_runner_readiness_required",
        },
      },
    );
}

function taskDemand(intent: Intent, policyKind?: PlacementDemand["policyKind"]): PlacementDemand {
  const sessionRunners = Object.fromEntries(
    intent.settingsSnapshot.sessions.map(({ sessionName, runnerId }) => [
      sessionName,
      runnerId,
    ]),
  );
  return {
    projectId: intent.projectId, intentId: intent.id,
    runnerIds: intent.settingsSnapshot.sessions.map(({ runnerId }) => runnerId),
    sessionRunners,
    runnerConfigs: Object.fromEntries(intent.settingsSnapshot.sessions.map((slot) => [slot.runnerId, slot.runnerConfigDigest])),
    flowRevisionId: intent.settingsSnapshot.flowRevisionId ?? undefined,
    agentId: intent.settingsSnapshot.agentId ?? undefined,
    requiresRepositorySource: launchRequiresRepositorySource(intent.settingsSnapshot.workspace, intent.basis.kind),
    readOnlyCheckout: intent.settingsSnapshot.workspace === "repo_read",
    isolation: taskIsolationCapture(intent.isolationCaptureVersion, intent.settingsSnapshot),
    policyKind,
  };
}

/** Retained conflict sessions stay on the checkout owner even when the project default changes. */
export async function assertSyncResolverOwner(db: Db, hostId: string): Promise<ExecutionHost> {
  const host = await lockPlacementHost(db, hostId);
  const refuse = () => new MaisterError("PRECONDITION",
    "The original supervisor has no current retained conflict resolution capability",
    { details: { hostId, reason: "workspace_protocol_unsupported" } });
  if (!host || host.retiredAt || host.capabilities.workspaceSyncResolver !== 1) throw refuse();
  if (host.kind === "outbound") {
    const lease = await readActiveDeliveryLease(db, hostId);
    if (!lease || !evidenceMatchesActiveLease(host.capabilities.capabilityEvidence, lease) ||
        !["getWorkspacePublicationTarget", "sendRetainedWorkspaceCommand", "workspace.retained.v1"]
          .every((operation) => lease.effectiveOperations.includes(operation)) ||
        runnerTransportRefusal(lease.effectiveOperations))
      throw refuse();
  }
  return host;
}

export async function assertSyncResolverRunner(
  db: Db, hostId: string, projectId: string, runnerId: string,
): Promise<void> {
  const host = await assertSyncResolverOwner(db, hostId);
  if (host.kind !== "outbound") return;
  const evidence = await enrolledPlacementEvidence(db, host, { projectId, runnerIds: [runnerId], policyKind: "pinned" });
  if (evidence.total === undefined)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The original supervisor cannot run this resolver", {
      details: { hostId, runnerId, reason: evidence.reason },
    });
}

async function candidateFor(db: Db, demand: PlacementDemand, hostId: string, firstEffect?: Reservation): Promise<Selection> {
  const host = await lockPlacementHost(db, hostId);
  return eligibleCandidate(db, demand, host, firstEffect);
}

function ineligibleHostError(): MaisterError {
  return new MaisterError("PRECONDITION", "The selected execution host is not eligible for this project", {
    details: { reason: "host_ineligible" },
  });
}

async function eligibleCandidate(
  db: Db, demand: PlacementDemand, host: ExecutionHost | undefined, firstEffect?: Reservation,
  directHostIds = eligibleDirectHostIds,
): Promise<Selection> {
  if (!host || host.retiredAt || !(await isPinnedHostInProjectScope(db, demand.projectId, host.id, directHostIds))) {
    return { reason: demand.policyKind === "pinned" ? "host_ineligible" : "launch_execution_host_unavailable" };
  }
  const hostId = host.id;
  const [pressure] = await db.select({ hostId: executionHostPressure.executionHostId })
    .from(executionHostPressure).where(eq(executionHostPressure.executionHostId, hostId));
  if (pressure) return { reason: "host_pressured" };
  try {
    let offered: Omit<Candidate, "hostId" | "occupied" | "lastAssigned">;
    if (host.kind === "outbound") {
      const evidence = await enrolledPlacementEvidence(db, host, demand, directHostIds);
      if (evidence.total === undefined) return { reason: evidence.reason };
      offered = { total: evidence.total, witness: evidence.witness };
    } else {
      const direct = configuredExecutionEndpointForHost(host.hostKey);
      if (!direct || host.readiness !== "ready") return { reason: "launch_execution_host_unavailable" };
      if (!usesHostWorkspacePreparation(host)) return { reason: "host_transport_operations_unavailable" };
      if (direct.draining) return { reason: "launch_execution_host_draining" };
      if (direct.maxConcurrentRuns === undefined) return { reason: "launch_execution_host_limit_required" };
      const decision = await evaluateOperationDemand(db, host, null, demand);
      if (decision.reason) return { reason: decision.reason };
      if (
        !(await directRunnersAreReady(db, host, demand.runnerIds, {
          requireEvidence: demand.policyKind === "anyEligible" || requiresIsolation(demand.isolation),
        }))
      )
        return { reason: "launch_runner_readiness_required" };
      await readLaunchSourceHost(db, demand.projectId, hostId, {
        requiresRepositorySource: demand.requiresRepositorySource,
        directHostIds,
      });
      for (const siblingProjectId of decision.contextRepositoryIds) {
        await readLaunchSourceHost(db, siblingProjectId, hostId, {
          requiresRepositorySource: true,
          directHostIds,
        });
      }
      offered = { total: direct.maxConcurrentRuns, witness: {
        kind: "local_direct", policyKind: demand.policyKind,
        ...(decision.isolationCapabilityDigest ? {
          demandDigest: decision.digest, isolationCapabilityDigest: decision.isolationCapabilityDigest,
        } : {}),
      } };
    }
    const slots = await occupancy(db, hostId, demand.intentId, firstEffect);
    return slots.occupied >= offered.total
      ? { reason: "launch_execution_host_capacity" }
      : { candidate: { hostId, ...offered, ...slots } };
  } catch (error) {
    if (isMaisterError(error) && error.code === "EXECUTOR_UNAVAILABLE") return { reason: "project_binding_required" };
    throw error;
  }
}

async function selectPlacement(
  db: Db, demand: PlacementDemand, ids: readonly string[], readCandidate = candidateFor,
): Promise<Selection> {
  const choices: Candidate[] = [];
  let reason = "launch_execution_host_unavailable";
  for (const id of ids) {
    const selection = await readCandidate(db, demand, id);
    if (selection.candidate) choices.push(selection.candidate);
    else if (reason !== "launch_execution_host_capacity" &&
      (reason !== "isolation_unavailable" || selection.reason === "launch_execution_host_capacity"))
      reason = selection.reason;
  }
  choices.sort((a, b) => a.occupied * b.total - b.occupied * a.total ||
    a.lastAssigned - b.lastAssigned || a.hostId.localeCompare(b.hostId));
  return choices[0] ? { candidate: choices[0] } : { reason };
}

export async function interactiveProjectPlacementPolicy(db: Db, project: InteractiveProject): Promise<TaskLaunchPlacementPolicy | null> {
  if (project.executionHostAutoPlacement) return { kind: "anyEligible" };
  if (project.defaultExecutionHostId) {
    const [host] = await db.select({ kind: executionHosts.kind }).from(executionHosts)
      .where(eq(executionHosts.id, project.defaultExecutionHostId));
    if (host?.kind === "outbound") return { kind: "pinned", executionHostId: project.defaultExecutionHostId };
  }
  return null;
}

export async function selectInteractiveProjectHost(
  db: Db, projectId: string, runner: string | readonly string[], policy: TaskLaunchPlacementPolicy, workspace: InteractiveWorkspace = { readOnlyCheckout: false },
): Promise<Candidate> {
  const ids = await launchSourceHostIds(db, projectId, policy, {
    requiresRepositorySource: workspace.requiresRepositorySource,
  });
  const runnerIds = typeof runner === "string" ? [runner] : runner;
  const selection = await selectPlacement(db, { projectId, runnerIds, policyKind: policy.kind, ...workspace }, ids);
  if (!selection.candidate) {
    if (selection.reason === "host_ineligible") throw ineligibleHostError();
    if (selection.reason === "isolation_unavailable")
      throw new MaisterError("PRECONDITION", "No eligible supervisor has current isolation evidence for this Run", {
        details: { reason: selection.reason },
      });
    if (
      selection.reason === "workspace_context_duplicate_alias" ||
      selection.reason === "workspace_context_unavailable"
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "Operational context repository configuration is invalid or unavailable",
        { details: { reason: selection.reason } },
      );
    }
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "No eligible supervisor can start this project Run", {
      details: { reason: selection.reason },
    });
  }
  return selection.candidate;
}

export async function prepareInteractiveProjectPlacement(
  db: Db, project: InteractiveProject, runnerIds: readonly string[], policy: TaskLaunchPlacementPolicy, workspace: InteractiveWorkspace,
): Promise<InteractiveProjectPlacement> {
  await noteInteractiveRunnerDemand(db, project.id, runnerIds);
  return selectInteractiveProjectHost(db, project.id, runnerIds, policy, workspace);
}

/** Recheck without host I/O under the scheduler lock before persisting the debit. */
export async function assertInteractiveProjectPlacement(
  db: Db, project: InteractiveProject, runnerIds: readonly string[], candidate: InteractiveProjectPlacement,
  policy: TaskLaunchPlacementPolicy, workspace: InteractiveWorkspace,
): Promise<void> {
  const [current] = await db.select().from(projects).where(eq(projects.id, project.id)).for("share");
  if (!current || current.archivedAt || current.executionHostPreferenceRevision !== project.executionHostPreferenceRevision ||
    current.executionHostSourceRevision !== project.executionHostSourceRevision)
    throw new MaisterError("CONFLICT", "Project placement or source changed before admission", {
      details: { reason: "launch_settings_changed" },
    });
  const retained = await candidateFor(db, {
    projectId: project.id, runnerIds, policyKind: policy.kind, ...workspace,
  }, candidate.hostId);
  if (!retained.candidate) {
    if (retained.reason === "host_ineligible") throw ineligibleHostError();
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The supervisor can no longer accept this project Run", {
      details: { reason: retained.reason },
    });
  }
  if (retained.candidate.witness.kind !== candidate.witness.kind ||
    retained.candidate.witness.isolationCapabilityDigest !== candidate.witness.isolationCapabilityDigest ||
    (requiresIsolation(workspace.isolation) &&
      retained.candidate.witness.demandDigest !== candidate.witness.demandDigest) ||
    retained.candidate.witness.kind === "outbound" &&
    workspaceEvidenceDigest(retained.candidate.witness) !== workspaceEvidenceDigest(candidate.witness))
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The supervisor evidence changed before admission", {
      details: { reason: "launch_execution_host_unavailable" },
    });
}

/**
 * Equivalent admission validation for addressed direct-default Scratch launches
 * (implicit configured direct supervisor or project-default direct supervisor),
 * matching `assertInteractiveProjectPlacement` for project revision, host
 * readiness/pressure/draining, project scope, capability, runner readiness and
 * configured host concurrency cap.
 */
export async function assertDirectHostScratchAdmission(
  db: Db,
  project: InteractiveProject,
  hostId: string,
  runnerIds: readonly string[],
  workspace: InteractiveWorkspace,
  expectedRunnerRevisions?: Readonly<Record<string, string>>,
  options: Readonly<{ lockRows?: boolean }> = {},
): Promise<void> {
  const projectQuery = db.select().from(projects).where(eq(projects.id, project.id));
  const [current] = options.lockRows ? await projectQuery.for("share") : await projectQuery;
  if (
    !current ||
    current.archivedAt ||
    current.executionHostPreferenceRevision !== project.executionHostPreferenceRevision ||
    current.executionHostSourceRevision !== project.executionHostSourceRevision
  ) {
    throw new MaisterError("CONFLICT", "Project placement or source changed before admission", {
      details: { reason: "launch_settings_changed" },
    });
  }

  const hostQuery = db.select().from(executionHosts).where(eq(executionHosts.id, hostId));
  const [host] = options.lockRows ? await hostQuery.for("share") : await hostQuery;
  if (host) assertProjectExecutionHost(current, host);
  if (!host || host.retiredAt || host.kind !== "local_direct") {
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The supervisor can no longer accept this project Run", {
      details: { reason: "launch_execution_host_unavailable" },
    });
  }

  const [pressure] = await db
    .select({ hostId: executionHostPressure.executionHostId })
    .from(executionHostPressure)
    .where(eq(executionHostPressure.executionHostId, host.id));
  if (pressure) {
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The supervisor is currently under pressure", {
      details: { reason: "host_pressured" },
    });
  }

  const direct = configuredExecutionEndpointForHost(host.hostKey);
  if (!direct || host.readiness !== "ready") {
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The supervisor can no longer accept this project Run", {
      details: { reason: "launch_execution_host_unavailable" },
    });
  }
  if (!usesHostWorkspacePreparation(host)) {
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The supervisor does not support host workspace preparation", {
      details: { reason: "host_transport_operations_unavailable" },
    });
  }
  if (direct.draining) {
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The supervisor is draining", {
      details: { reason: "launch_execution_host_draining" },
    });
  }

  try {
    await readLaunchSourceHost(db, project.id, host.id);
  } catch (error) {
    if (isMaisterError(error) && error.code === "EXECUTOR_UNAVAILABLE") {
      throw new MaisterError("EXECUTOR_UNAVAILABLE", "The supervisor can no longer verify this project source", {
        cause: error,
        details: { reason: "project_binding_required" },
      });
    }
    throw error;
  }

  const { reason: capabilityRefusal } = await evaluateOperationDemand(db, host, null, {
    projectId: project.id,
    runnerIds,
    ...workspace,
  });
  if (capabilityRefusal) {
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The supervisor lacks required capabilities for this Run", {
      details: { reason: capabilityRefusal },
    });
  }

  const runnersReady = await directRunnersAreReady(db, host, runnerIds, {
    requireEvidence: requiresIsolation(workspace.isolation),
    expectedRevisions: expectedRunnerRevisions,
    lockRows: options.lockRows,
  });
  if (!runnersReady) {
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The selected runner is not ready or enabled on this supervisor", {
      details: { reason: "launch_runner_readiness_required" },
    });
  }

  if (direct.maxConcurrentRuns !== undefined) {
    const slots = await occupancy(db, host.id, undefined);
    if (slots.occupied >= direct.maxConcurrentRuns) {
      throw new MaisterError("EXECUTOR_UNAVAILABLE", "The supervisor has reached its concurrent Run limit", {
        details: { reason: "launch_execution_host_capacity" },
      });
    }
  }
}

/**
 * A paused automatic retry may keep its concrete owner, never a dormant debit.
 * The scheduler lock excludes a new claim or first delivery. Keep the slot
 * until attempted commands and sessions have settled on that same assignment.
 */
export async function releasePausedLaunchSlots(tx: Db, pool: "agent" | "flow"): Promise<number> {
  const paused = await tx.execute<{ intent_id: string; assignment_id: string | null; bound: boolean }>(sql`
    SELECT debit.intent_id, debit.assignment_id, ${taskLaunchIntents.state} = 'run_bound' AS bound
    FROM task_launch_host_reservations debit
    JOIN ${taskLaunchIntents} ON ${taskLaunchIntents.id} = debit.intent_id
    JOIN projects p ON p.id = ${taskLaunchIntents.projectId}
    WHERE debit.pool = ${pool} AND debit.state IN ('provisional', 'transferred')
      AND ${taskLaunchIntents.state} IN ('queued', 'run_bound') AND ${taskLaunchIntents.dispatchCommittedAt} IS NULL
      AND ${automaticTaskLaunchDrainSql()}
      AND NOT coalesce((p.task_queue_settings->>'edgeDrain')::boolean, ${resolveEdgeDrain({})})
      AND (
        (debit.state = 'provisional' AND ${taskLaunchIntents.state} = 'queued' AND ${taskLaunchIntents.runId} IS NULL
          AND NOT EXISTS (SELECT 1 FROM runs WHERE id = debit.run_id))
        OR (debit.state = 'transferred' AND ${taskLaunchIntents.runId} = debit.run_id AND EXISTS (
          SELECT 1 FROM runs pending
          JOIN ${executionAssignments} ON ${executionAssignments.id} = pending.execution_assignment_id
          WHERE pending.id = debit.run_id AND pending.status = 'Pending'
            AND pending.execution_assignment_id = debit.assignment_id AND pending.task_launch_intent_id = debit.intent_id
            AND ${executionAssignments.state} = 'active' AND ${executionAssignments.executionHostId} = debit.host_id
            AND ${workspacePreparationReadySql(sql`pending.id`)}
            AND NOT EXISTS (SELECT 1 FROM execution_commands c
              WHERE c.run_id = pending.id AND c.kind IN ('session.create', 'session.prompt'))
            AND NOT ${retainedExecutionRisk(executionAssignments.id)}
          FOR UPDATE OF pending, ${executionAssignments} SKIP LOCKED
        ))
      )
    ORDER BY debit.reserved_at, debit.intent_id LIMIT 100
    FOR SHARE OF p SKIP LOCKED
    FOR UPDATE OF ${taskLaunchIntents}, debit SKIP LOCKED
  `);
  if (!paused.rows.length) return 0;
  await declareStageDPlacementWriter(tx);
  // Host readiness must not prevent a quiescent owner from yielding the pool and attachment.
  await requeueLockedBoundLaunches(tx, paused.rows.filter((row) => row.bound).map((row) => row.intent_id), "launch_capacity_wait");
  const assignmentIds = paused.rows.flatMap((row) => row.assignment_id ? [row.assignment_id] : []);
  if (assignmentIds.length) {
    await tx.delete(executionHostSlotReservations)
      .where(inArray(executionHostSlotReservations.assignmentId, assignmentIds));
  }
  await tx.update(taskLaunchHostReservations).set({ state: "released" })
    .where(inArray(taskLaunchHostReservations.intentId, paused.rows.map((row) => row.intent_id)));
  return paused.rows.length;
}

/** Re-enter the exact preparation as a fresh contender, behind all current owners. */
async function reclaimPausedLaunchSlot(db: Db, intent: Intent, reservation: Reservation): Promise<Selection> {
  const selection = await candidateFor(db, taskDemand(intent, reservationPolicy(reservation)), reservation.hostId);
  if (!selection.candidate) return selection;
  assertReservedDemand(reservation, selection.candidate);
  await declareStageDPlacementWriter(db);
  if (reservation.assignmentId) {
    await db.insert(executionHostSlotReservations).values({
      assignmentId: reservation.assignmentId,
      reservedAt: sql`clock_timestamp()`,
    });
  }
  await db.update(taskLaunchHostReservations).set({
    state: reservation.assignmentId ? "transferred" : "provisional",
    reservedAt: sql`clock_timestamp()`,
  }).where(eq(taskLaunchHostReservations.intentId, intent.id));
  return selection;
}

/** The scheduler lock serializes candidates with slot, grant, pressure and lease changes. */
export async function selectTaskLaunchHost(db: Db, intent: Intent, request: Request): Promise<Selection> {
  const [project] = await db.select({ sourceRevision: projects.executionHostSourceRevision })
    .from(projects).where(eq(projects.id, intent.projectId)).for("share");
  if (!project || project.sourceRevision.toString() !== request.requestWitness?.sourceRevision)
    throw new MaisterError("PRECONDITION", "The approved repository changed before placement", {
      details: { reason: "launch_workspace_changed" },
    });
  if (request.policyKind === "pinned" && request.policyHostId)
    await assertEnrolledPlacementGrant(db, intent.projectId, request.policyHostId);
  if (intent.preparationIdentity) {
    const [released] = await db.select().from(taskLaunchHostReservations)
      .where(and(eq(taskLaunchHostReservations.intentId, intent.id), eq(taskLaunchHostReservations.state, "released")));
    if (released) {
      const [owner] = intent.runId ? await db.select({ id: runs.id }).from(runs)
        .innerJoin(executionAssignments, eq(executionAssignments.id, runs.executionAssignmentId))
        .where(and(eq(runs.id, intent.runId), eq(executionAssignments.state, "active"),
          eq(runs.taskLaunchIntentId, intent.id), eq(runs.status, "Pending"),
          eq(executionAssignments.id, released.assignmentId ?? ""))) : [];
      if (released.hostId !== effectiveTaskLaunchHostId(intent) ||
          (request.policyKind === "pinned" && request.policyHostId !== released.hostId) ||
          released.runId !== intent.preparationIdentity.runId ||
          (intent.runId ? owner?.id !== released.runId : released.assignmentId !== null))
        throw new MaisterError("CONFLICT", "The deferred launch no longer owns its original preparation", {
          details: { reason: "workspace_preparation_changed", intentId: intent.id },
        });
      return reclaimPausedLaunchSlot(db, intent, released);
    }
  }
  if (intent.runId) {
    // A pool deferral releases preparation capacity, but the pending Run still
    // owns its host debit. Exclude only its current transferred assignment.
    const [row] = await db.select({ reservation: taskLaunchHostReservations })
      .from(taskLaunchHostReservations)
      .innerJoin(executionAssignments, eq(executionAssignments.id, taskLaunchHostReservations.assignmentId))
      .innerJoin(executionHostSlotReservations, eq(executionHostSlotReservations.assignmentId, executionAssignments.id))
      .innerJoin(runs, eq(runs.executionAssignmentId, executionAssignments.id))
      .where(and(
        eq(taskLaunchHostReservations.intentId, intent.id),
        eq(taskLaunchHostReservations.runId, intent.runId),
        eq(taskLaunchHostReservations.state, "transferred"),
        eq(executionAssignments.executionHostId, taskLaunchHostReservations.hostId),
        eq(executionAssignments.runId, intent.runId),
        eq(executionAssignments.state, "active"),
        eq(runs.id, intent.runId),
      ));
    if (!row || row.reservation.hostId !== effectiveTaskLaunchHostId(intent) ||
        (request.policyKind === "pinned" && request.policyHostId !== row.reservation.hostId))
      throw new MaisterError("CONFLICT", "The pending Run no longer owns its reserved supervisor", {
        details: { reason: "workspace_preparation_changed", runId: intent.runId },
      });
    return reservedTaskLaunchCandidate(db, intent, row.reservation);
  }
  return selectPlacement(db, taskDemand(intent, request.policyKind ?? undefined), await placementTargets(db, intent, request));
}

async function assertEnrolledPlacementGrant(db: Db, projectId: string, hostId: string): Promise<void> {
  await assertPinnedHostInProjectScope(db, projectId, hostId);
}

async function placementTargets(
  db: Db, intent: Intent, request: Request, directHostIds = eligibleDirectHostIds,
): Promise<readonly string[]> {
  const policy = taskLaunchPlacementSchema.parse(request.policyKind === "pinned"
    ? { kind: "pinned", executionHostId: request.policyHostId } : { kind: request.policyKind });
  const affinity = intent.settingsSnapshot.kind === "agent" && intent.settingsSnapshot.version === 2
    ? intent.settingsSnapshot.agentSnapshot?.sharedRoot?.address?.hostId : undefined;
  if (affinity && policy.kind === "pinned" && policy.executionHostId !== affinity)
    throw new MaisterError("PRECONDITION", "The explicit host differs from the retained shared workspace owner", {
      details: { reason: "shared_root_host_conflict" },
    });
  const retained = effectiveTaskLaunchHostId(intent) ?? affinity;
  return retained ? [retained] : launchSourceHostIds(db, intent.projectId, policy, {
    requiresRepositorySource: launchRequiresRepositorySource(intent.settingsSnapshot.workspace, intent.basis.kind),
    directHostIds,
  });
}

async function previewCandidateFor(db: Db, demand: PlacementDemand, id: string): Promise<Selection> {
  const [host] = await db.select().from(executionHosts).where(eq(executionHosts.id, id));
  return eligibleCandidate(db, demand, host, undefined, previewDirectHostIds);
}

/** A fresh automatic task has no launch request or reservation yet. */
export async function previewAutomaticAgentTaskHost(
  db: Db, policy: TaskLaunchPlacementPolicy,
  input: Readonly<{
    projectId: string; agentId: string; runnerId: string; workspace: "none" | "repo_read" | "worktree";
  }>,
): Promise<Candidate | undefined> {
  const requiresRepositorySource = launchRequiresRepositorySource(input.workspace, "automatic");
  const ids = await launchSourceHostIds(db, input.projectId, policy, {
    requiresRepositorySource, directHostIds: previewDirectHostIds,
  });
  const selection = await selectPlacement(db, {
    projectId: input.projectId, agentId: input.agentId, runnerIds: [input.runnerId],
    readOnlyCheckout: input.workspace === "repo_read", requiresRepositorySource, policyKind: policy.kind,
  }, ids, previewCandidateFor);
  return selection.candidate;
}

/** Compare eligible pool heads without taking host locks ahead of the task claim. */
export async function previewFreshTaskLaunchHost(db: Db, intent: Intent, request: Request): Promise<Candidate | undefined> {
  if (!request.policyKind || intent.state !== "queued" || intent.preparationIdentity || intent.runId) return undefined;
  const [project] = await db.select({ revision: projects.executionHostSourceRevision })
    .from(projects).where(eq(projects.id, intent.projectId));
  if (!project || project.revision.toString() !== request.requestWitness?.sourceRevision) return undefined;
  const selection = await selectPlacement(db, taskDemand(intent, request.policyKind),
    await placementTargets(db, intent, request, previewDirectHostIds), previewCandidateFor);
  return selection.candidate;
}

function reservationPolicy({ witness }: Reservation): PlacementDemand["policyKind"] {
  return witness.policyKind === "anyEligible" || witness.policyKind === "pinned" ? witness.policyKind : undefined;
}

function assertReservedDemand({ witness }: Reservation, candidate: Candidate): void {
  // A fresh lease can requalify an unchanged capability on the same boot.
  if (witness.demandDigest && (witness.demandDigest !== candidate.witness.demandDigest ||
    witness.runnerDigest !== candidate.witness.runnerDigest ||
    witness.isolationCapabilityDigest !== candidate.witness.isolationCapabilityDigest))
    throw new MaisterError("CONFLICT", "The reserved Run requirements changed before execution", {
      details: { reason: "launch_settings_changed" },
    });
}

async function reservedTaskLaunchCandidate(db: Db, intent: Intent, reservation: Reservation): Promise<Selection> {
  const current = await candidateFor(db, taskDemand(intent, reservationPolicy(reservation)), reservation.hostId, reservation);
  if (current.candidate) assertReservedDemand(reservation, current.candidate);
  return current;
}

export async function assertProjectLaunchPlacementCurrent(db: Db, intent: Intent): Promise<void> {
  const [reservation] = await db.select().from(taskLaunchHostReservations)
    .where(eq(taskLaunchHostReservations.intentId, intent.id));
  if (!reservation || reservation.state !== "provisional") return;
  if (effectiveTaskLaunchHostId(intent) !== reservation.hostId || intent.preparationIdentity?.runId !== reservation.runId)
    throw new MaisterError("CONFLICT", "The retained reservation differs from the preparation owner", {
      details: { reason: "workspace_preparation_changed" },
    });
  await assertEnrolledPlacementGrant(db, intent.projectId, reservation.hostId);
  const current = await reservedTaskLaunchCandidate(db, intent, reservation);
  if (!current.candidate)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The reserved execution host cannot currently start this Run", {
      details: { reason: current.reason, hostId: reservation.hostId },
    });
}

/** Hold first delivery after a cap, scope or transport change. An attempted command still reconciles by its original receipt. */
export async function assertProjectLaunchFirstEffect(db: Db, runId: string, hostId: string): Promise<void> {
  const [row] = await db.select({ reservation: taskLaunchHostReservations, intent: taskLaunchIntents })
    .from(taskLaunchHostReservations).innerJoin(taskLaunchIntents, eq(taskLaunchIntents.id, taskLaunchHostReservations.intentId))
    .where(eq(taskLaunchHostReservations.runId, runId));
  if (!row) return assertRetainedProjectDemand(db, runId, hostId, undefined, { isFirstEffect: true });
  const { reservation, intent } = row;
  if (reservation.state !== "transferred" || reservation.hostId !== hostId)
    throw new MaisterError("CONFLICT", "The first effect does not match its reserved supervisor", {
      details: { reason: "workspace_preparation_changed", runId, hostId },
    });
  const available = await reservedTaskLaunchCandidate(db, intent, reservation);
  if (!available.candidate)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The reserved supervisor is waiting to start this Run", {
      details: { reason: available.reason, runId, hostId },
    });
}

export async function reserveTaskLaunchHost(
  tx: Db, intent: Intent, runId: string, candidate: Candidate,
): Promise<Reservation> {
  await declareStageDPlacementWriter(tx);
  const [reservation] = await tx.insert(taskLaunchHostReservations).values({
    intentId: intent.id, hostId: candidate.hostId, runId, pool: intent.settingsSnapshot.kind,
    state: "provisional", witness: candidate.witness, reservedAt: sql`clock_timestamp()`,
  }).returning();
  return reservation;
}

/** Move the provisional debit to its exact assignment in the same Run transaction. */
export async function transferTaskLaunchHostReservation(
  tx: Pick<Db, "execute">, assignment: ExecutionAssignment,
): Promise<void> {
  await declareStageDPlacementWriter(tx);
  await tx.execute(sql`
    INSERT INTO execution_host_slot_reservations (assignment_id, reserved_at)
    SELECT ${assignment.id}, clock_timestamp() FROM task_launch_host_reservations reservation
    WHERE reservation.run_id = ${assignment.runId} AND reservation.state = 'provisional'
    ON CONFLICT DO NOTHING
  `);
  await tx.execute(sql`
    UPDATE task_launch_host_reservations SET state = 'transferred', assignment_id = ${assignment.id}
    WHERE run_id = ${assignment.runId} AND state = 'provisional'
  `);
}

export async function releaseUnboundTaskLaunchReservation(tx: Pick<Db, "execute">, intentId: string): Promise<void> {
  await declareStageDPlacementWriter(tx);
  await tx.execute(sql`
    UPDATE task_launch_host_reservations reservation SET state = 'released'
    WHERE reservation.intent_id = ${intentId} AND reservation.state = 'provisional'
      AND NOT EXISTS (SELECT 1 FROM runs WHERE id = reservation.run_id)
  `);
}
