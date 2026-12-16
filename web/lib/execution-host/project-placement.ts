import "server-only";

import type { Db } from "./db";
import type { ExecutionAssignment, ExecutionHost, taskLaunchRequests } from "@/lib/db/schema";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { PROTECTED_WORKSPACE_INPUTS } from "../../../runtime/execution-host-control";
import { PROJECT_DEFAULT_RUNNER_READINESS } from "../../../runtime/execution-host-project-binding";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  agentProjectLinks, executionAssignments, executionHostEnrollments, executionHostObservations, executionHostPressure,
  executionHostProjectGrants, executionHostProjectReadiness, executionHosts, flowRevisions, platformAcpRunners, projects, taskLaunchHostReservations,
  taskLaunchIntents,
} from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError, isMaisterError } from "@/lib/errors";
import { contextMountEnabled } from "@/lib/instance-config";
import { capabilityBearingSettings } from "@/lib/flows/enforcement";
import { compileManifest } from "@/lib/flows/graph/compile";
import { flowTraversalRequirements } from "@/lib/flows/graph/traversal-requirements";
import { parseExecutableStoredFlowManifest } from "@/lib/flows/manifest-parser";
import { launchSourceHostIds, readLaunchSourceHost } from "@/lib/tasks/launch-source-authority";
import { taskLaunchPlacementSchema } from "@/lib/tasks/launch-schema";
import { readActiveDeliveryLease, type ActiveDeliveryLease } from "./enrollment/session-lease";
import { evaluateHostCapability } from "./capability-decision";
import { configuredExecutionEndpointForHost } from "./selected-endpoint";
import { reservedHostOccupancy } from "./host-capacity-evidence";
import { executionProfileDigest, noteInteractiveRunnerDemand } from "./project-run-readiness";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { z } from "zod";
import {
  flowFormConsumerKinds,
  matchesProjectRunnerEvidence,
  placementUploadCapabilityRefusal,
  runnerTransportRefusal,
} from "./project-readiness-predicate";
import { usesHostWorkspacePreparation } from "./workspace-preparation";

type Intent = typeof taskLaunchIntents.$inferSelect;
type Request = typeof taskLaunchRequests.$inferSelect;
type Reservation = typeof taskLaunchHostReservations.$inferSelect;
type PlacementDemand = Readonly<{
  projectId: string;
  runnerIds: readonly string[];
  intentId?: string;
  flowRevisionId?: string;
  agentId?: string;
  readOnlyCheckout?: boolean;
  policyKind?: "anyEligible" | "pinned";
  maxUploadBytes?: number;
  requireWorkspaceFileRef?: boolean;
  sessionRunners?: Readonly<Record<string, string>>;
}>;
type InteractiveWorkspace =
  | Readonly<{ flowRevisionId: string; maxUploadBytes?: number; requireWorkspaceFileRef?: boolean; sessionRunners?: Readonly<Record<string, string>> }>
  | Readonly<{ agentId: string; readOnlyCheckout: boolean; maxUploadBytes?: number; requireWorkspaceFileRef?: boolean }>
  | Readonly<{ readOnlyCheckout: false; maxUploadBytes?: number; requireWorkspaceFileRef?: boolean }>;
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
    ${executionAssignments.runId} <> ${firstEffect.runId}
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

