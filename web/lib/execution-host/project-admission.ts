import "server-only";

import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { PlacementDemand } from "./operation-demand";

import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import pino from "pino";

import {
  COMPANY_EXECUTION,
  WORKSPACE_INTEGRITY,
  WORKSPACE_PREPARE_COMPANY,
} from "../../../runtime/execution-host-profile";
import { OperationalWorkspaceCapabilitySchema } from "../../../runtime/operational-workspace";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import {
  executionHostEnrollments,
  executionHostPressure,
  executionHostProjectReadiness,
  platformAcpRunners,
  projects,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";

import { executionProfileDigest } from "./capability-evidence";
import { lockPlacementHost, readActiveDeliveryLease } from "./enrollment/session-lease";
import {
  evaluateIsolationDemand,
  evaluateOperationDemand,
  readRetainedIsolationDemand,
  requiresIsolation,
  retainedCompanyOperationDemand,
  retainedOperationDemand,
} from "./operation-demand";
import { requireAppliedProjectBinding } from "./project-binding-authority";
import { requireAppliedCompanyBinding } from "./company-bindings";
import { companyRunnerEvidenceReady } from "./company-runner-evidence";
import { directRunnersAreReady } from "./direct-runner-readiness";
import { matchesProjectRunnerEvidence, projectRunnerSmokeDigest, runnerTransportRefusal } from "./project-readiness-predicate";
import {
  configuredExecutionEndpointForHost,
  selectedEndpointAllowsProject,
} from "./selected-endpoint";

type Reader = Pick<Db, "select">;
const log = pino({ name: "project-admission" });

const interactiveDemandSeconds = 120;

/** Refresh the existing demand for an authorized project's resolved runner scope. */
export async function noteInteractiveRunnerDemand(
  db: Db,
  projectId: string,
  runnerIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(runnerIds)];

  if (ids.length === 0) return;
  await db.execute(sql`
    INSERT INTO execution_host_interactive_runner_demand AS demand (project_id, runner_id, expires_at)
    SELECT project.id, runner.id, statement_timestamp() + make_interval(secs => ${interactiveDemandSeconds})
    FROM projects project JOIN platform_acp_runners runner ON runner.id = ANY(${sql.param(ids)}::text[])
    WHERE project.id = ${projectId} AND project.archived_at IS NULL AND runner.enabled
    ON CONFLICT (project_id, runner_id) DO UPDATE SET expires_at = excluded.expires_at
    WHERE demand.expires_at < statement_timestamp() + interval '90 seconds'
  `);
}

export async function readRunnerEvidence(
  db: Reader, lease: ActiveDeliveryLease, demand: PlacementDemand, grantRevision: string,
) {
  const runnerIds = [...new Set(demand.runnerIds)];
  const profile = executionProfileDigest(lease);
  if (!lease.observationId) return { reason: "launch_execution_host_unavailable" } as const;
  const evidence = await db.select({ ready: executionHostProjectReadiness, runner: platformAcpRunners })
    .from(executionHostProjectReadiness)
    .innerJoin(
      platformAcpRunners,
      eq(platformAcpRunners.id, executionHostProjectReadiness.runnerId),
    )
    .where(
      and(
        eq(executionHostProjectReadiness.hostId, lease.hostId),
        eq(executionHostProjectReadiness.projectId, demand.projectId),
        eq(executionHostProjectReadiness.grantRevision, BigInt(grantRevision)),
        eq(executionHostProjectReadiness.observationId, lease.observationId),
        inArray(executionHostProjectReadiness.runnerId, runnerIds),
        sql`${executionHostProjectReadiness.expiresAt} > statement_timestamp()`,
      ),
    );
  const current = new Map(
    evidence
      .filter(
        ({ ready, runner }) =>
          runner.enabled &&
          (!demand.runnerConfigs?.[runner.id] ||
            demand.runnerConfigs[runner.id] ===
              workspaceEvidenceDigest(
                snapshotRunner(runnerCatalogEntry(runner)),
              )) &&
          matchesProjectRunnerEvidence(
            ready,
            projectRunnerRevision(runner),
            profile,
            projectRunnerSmokeDigest(runner),
            { requiresRepositorySource: demand.requiresRepositorySource },
          ),
      )
      .map(
        ({ ready }) =>
          [
            ready.runnerId,
            demand.requiresRepositorySource === false &&
            ready.reason === "git_source_unavailable"
              ? null
              : ready.reason,
          ] as const,
      ),
  );
  log.debug(
    {
      hostId: lease.hostId,
      projectId: demand.projectId,
      profile,
      required: runnerIds.length,
      matched: current.size,
      oldestEvidenceAgeMs: evidence.length
        ? Math.max(
            ...evidence.map(
              ({ ready }) => Date.now() - ready.checkedAt.getTime(),
            ),
          )
        : null,
    },
    "checked project runner evidence",
  );
  return { current, profile, runnerIds, evidence };
}

