import "server-only";

import type { StoredIsolationCapture } from "@/lib/db/isolation-storage-types";

import type { Db } from "./db";
import type { ExecutionHost } from "@/lib/db/schema";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { ExecutionHostTransport } from "./contracts";

import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  COMPANY_EXECUTION,
  WORKSPACE_INTEGRITY,
  WORKSPACE_PREPARE_COMPANY,
  WORKSPACE_RETAINED_DIAGNOSTIC,
  workloadVariants,
} from "../../../runtime/execution-host-profile";
import { OperationalWorkspaceCapabilitySchema } from "../../../runtime/operational-workspace";
import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";
import {
  companies,
  executionHostCompanyGrants,
  executionHostCompanyOffers,
  executionHostCompanyReadiness,
  executionHostEnrollments,
  executionHostObservations,
  executionHostPressure,
  executionHosts,
  platformAcpRunners,
  users,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { companyBindingDigest } from "./company-bindings";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { reservedHostOccupancy } from "./host-capacity-evidence";
import { HOST_PRESSURED_REASON } from "./host-pressure";
import { localHost } from "./resolver";
import { configuredExecutionEndpointForHost } from "./selected-endpoint";
import { evaluateIsolationDemand, requiresIsolation } from "./operation-demand";
import { directRunnersAreReady } from "./direct-runner-readiness";
import { projectRunnerSmokeDigest } from "./project-readiness-predicate";
import { executionProfileDigest } from "./capability-evidence";

const COMPANY_RUNNER_READINESS_TTL_MS = 24 * 60 * 60 * 1000;

const log = pino({
  name: "company.placement",
  level: process.env.LOG_LEVEL ?? "info",
});

export type CompanyPlacementPolicy =
  | Readonly<{ kind: "inherit" }>
  | Readonly<{ kind: "anyEligible" }>
  | Readonly<{ kind: "pinned"; executionHostId: string }>;

export type CompanyPlacementDemand = Readonly<{
  companyId: string;
  placement: CompanyPlacementPolicy;
  runnerIds: readonly string[];
  requireOperationalIntegrity?: boolean;
  requireSessionResume?: boolean;
  requireRunnerReadiness?: boolean;
  allowLocalFallback?: boolean;
  transport?: ExecutionHostTransport;
  isolation?: StoredIsolationCapture | null;
}>;

export type SelectedCompanyExecutionHost = Readonly<{
  hostId: string;
  hostKey: string;
  kind: "local_direct" | "outbound";
  grantRevision: number | null;
  bindingDigest: string | null;
  occupied: number;
  total: number | null;
  isolationCapabilityDigest?: string;
}>;

export type CompanyPlacementResult =
  | Readonly<{
      ok: true;
      selected: SelectedCompanyExecutionHost;
    }>
  | Readonly<{
      ok: false;
      reason: string;
      hostId?: string;
      missingOperation?: string;
    }>;

export const REQUIRED_COMPANY_OUTBOUND_OPERATIONS = [
  "sendWorkspacePreparation",
  "sendWorkspaceMaterialization",
  "getWorkspaceCommandReceipt",
  "getCommandReceipt",
  "retireCommand",
  "streamRuntimeEvents",
  "acknowledgeRuntimeEvents",
  "reserveRuntimeObject",
  "uploadRuntimeObject",
  "deleteRuntimeObject",
  "openRuntimeObjectContent",
  "getWorkspaceStatus",
  "createSession",
  "startPrompt",
  "checkpointSession",
  "cancelPrompt",
  "deleteSession",
  "listSessionsForRun",
  "deliverInput",
  "sendRetainedWorkspaceCommand",
  workloadVariants.sendRetainedWorkspaceCommand.token,
  WORKSPACE_RETAINED_DIAGNOSTIC,
  "applyCompanyBinding",
  "probeCompanyFacade",
  "checkCompanyRunner",
  COMPANY_EXECUTION,
  WORKSPACE_PREPARE_COMPANY,
] as const;

type HostEval =
  | Readonly<{
      ok: true;
      candidate: SelectedCompanyExecutionHost;
    }>
  | Readonly<{
      ok: false;
      reason: string;
      missingOperation?: string;
    }>;

async function hostOccupancyCount(db: Db, hostId: string): Promise<number> {
  const {
    rows: [row],
  } = await db.execute<{ occupied: number }>(sql`
    SELECT ${reservedHostOccupancy(hostId)}::int AS occupied
  `);
  return row?.occupied ?? 0;
}

export async function companyRunnerEvidenceReady(
  db: Pick<Db, "select">,
  lease: ActiveDeliveryLease,
  demand: Pick<CompanyPlacementDemand, "companyId" | "isolation" | "runnerIds">,
  grantRevision: bigint,
): Promise<boolean> {
  const uniqueRunners = [...new Set(demand.runnerIds)];
  if (uniqueRunners.length === 0) return true;
    const readinessRows = await db
      .select({
        runnerId: executionHostCompanyReadiness.runnerId,
        ready: executionHostCompanyReadiness.ready,
        observedAt: executionHostCompanyReadiness.observedAt,
        effectiveProfileDigest: executionHostCompanyReadiness.effectiveProfileDigest,
        smokeProfileDigest: executionHostCompanyReadiness.runnerSmokeProfileDigest,
      })
      .from(executionHostCompanyReadiness)
      .where(
        and(
          eq(executionHostCompanyReadiness.hostId, lease.hostId),
          eq(executionHostCompanyReadiness.companyId, demand.companyId),
          eq(
            executionHostCompanyReadiness.grantRevision,
            grantRevision,
          ),
          inArray(executionHostCompanyReadiness.runnerId, uniqueRunners),
        ),
      );
    const byRunner = new Map(readinessRows.map((row) => [row.runnerId, row]));
    const staleCutoffMs = Date.now() - COMPANY_RUNNER_READINESS_TTL_MS;
    const protectedRunners = requiresIsolation(demand.isolation)
      ? await db.select().from(platformAcpRunners).where(and(
          inArray(platformAcpRunners.id, uniqueRunners), eq(platformAcpRunners.enabled, true)))
      : [];
    const exactSmokeDigests = new Map(protectedRunners.map((runner) => [runner.id, { digest: projectRunnerSmokeDigest(runner), updatedAt: runner.updatedAt }]));
    for (const runnerId of uniqueRunners) {
      const row = byRunner.get(runnerId);
      const expected = exactSmokeDigests.get(runnerId);
      if (
        !row ||
        !row.ready ||
        row.observedAt.getTime() < staleCutoffMs ||
        (requiresIsolation(demand.isolation) && (
          row.effectiveProfileDigest !== executionProfileDigest(lease) ||
          !expected || row.smokeProfileDigest !== expected.digest || row.observedAt < expected.updatedAt
        ))
      ) {
        return false;
      }
    }
  return true;
}

async function evaluateCompanyHostCandidate(
  db: Db,
  host: ExecutionHost,
  demand: CompanyPlacementDemand,
): Promise<HostEval> {
  if (host.retiredAt !== null) {
    return { ok: false, reason: "execution_host_unavailable" };
  }

  const [pressure] = await db
    .select({ hostId: executionHostPressure.executionHostId })
    .from(executionHostPressure)
    .where(eq(executionHostPressure.executionHostId, host.id))
    .limit(1);
  if (pressure) {
    return { ok: false, reason: HOST_PRESSURED_REASON };
  }

  // Primary/local_direct fallback when explicitly allowed and no grant is required
  if (host.kind === "local_direct") {
    const [enrollment] = await db
      .select({ hostId: executionHostEnrollments.hostId })
      .from(executionHostEnrollments)
      .where(eq(executionHostEnrollments.hostId, host.id))
      .limit(1);
    if (!enrollment) {
      if (host.readiness !== "ready") {
        return { ok: false, reason: "execution_host_unavailable" };
      }
      const settings = configuredExecutionEndpointForHost(host.hostKey);
      if (settings?.draining) {
        return { ok: false, reason: "execution_host_draining" };
      }
      const isolation = evaluateIsolationDemand(host, null, demand);
      if (isolation.reason) return { ok: false, reason: isolation.reason };
      if (requiresIsolation(demand.isolation) && !(await directRunnersAreReady(db, host, demand.runnerIds)))
        return { ok: false, reason: "execution_host_runner_unavailable" };
      const uniqueRunners = [...new Set(demand.runnerIds)];
      if (demand.requireSessionResume && uniqueRunners.length > 0) {
        const runnerRows = await db
          .select({
            id: platformAcpRunners.id,
            adapter: platformAcpRunners.adapter,
          })
          .from(platformAcpRunners)
          .where(inArray(platformAcpRunners.id, uniqueRunners));
        const unsupported = runnerRows.find(
          (runner) =>
            getAdapterSupportById(runner.adapter)?.resumeStrategy !==
            "session_resume",
        );
        if (unsupported) {
          return { ok: false, reason: "adapter_resume_unsupported" };
        }
      }
      const occupied = await hostOccupancyCount(db, host.id);
      const total = settings?.maxConcurrentRuns ?? null;
      if (total !== null && occupied >= total) {
        return { ok: false, reason: "execution_host_capacity_exhausted" };
      }
      return {
        ok: true,
        candidate: {
          hostId: host.id,
          hostKey: host.hostKey,
          kind: "local_direct",
          grantRevision: null,
          bindingDigest: null,
          occupied,
          total,
          ...(isolation.digest ? { isolationCapabilityDigest: isolation.digest } : {}),
        },
      };
    }
  }

  // Enrolled host: require active non-revoked company grant (never borrow project grants)
  const [grantRow] = await db
    .select({
      grant: executionHostCompanyGrants,
      enrollment: executionHostEnrollments,
      ownerStatus: users.accountStatus,
      offerWithdrawnAt: executionHostCompanyOffers.withdrawnAt,
      offerRevision: executionHostCompanyOffers.revision,
    })
    .from(executionHostCompanyGrants)
    .innerJoin(
      executionHostEnrollments,
      eq(executionHostEnrollments.hostId, executionHostCompanyGrants.hostId),
    )
    .leftJoin(users, eq(users.id, executionHostEnrollments.ownerUserId))
    .leftJoin(
      executionHostCompanyOffers,
      and(
        eq(executionHostCompanyOffers.hostId, executionHostCompanyGrants.hostId),
        eq(
          executionHostCompanyOffers.companyId,
          executionHostCompanyGrants.companyId,
        ),
        eq(
          executionHostCompanyOffers.revision,
          executionHostCompanyGrants.offerRevision,
        ),
      ),
    )
    .where(
      and(
        eq(executionHostCompanyGrants.hostId, host.id),
        eq(executionHostCompanyGrants.companyId, demand.companyId),
        isNull(executionHostCompanyGrants.revokedAt),
      ),
    )
    .orderBy(desc(executionHostCompanyGrants.revision))
    .limit(1);

  if (
    !grantRow ||
    grantRow.enrollment.credentialRevokedAt !== null ||
    (grantRow.enrollment.ownerUserId !== null &&
      (grantRow.ownerStatus !== "active" ||
        grantRow.offerRevision === null ||
        grantRow.offerWithdrawnAt !== null))
  ) {
    return { ok: false, reason: "company_host_grant_required" };
  }

  if (grantRow.enrollment.drainRequestedAt !== null) {
    return { ok: false, reason: "execution_host_draining" };
  }

  const expectedDigest = companyBindingDigest({
    hostId: host.id,
    companyId: demand.companyId,
    offerRevision: grantRow.grant.offerRevision?.toString() ?? null,
  });
  if (grantRow.grant.bindingDigest !== expectedDigest) {
    return { ok: false, reason: "company_binding_required" };
  }

  const lease = await readActiveDeliveryLease(db, host.id);
  if (!lease) {
    return { ok: false, reason: "execution_host_unavailable" };
  }
  const isolation = evaluateIsolationDemand(host, lease, demand);
  if (isolation.reason) return { ok: false, reason: isolation.reason };

  const effective = new Set(lease.effectiveOperations);
  const missingOp = REQUIRED_COMPANY_OUTBOUND_OPERATIONS.find(
    (op) => !effective.has(op),
  );
  if (missingOp) {
    const reason =
      missingOp === COMPANY_EXECUTION || missingOp === WORKSPACE_PREPARE_COMPANY
        ? "workspace_protocol_unsupported"
        : "host_transport_operations_unavailable";
    return { ok: false, reason, missingOperation: missingOp };
  }

  const wsProto = Array.isArray(host.capabilities.workspaceProtocol)
    ? host.capabilities.workspaceProtocol
    : [];
  const opWsParsed = OperationalWorkspaceCapabilitySchema.safeParse(
    host.capabilities.operationalWorkspace,
  );
  if (!wsProto.includes(1) || !opWsParsed.success || !opWsParsed.data.companyWorkspace) {
    return { ok: false, reason: "workspace_protocol_unsupported" };
  }

  if (demand.requireOperationalIntegrity !== false) {
    if (
      !effective.has("sendWorkspaceIntegrityCommand") ||
      !effective.has(WORKSPACE_INTEGRITY)
    ) {
      return {
        ok: false,
        reason: "operational_integrity_unsupported",
        missingOperation: "sendWorkspaceIntegrityCommand",
      };
    }
  }

  if (
    grantRow.grant.bindingAckAction !== "install" ||
    grantRow.grant.bindingAckGeneration === null ||
    grantRow.grant.bindingAckGeneration !== lease.generation
  ) {
    return { ok: false, reason: "company_binding_required" };
  }

  const uniqueRunners = [...new Set(demand.runnerIds)];
  if (demand.requireSessionResume && uniqueRunners.length > 0) {
    const runnerRows = await db
      .select({
        id: platformAcpRunners.id,
        adapter: platformAcpRunners.adapter,
      })
      .from(platformAcpRunners)
      .where(inArray(platformAcpRunners.id, uniqueRunners));
    const unsupported = runnerRows.find(
      (runner) =>
        getAdapterSupportById(runner.adapter)?.resumeStrategy !==
        "session_resume",
    );
    if (unsupported) {
      return { ok: false, reason: "adapter_resume_unsupported" };
    }
  }

  if ((demand.requireRunnerReadiness || requiresIsolation(demand.isolation)) &&
    !(await companyRunnerEvidenceReady(db, lease, demand, grantRow.grant.revision))) {
    return { ok: false, reason: "execution_host_runner_unavailable" };
  }

  const [observed] = await db
    .select({
      ownerSlots: executionHostObservations.ownerSlots,
      observationId: executionHostObservations.observationId,
    })
    .from(executionHostObservations)
    .where(eq(executionHostObservations.hostId, host.id))
    .limit(1);
  if (
    !observed ||
    observed.ownerSlots === null ||
    observed.observationId !== lease.observationId
  ) {
    return { ok: false, reason: "execution_host_unavailable" };
  }

  const total = Math.min(
    observed.ownerSlots,
    grantRow.enrollment.slotCeiling ?? observed.ownerSlots,
  );
  const occupied = await hostOccupancyCount(db, host.id);
  if (occupied >= total) {
    return { ok: false, reason: "execution_host_capacity_exhausted" };
  }

  return {
    ok: true,
    candidate: {
      hostId: host.id,
      hostKey: host.hostKey,
      kind: host.kind,
      grantRevision: Number(grantRow.grant.revision),
      bindingDigest: grantRow.grant.bindingDigest,
      occupied,
      total,
      ...(isolation.digest ? { isolationCapabilityDigest: isolation.digest } : {}),
    },
  };
}

export async function selectCompanyExecutionHost(
  db: Db,
  demand: CompanyPlacementDemand,
): Promise<CompanyPlacementResult> {
  const [company] = await db
    .select({
      id: companies.id,
      defaultExecutionHostId: companies.defaultExecutionHostId,
      executionHostAutoPlacement: companies.executionHostAutoPlacement,
    })
    .from(companies)
    .where(eq(companies.id, demand.companyId))
    .limit(1);

  if (!company) {
    return { ok: false, reason: "company_host_grant_required" };
  }

  const pinnedHostId =
    demand.placement.kind === "pinned"
      ? demand.placement.executionHostId
      : demand.placement.kind === "inherit"
        ? company.defaultExecutionHostId
        : null;

  if (pinnedHostId !== null) {
    const [host] = await db
      .select()
      .from(executionHosts)
      .where(eq(executionHosts.id, pinnedHostId))
      .limit(1);
    if (!host) {
      log.warn(
        {
          companyId: demand.companyId,
          hostId: pinnedHostId,
          reason: "execution_host_unavailable",
        },
        "pinned company execution host not found",
      );
      return {
        ok: false,
        reason: "execution_host_unavailable",
        hostId: pinnedHostId,
      };
    }
    const evaluated = await evaluateCompanyHostCandidate(db, host, demand);
    if (!evaluated.ok) {
      log.debug(
        {
          companyId: demand.companyId,
          hostId: host.id,
          reason: evaluated.reason,
          missingOperation: evaluated.missingOperation,
        },
        "pinned company execution host refused",
      );
      return {
        ok: false,
        reason: evaluated.reason,
        hostId: host.id,
        missingOperation: evaluated.missingOperation,
      };
    }
    log.info(
      {
        companyId: demand.companyId,
        hostId: evaluated.candidate.hostId,
        grantRevision: evaluated.candidate.grantRevision,
        policy: demand.placement.kind,
      },
      "company execution host selected",
    );
    return { ok: true, selected: evaluated.candidate };
  }

  // Inherit with neither default host nor auto placement -> local primary host when permitted
  if (
    demand.placement.kind === "inherit" &&
    !company.executionHostAutoPlacement
  ) {
    if (demand.allowLocalFallback === false) {
      return { ok: false, reason: "company_host_grant_required" };
    }
    const local = await localHost({ db, transport: demand.transport });
    const evaluated = await evaluateCompanyHostCandidate(db, local, demand);
    if (!evaluated.ok) {
      return { ok: false, reason: evaluated.reason, hostId: local.id };
    }
    return { ok: true, selected: evaluated.candidate };
  }

  // Auto placement / anyEligible: evaluate all active granted hosts for this company
  const grantedRows = await db
    .select({ host: executionHosts })
    .from(executionHostCompanyGrants)
    .innerJoin(
      executionHosts,
      eq(executionHosts.id, executionHostCompanyGrants.hostId),
    )
    .where(
      and(
        eq(executionHostCompanyGrants.companyId, demand.companyId),
        isNull(executionHostCompanyGrants.revokedAt),
        isNull(executionHosts.retiredAt),
      ),
    );
  const seen = new Set<string>();
  const uniqueHosts: ExecutionHost[] = [];
  for (const row of grantedRows) {
    if (!seen.has(row.host.id)) {
      seen.add(row.host.id);
      uniqueHosts.push(row.host);
    }
  }

  const eligible: SelectedCompanyExecutionHost[] = [];
  let firstRefusal: { reason: string; hostId: string; missingOperation?: string } | null = null;

  for (const host of uniqueHosts) {
    const evaluated = await evaluateCompanyHostCandidate(db, host, demand);
    if (evaluated.ok) {
      eligible.push(evaluated.candidate);
    } else {
      log.debug(
        {
          companyId: demand.companyId,
          hostId: host.id,
          reason: evaluated.reason,
          missingOperation: evaluated.missingOperation,
        },
        "company placement candidate excluded",
      );
      if (!firstRefusal) {
        firstRefusal = {
          reason: evaluated.reason,
          hostId: host.id,
          missingOperation: evaluated.missingOperation,
        };
      }
    }
  }

  if (eligible.length === 0) {
    return {
      ok: false,
      reason: firstRefusal?.reason ?? "company_host_grant_required",
      ...(firstRefusal ? { hostId: firstRefusal.hostId } : {}),
      ...(firstRefusal?.missingOperation
        ? { missingOperation: firstRefusal.missingOperation }
        : {}),
    };
  }

  eligible.sort((a, b) => {
    const ratioA = a.total && a.total > 0 ? a.occupied / a.total : 0;
    const ratioB = b.total && b.total > 0 ? b.occupied / b.total : 0;
    if (ratioA !== ratioB) return ratioA - ratioB;
    if (a.occupied !== b.occupied) return a.occupied - b.occupied;
    return a.hostId.localeCompare(b.hostId);
  });

  const chosen = eligible[0]!;
  log.info(
    {
      companyId: demand.companyId,
      hostId: chosen.hostId,
      grantRevision: chosen.grantRevision,
      occupied: chosen.occupied,
      total: chosen.total,
      policy: demand.placement.kind,
    },
    "company execution host selected via auto placement",
  );
  return { ok: true, selected: chosen };
}

export async function requireCompanyExecutionHost(
  db: Db,
  demand: CompanyPlacementDemand,
): Promise<SelectedCompanyExecutionHost> {
  const result = await selectCompanyExecutionHost(db, demand);
  if (result.ok) return result.selected;
  const code =
    result.reason === "company_host_grant_required" ||
    result.reason === "company_host_offer_required"
      ? "UNAUTHORIZED"
      : result.reason === "execution_host_unavailable" ||
          result.reason === "execution_host_draining" ||
          result.reason === "execution_host_capacity_exhausted" ||
          result.reason === "workspace_protocol_unsupported" ||
          result.reason === "company_binding_required" ||
          result.reason === "host_transport_operations_unavailable" ||
          result.reason === HOST_PRESSURED_REASON
        ? "EXECUTOR_UNAVAILABLE"
        : "PRECONDITION";
  throw new MaisterError(
    code,
    `No eligible execution host available for company workload (${result.reason})`,
    {
      details: {
        reason: result.reason,
        companyId: demand.companyId,
        ...(result.hostId ? { hostId: result.hostId } : {}),
        ...(result.missingOperation
          ? { operation: result.missingOperation }
          : {}),
      },
    },
  );
}