async function supportsWorkspaceDemand(
  db: Db, demand: PlacementDemand, operations: readonly string[],
): Promise<boolean> {
  const protectedInputs = operations.includes(PROTECTED_WORKSPACE_INPUTS);
  const checkpoint = operations.includes("checkpointSession");
  if (protectedInputs && checkpoint) return true;
  if (!protectedInputs && demand.readOnlyCheckout) return false;
  if (!protectedInputs && contextMountEnabled() && demand.agentId) {
    const [link] = await db.select({ contexts: agentProjectLinks.contextRepos }).from(agentProjectLinks)
      .where(and(eq(agentProjectLinks.projectId, demand.projectId), eq(agentProjectLinks.agentId, demand.agentId)));
    if (link?.contexts?.length) return false;
  }
  if (!demand.flowRevisionId) return checkpoint;
  const [flow] = await db.select({ manifest: flowRevisions.manifest })
    .from(flowRevisions).where(eq(flowRevisions.id, demand.flowRevisionId));
  if (!flow) return false;
  const manifest = parseExecutableStoredFlowManifest(flow.manifest, {
    code: "CONFIG", surface: "project-host-placement", manifestLabel: "accepted Flow revision",
  });
  const graph = compileManifest(manifest);
  if (!protectedInputs) {
    const contexts = contextMountEnabled();
    for (const node of graph.nodes.values()) {
      if ((node.nodeType === "cli" || node.nodeType === "check") && node.input?.form_answers) return false;
      if (contexts && capabilityBearingSettings(node.nodeType, node.settings)?.context_repos?.length) return false;
    }
  }
  return checkpoint || !flowTraversalRequirements(graph).ownedPrompts;
}