export async function assessRunnerEvidence(
  db: Reader,
  lease: ActiveDeliveryLease,
  demand: PlacementDemand,
  grantRevision: string,
) {
  const result = await readRunnerEvidence(db, lease, demand, grantRevision);
  if (!result.current) return result;
  const { current, profile, runnerIds, evidence } = result;
  // Surface a known refusal before pending probes, in Flow order regardless of SQL row order.
  for (const runnerId of runnerIds) {
    const reason = current.get(runnerId);
    if (reason) return { reason, runnerId } as const;
  }
  const pending = runnerIds.find((id) => !current.has(id));
  if (pending !== undefined)
    return { reason: "launch_runner_readiness_required", runnerId: pending } as const;
  const runnerDigest = workspaceEvidenceDigest(evidence.map(({ ready }) =>
    [ready.runnerId, ready.runnerRevision, ready.runnerSmokeProfileDigest]).sort(([a], [b]) => String(a).localeCompare(String(b))));
  return { profile, runnerIds, runnerDigest } as const;
}

/** Re-evaluate the original owner before the first interactive effect or a new assignment epoch. */
export async function assertRetainedProjectDemand(
  db: Reader,
  runId: string,
  hostId: string,
  claim?: { assignmentId: string; operation: string },
  options?: { isFirstEffect?: boolean },
): Promise<void> {
  const host = await lockPlacementHost(db, hostId);
  const refuse = (reason: string, operation?: string) => new MaisterError(
    "EXECUTOR_UNAVAILABLE", "The original supervisor cannot currently execute the pinned Run",
    { details: { reason, runId, hostId, assignmentId: claim?.assignmentId, operation } },
  );
  if (host?.kind === "local_direct") {
    const isolationDemand = await readRetainedIsolationDemand(db, runId);
    if (requiresIsolation(isolationDemand.isolation)) {
      const isolation = evaluateIsolationDemand(host, null, isolationDemand);
      if (isolation.reason) throw refuse(isolation.reason, claim?.operation);
      if (!(await directRunnersAreReady(db, host, isolationDemand.runnerIds)))
        throw refuse("launch_runner_readiness_required", claim?.operation);
    }
  }
  if (options?.isFirstEffect) {
    if (!host || host.retiredAt) throw refuse("launch_execution_host_unavailable", claim?.operation);
    const [pressure] = await db
      .select({ hostId: executionHostPressure.executionHostId })
      .from(executionHostPressure)
      .where(eq(executionHostPressure.executionHostId, hostId));
    if (pressure) throw refuse("host_pressured", claim?.operation);
    if (host.kind === "local_direct") {
      const direct = configuredExecutionEndpointForHost(host.hostKey);
      if (!direct || host.readiness !== "ready")
        throw refuse("launch_execution_host_unavailable", claim?.operation);
      if (direct.draining)
        throw refuse("launch_execution_host_draining", claim?.operation);
      const demand = await retainedOperationDemand(db, runId);
      if (demand) {
        if (!selectedEndpointAllowsProject(demand.projectId, host.hostKey)) {
          throw refuse("host_ineligible", claim?.operation);
        }
        const [activeProject] = await db
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              eq(projects.id, demand.projectId),
              isNull(projects.archivedAt),
              ne(projects.sourceKind, "remote"),
            ),
          )
          .limit(1);
        if (!activeProject) {
          throw refuse("host_ineligible", claim?.operation);
        }
        const decision = await evaluateOperationDemand(db, host, null, demand);
        if (decision.reason) throw refuse(decision.reason, decision.missing);
      }
      return;
    }
  }
  if (host?.kind !== "outbound") return;
  if (options?.isFirstEffect) {
    const [enrollment] = await db
      .select({
        drainRequestedAt: executionHostEnrollments.drainRequestedAt,
        credentialRevokedAt: executionHostEnrollments.credentialRevokedAt,
      })
      .from(executionHostEnrollments)
      .where(eq(executionHostEnrollments.hostId, hostId));
    if (enrollment?.credentialRevokedAt)
      throw refuse("launch_execution_host_unavailable", claim?.operation);
    if (enrollment?.drainRequestedAt)
      throw refuse("launch_execution_host_draining", claim?.operation);
  }
  const demand = await retainedOperationDemand(db, runId);
  const companyDemand = demand ? null : await retainedCompanyOperationDemand(db, runId);
  if (companyDemand) {
    const lease = host.retiredAt ? undefined : await readActiveDeliveryLease(db, hostId);
    if (!lease) throw refuse("host_channel_unavailable", claim?.operation);
    const isolation = evaluateIsolationDemand(host, lease, companyDemand);
    if (isolation.reason) throw refuse(isolation.reason, claim?.operation);
    const effective = new Set(lease.effectiveOperations);
    if (
      !effective.has(COMPANY_EXECUTION) ||
      !effective.has(WORKSPACE_PREPARE_COMPANY)
    ) {
      throw refuse("workspace_protocol_unsupported", COMPANY_EXECUTION);
    }
    if (
      !effective.has("sendWorkspaceIntegrityCommand") ||
      !effective.has(WORKSPACE_INTEGRITY)
    ) {
      throw refuse("operational_integrity_unsupported", "sendWorkspaceIntegrityCommand");
    }
    if (claim && !effective.has(claim.operation)) {
      throw refuse("host_channel_unavailable", claim.operation);
    }
    const wsProto = Array.isArray(host.capabilities.workspaceProtocol)
      ? host.capabilities.workspaceProtocol
      : [];
    const opWs = OperationalWorkspaceCapabilitySchema.safeParse(
      host.capabilities.operationalWorkspace,
    );
    if (!wsProto.includes(1) || !opWs.success || !opWs.data.companyWorkspace) {
      throw refuse("workspace_protocol_unsupported", claim?.operation);
    }
    const binding = await requireAppliedCompanyBinding(db, hostId, companyDemand.companyId).catch(
      (error: unknown) => {
        if (
          isMaisterError(error) &&
          (error.details?.reason === "company_binding_required" ||
            error.details?.reason === "company_host_grant_required" ||
            error.details?.reason === "host_channel_unavailable" ||
            error.details?.reason === "workspace_protocol_unsupported")
        ) {
          throw refuse(String(error.details.reason), claim?.operation);
        }
        throw error;
      },
    );
    if (requiresIsolation(companyDemand.isolation) &&
      !(await companyRunnerEvidenceReady(db, lease, companyDemand, BigInt(binding.grantRevision))))
      throw refuse("execution_host_runner_unavailable", claim?.operation);
    return;
  }
  const scoped = demand && (demand.flowRevisionId || demand.agentId || demand.runnerIds.length);
  if (!claim && !scoped) return;
  const lease = host.retiredAt ? undefined : await readActiveDeliveryLease(db, hostId);
  if (!lease) throw refuse("host_channel_unavailable", claim?.operation);
  if (!scoped) {
    if (claim && !lease.effectiveOperations.includes(claim.operation))
      throw refuse("host_channel_unavailable", claim.operation);
    return;
  }
  const decision = await evaluateOperationDemand(db, host, lease, demand);
  if (claim && decision.reason)
    throw new MaisterError("PRECONDITION", "The retained supervisor no longer satisfies the pinned Run", {
      details: {
        reason: "host_channel_unavailable", runId, hostId, assignmentId: claim.assignmentId,
        operation: decision.missing, exclusion: decision.reason,
      },
    });
  if (decision.reason)
    throw refuse(
      options?.isFirstEffect ? decision.reason : "host_channel_unavailable",
      decision.missing,
    );
  const refusal = runnerTransportRefusal(lease.effectiveOperations, {
    requiresRepositorySource: demand.requiresRepositorySource,
  });
  if (refusal) throw refuse(refusal);
  const binding = await requireAppliedProjectBinding(db, hostId, demand.projectId).catch((error: unknown) => {
    if (isMaisterError(error) && error.details?.reason === "project_binding_required")
      throw refuse("project_binding_required");
    throw error;
  });
  const readiness = await assessRunnerEvidence(db, lease, demand, binding.revision);
  if (readiness.reason) throw refuse(readiness.reason);
}