async function placementCapabilityRefusal(
  db: Db,
  host: ExecutionHost,
  lease: ActiveDeliveryLease | null | undefined,
  demand: PlacementDemand,
): Promise<string | null> {
  const uploadRefusal = placementUploadCapabilityRefusal(host, lease, demand);
  if (uploadRefusal) return uploadRefusal;
  if (!demand.flowRevisionId) return null;

  const [flow] = await db
    .select({ manifest: flowRevisions.manifest })
    .from(flowRevisions)
    .where(eq(flowRevisions.id, demand.flowRevisionId));
  if (!flow) return "host_transport_operations_unavailable";
  const manifest = parseExecutableStoredFlowManifest(flow.manifest, {
    code: "CONFIG",
    surface: "project-host-placement",
    manifestLabel: "accepted Flow revision",
  });
  const graph = compileManifest(manifest);
  const { hasCliCheckFormAnswers, aiFormConsumerSessions } =
    flowFormConsumerKinds(graph.nodes.values());

  if (hasCliCheckFormAnswers) {
    const dpDecision = evaluateHostCapability(host, lease, {
      kind: "data_plane_media",
    });
    if (!dpDecision.allowed) return "host_transport_operations_unavailable";
  }

  if (aiFormConsumerSessions.length > 0) {
    const targetRunnerIds = [
      ...new Set(
        aiFormConsumerSessions
          .map(
            (sessionName) =>
              demand.sessionRunners?.[sessionName] ?? demand.runnerIds[0],
          )
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ];
    if (targetRunnerIds.length === 0) {
      return "structured_ask_version_unavailable";
    }
    const runners = await db
      .select({
        id: platformAcpRunners.id,
        adapter: platformAcpRunners.adapter,
        model: platformAcpRunners.model,
      })
      .from(platformAcpRunners)
      .where(
        and(
          inArray(platformAcpRunners.id, targetRunnerIds),
          eq(platformAcpRunners.enabled, true),
        ),
      );
    const runnerById = new Map(runners.map((r) => [r.id, r]));
    for (const id of targetRunnerIds) {
      const runner = runnerById.get(id);
      if (!runner) return "structured_ask_version_unavailable";
      const aiDecision = evaluateHostCapability(host, lease, {
        kind: "ai_file_question",
        runner: { adapter: runner.adapter, model: runner.model },
        domain: "flow",
      });
      if (!aiDecision.allowed) return "structured_ask_version_unavailable";
    }
  }

  return null;
}

async function enrolledPlacementEvidence(db: Db, host: ExecutionHost, demand: PlacementDemand) {
  const lease = await readActiveDeliveryLease(db, host.id);
  if (!lease) return { reason: "launch_execution_host_unavailable" } as const;
  const refusal = runnerTransportRefusal(lease.effectiveOperations);
  if (refusal) return { reason: refusal } as const;
  if (!await supportsWorkspaceDemand(db, demand, lease.effectiveOperations))
    return { reason: "host_transport_operations_unavailable" } as const;
  const capabilityRefusal = await placementCapabilityRefusal(db, host, lease, demand);
  if (capabilityRefusal) return { reason: capabilityRefusal } as const;
  const [scoped] = await db.select({ enrollment: executionHostEnrollments, observed: executionHostObservations })
    .from(executionHostEnrollments).innerJoin(executionHostObservations,
      eq(executionHostObservations.hostId, executionHostEnrollments.hostId))
    .where(eq(executionHostEnrollments.hostId, host.id));
  if (!scoped || scoped.observed.ownerSlots === null) return { reason: "launch_execution_host_unavailable" } as const;
  if (scoped.enrollment.drainRequestedAt) return { reason: "launch_execution_host_draining" } as const;
  const total = Math.min(scoped.observed.ownerSlots, scoped.enrollment.slotCeiling ?? scoped.observed.ownerSlots);
  const source = await readLaunchSourceHost(db, demand.projectId, host.id).catch((error: unknown) => {
    if (isMaisterError(error) && error.code === "EXECUTOR_UNAVAILABLE" &&
        error.details?.reason === "launch_source_host_unavailable") return null;
    throw error;
  });
  if (!source?.binding || source.binding.sessionId !== lease.sessionId)
    return { reason: "project_binding_required" } as const;
  const runnerIds = [...new Set(demand.runnerIds)];
  const profile = executionProfileDigest(lease);
  const evidence = await db.select({ ready: executionHostProjectReadiness, runner: platformAcpRunners })
    .from(executionHostProjectReadiness)
    .innerJoin(platformAcpRunners, eq(platformAcpRunners.id, executionHostProjectReadiness.runnerId))
    .where(and(
      eq(executionHostProjectReadiness.hostId, host.id),
      eq(executionHostProjectReadiness.projectId, demand.projectId),
      eq(executionHostProjectReadiness.grantRevision, BigInt(source.binding.grantRevision)),
      eq(executionHostProjectReadiness.observationId, scoped.observed.observationId),
      inArray(executionHostProjectReadiness.runnerId, runnerIds),
      sql`${executionHostProjectReadiness.expiresAt} > statement_timestamp()`,
    ));
  const current = new Map(evidence
    .filter(({ ready, runner }) => runner.enabled &&
      matchesProjectRunnerEvidence(ready, projectRunnerRevision(runner), profile))
    .map(({ ready }) => [ready.runnerId, ready.reason] as const));
  // Surface a known refusal before pending probes, in Flow order regardless of SQL row order.
  for (const runnerId of runnerIds) {
    const reason = current.get(runnerId);
    if (reason) return { reason, runnerId } as const;
  }
  const pending = runnerIds.find((id) => !current.has(id));
  if (pending !== undefined)
    return { reason: "launch_runner_readiness_required", runnerId: pending } as const;
  return {
    total, witness: { kind: "outbound", source: source.binding, observationId: scoped.observed.observationId, profile, runnerIds },
  } as const;
}

const runnerReadiness = z.enum(PROJECT_DEFAULT_RUNNER_READINESS);

export async function enrolledLaunchRunnerPreview(
  db: Db,
  projectId: string,
  hostId: string,
  runnerIds: readonly string[],
  flowRevisionId?: string,
  sessionRunners?: Readonly<Record<string, string>>,
) {
  const [host] = await db.select().from(executionHosts).where(eq(executionHosts.id, hostId));
  if (!host || host.retiredAt || host.kind !== "outbound") return null;
  await noteInteractiveRunnerDemand(db, projectId, runnerIds);
  const result = await enrolledPlacementEvidence(db, host, {
    projectId,
    runnerIds,
    flowRevisionId,
    sessionRunners,
  });
  const reason = runnerReadiness.safeParse(result.reason);
  const readiness = result.total !== undefined ? "ready" : reason.success ? reason.data
    : result.reason === "project_binding_required" ? "binding_pending"
    : result.reason === "launch_execution_host_unavailable" ? "host_disconnected" : "probe_pending";
  return {
    id: hostId, displayName: host.displayName, readiness,
    ...(result.runnerId ? { runnerId: result.runnerId } : {}),
  };
}

const directRunnerEvidence = z.strictObject({ checkedAt: z.iso.datetime(), revisions: z.record(z.string(), z.string()) });

async function directRunnersAreReady(db: Db, host: ExecutionHost, runnerIds: readonly string[]): Promise<boolean> {
  if (runnerIds.length === 0) return true;
  const evidence = directRunnerEvidence.safeParse(host.capabilities.directProjectRunners);
  if (!evidence.success || Date.now() - Date.parse(evidence.data.checkedAt) > 60_000) return false;
  const runners = await db.select().from(platformAcpRunners)
    .where(and(inArray(platformAcpRunners.id, [...runnerIds]), eq(platformAcpRunners.enabled, true)));
  return runners.length === new Set(runnerIds).size && runners.every((runner) =>
    evidence.data.revisions[runner.id] === projectRunnerRevision(runner));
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
    flowRevisionId: intent.settingsSnapshot.flowRevisionId ?? undefined,
    agentId: intent.settingsSnapshot.agentId ?? undefined,
    readOnlyCheckout: intent.settingsSnapshot.workspace === "repo_read",
    policyKind,
  };
}

async function candidateFor(db: Db, demand: PlacementDemand, hostId: string, firstEffect?: Reservation): Promise<Selection> {
  const [host] = await db.select().from(executionHosts).where(eq(executionHosts.id, hostId)).for("share");
  return eligibleCandidate(db, demand, host, firstEffect);
}

async function eligibleCandidate(db: Db, demand: PlacementDemand, host: ExecutionHost | undefined, firstEffect?: Reservation): Promise<Selection> {
  if (!host || host.retiredAt) return { reason: "launch_execution_host_unavailable" };
  const hostId = host.id;
  const [pressure] = await db.select({ hostId: executionHostPressure.executionHostId })
    .from(executionHostPressure).where(eq(executionHostPressure.executionHostId, hostId));
  if (pressure) return { reason: "host_pressured" };
  try {
    let offered: Omit<Candidate, "hostId" | "occupied" | "lastAssigned">;
    if (host.kind === "outbound") {
      const evidence = await enrolledPlacementEvidence(db, host, demand);
      if (evidence.total === undefined) return { reason: evidence.reason };
      offered = { total: evidence.total, witness: evidence.witness };
    } else {
      const direct = configuredExecutionEndpointForHost(host.hostKey);
      if (!direct || host.readiness !== "ready") return { reason: "launch_execution_host_unavailable" };
      if (!usesHostWorkspacePreparation(host)) return { reason: "host_transport_operations_unavailable" };
      if (direct.draining) return { reason: "launch_execution_host_draining" };
      if (direct.maxConcurrentRuns === undefined) return { reason: "launch_execution_host_limit_required" };
      const capabilityRefusal = await placementCapabilityRefusal(db, host, null, demand);
      if (capabilityRefusal) return { reason: capabilityRefusal };
      if (demand.policyKind === "anyEligible" && !await directRunnersAreReady(db, host, demand.runnerIds))
        return { reason: "launch_runner_readiness_required" };
      await readLaunchSourceHost(db, demand.projectId, hostId);
      offered = { total: direct.maxConcurrentRuns, witness: { kind: "local_direct", policyKind: demand.policyKind } };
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
    else if (reason !== "launch_execution_host_capacity") reason = selection.reason;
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
  const ids = await launchSourceHostIds(db, projectId, policy);
  const runnerIds = typeof runner === "string" ? [runner] : runner;
  const selection = await selectPlacement(db, { projectId, runnerIds, policyKind: policy.kind, ...workspace }, ids);
  if (!selection.candidate)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "No eligible supervisor can start this project Run", {
      details: { reason: selection.reason },
    });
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
  if (!retained.candidate)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The supervisor can no longer accept this project Run", {
      details: { reason: retained.reason },
    });
  if (retained.candidate.witness.kind !== candidate.witness.kind ||
    retained.candidate.witness.kind === "outbound" &&
    workspaceEvidenceDigest(retained.candidate.witness) !== workspaceEvidenceDigest(candidate.witness))
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The supervisor evidence changed before admission", {
      details: { reason: "launch_execution_host_unavailable" },
    });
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
  return selectPlacement(db, taskDemand(intent, request.policyKind ?? undefined), await placementTargets(db, intent, request));
}

async function assertEnrolledPlacementGrant(db: Db, projectId: string, hostId: string): Promise<void> {
  const [scoped] = await db.select({ kind: executionHosts.kind, grant: executionHostProjectGrants.hostId })
    .from(executionHosts)
    .leftJoin(executionHostProjectGrants, and(
      eq(executionHostProjectGrants.hostId, hostId), eq(executionHostProjectGrants.projectId, projectId),
      isNull(executionHostProjectGrants.revokedAt),
    ))
    .where(eq(executionHosts.id, hostId));
  if (scoped?.kind === "outbound" && !scoped.grant)
    throw new MaisterError("PRECONDITION", "The project's grant for this supervisor has been withdrawn", {
      details: { reason: "host_ineligible" },
    });
}

async function placementTargets(db: Db, intent: Intent, request: Request): Promise<readonly string[]> {
  const policy = taskLaunchPlacementSchema.parse(request.policyKind === "pinned"
    ? { kind: "pinned", executionHostId: request.policyHostId } : { kind: request.policyKind });
  const affinity = intent.settingsSnapshot.kind === "agent" && intent.settingsSnapshot.version === 2
    ? intent.settingsSnapshot.agentSnapshot?.sharedRoot?.address?.hostId : undefined;
  if (affinity && policy.kind === "pinned" && policy.executionHostId !== affinity)
    throw new MaisterError("PRECONDITION", "The explicit host differs from the retained shared workspace owner", {
      details: { reason: "shared_root_host_conflict" },
    });
  const retained = effectiveTaskLaunchHostId(intent) ?? affinity;
  return retained ? [retained] : launchSourceHostIds(db, intent.projectId, policy);
}

/** Compare eligible pool heads without taking host locks ahead of the task claim. */
export async function previewFreshTaskLaunchHost(db: Db, intent: Intent, request: Request): Promise<Candidate | undefined> {
  if (!request.policyKind || intent.state !== "queued" || intent.preparationIdentity || intent.runId) return undefined;
  const [project] = await db.select({ revision: projects.executionHostSourceRevision })
    .from(projects).where(eq(projects.id, intent.projectId));
  if (!project || project.revision.toString() !== request.requestWitness?.sourceRevision) return undefined;
  const selection = await selectPlacement(db, taskDemand(intent, request.policyKind), await placementTargets(db, intent, request),
    async (tx, demand, id) => {
      const [host] = await tx.select().from(executionHosts).where(eq(executionHosts.id, id));
      return eligibleCandidate(tx, demand, host);
    });
  return selection.candidate;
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
  const policyKind = reservation.witness.policyKind === "anyEligible" ? "anyEligible" : undefined;
  const current = await candidateFor(db, taskDemand(intent, policyKind), reservation.hostId, reservation);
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
  if (!row) return;
  const { reservation, intent } = row;
  if (reservation.state !== "transferred" || reservation.hostId !== hostId)
    throw new MaisterError("CONFLICT", "The first effect does not match its reserved supervisor", {
      details: { reason: "workspace_preparation_changed", runId, hostId },
    });
  const policyKind = reservation.witness.policyKind === "anyEligible" ? "anyEligible" : undefined;
  const available = await candidateFor(db, taskDemand(intent, policyKind), hostId, reservation);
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
