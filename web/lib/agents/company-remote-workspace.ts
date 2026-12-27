import "server-only";

import type { RunnerCatalogEntry } from "@/lib/acp-runners/resolve";
import type {
  ExecutionAssignment,
  ExecutionHost,
} from "@/lib/db/schema";
import type {
  ExecutionHostTransport,
} from "@/lib/execution-host/contracts";
import type { SupervisorDiagnosticsStatus } from "@/lib/execution-host";
import type { Db } from "@/lib/execution-host/db";
import type {
  CompanyPlacementPolicy,
  SelectedCompanyExecutionHost,
} from "@/lib/execution-host/company-placement";
import type { WorkspaceInputFile } from "@/lib/execution-host/workspace-inputs";

import { randomUUID } from "node:crypto";

import { and, desc, eq, isNull } from "drizzle-orm";
import pino from "pino";

import { OperationalWorkspaceCapabilitySchema } from "../../../runtime/operational-workspace";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";

import { agentDefinitionSha256 } from "./activity-snapshot";

import {
  companySpecialistBindingRevisions,
  companySpecialistBindings,
  executionAssignments,
  executionHostCompanyGrants,
  executionHostCompanyReadiness,
  executionHosts,
  flowRevisions,
  operationalWorkspaceResources,
  platformAcpRunners,
  platformRuntimeSettings,
  runs,
  specialistAssignments,
} from "@/lib/db/schema";
import { inspectFlowRunners } from "@/lib/acp-runners/flow-preflight";
import type { ParsedAgentDefinition } from "@/lib/agents/definition";
import { resolveInstalledAgentDefinition } from "@/lib/agents/effective";
import { MaisterError } from "@/lib/errors";
import {
  previewCompanyAgentIsolationDemand,
  supportsCompanyAgentIsolationCapture,
} from "@/lib/execution-isolation/company-agent-admission";
import {
  assertLaunchIsolationBeforePreparation,
  type ProtectedAgentCompanions,
} from "@/lib/execution-isolation/preflight";
import { requireCompanyExecutionHost } from "@/lib/execution-host/company-placement";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import { reserveHostWorkspace } from "@/lib/execution-host/workspace-preparation";
import { usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-prep-predicates";

import {
  assertRemoteOperationalHostCapable,
  operationalRequiresSessionResume,
  resolveHostStoreIdInTx,
} from "./operational-remote-launch";
import { runnerCatalogEntry } from "./runner-catalog";

const COMPANY_RUNNER_READINESS_TTL_MS = 24 * 60 * 60 * 1000;

const log = pino({
  name: "company.launch",
  level: process.env.LOG_LEVEL ?? "info",
});

export type CompanyLaunchPreflight = Readonly<{
  diagnostics?: SupervisorDiagnosticsStatus;
  standaloneRunnerId?: string;
}>;

export type ResolvedCompanyExecutionHost = Readonly<{
  host: ExecutionHost;
  selected: SelectedCompanyExecutionHost;
  preflight: CompanyLaunchPreflight;
}>;

/**
 * Refuses installation-scoped company specialists when placed on a remote
 * (outbound or host-prepared) supervisor. Installation toolsets remain local-only.
 */
export function assertCompanyToolsetAllowedOnHost(args: Readonly<{
  host: Pick<ExecutionHost, "id" | "kind" | "hostKey" | "capabilities">;
  companyId: string;
  hasInstallationGrant: boolean;
}>): void {
  if (!args.hasInstallationGrant) return;
  if (
    args.host.kind === "outbound" ||
    usesHostWorkspacePreparation(args.host as ExecutionHost)
  ) {
    log.warn(
      {
        companyId: args.companyId,
        hostId: args.host.id,
        hostKind: args.host.kind,
        reason: "installation_toolset_remote_unsupported",
      },
      "refused installation-scoped company specialist on remote execution host",
    );
    throw new MaisterError(
      "PRECONDITION",
      "Installation-scoped company specialists cannot run on remote execution hosts",
      {
        details: {
          reason: "installation_toolset_remote_unsupported",
          companyId: args.companyId,
          hostId: args.host.id,
        },
      },
    );
  }
}

/**
 * Resolve an eligible execution host for a company specialist or coordinator
 * Flow via `company-placement.ts`, prefetching read-only diagnostics OUTSIDE
 * any SQL transaction for `local_direct` hosts and making zero `localHost` or
 * `/diagnostics` calls when a remote host is selected.
 */
export async function resolveCompanyExecutionHost(
  db: Db,
  input: Readonly<{
    companyId: string;
    placement?: CompanyPlacementPolicy;
    runnerIds?: readonly string[];
    standaloneRunnerId?: string;
    platformMcp?: boolean;
    hasInstallationGrant?: boolean;
    allowOptionalCapture?: boolean;
    requireSessionResume?: boolean;
    transport?: ExecutionHostTransport;
  }>,
): Promise<ResolvedCompanyExecutionHost> {
  const standaloneRunnerId =
    !input.hasInstallationGrant &&
    input.runnerIds?.length === 1 &&
    input.runnerIds[0] === input.standaloneRunnerId
      ? input.standaloneRunnerId
      : undefined;

  let isolationDemand = null;
  if (standaloneRunnerId) {
    isolationDemand = await previewCompanyAgentIsolationDemand(
      db,
      standaloneRunnerId,
      { platformMcp: input.platformMcp },
    );
  } else {
    await assertLaunchIsolationBeforePreparation(db, {
      projectId: null,
      runnerIds: input.runnerIds,
      allowOptionalCapture: input.allowOptionalCapture,
    });
  }

  const selected = await requireCompanyExecutionHost(db, {
    companyId: input.companyId,
    placement: input.placement ?? { kind: "inherit" },
    runnerIds: input.runnerIds ?? [],
    requireOperationalIntegrity: true,
    requireSessionResume: input.requireSessionResume,
    requireRunnerReadiness: (input.runnerIds?.length ?? 0) > 0,
    allowLocalFallback: true,
    transport: input.transport,
    ...(isolationDemand ? { isolation: isolationDemand } : {}),
  });

  const [host] = await db
    .select()
    .from(executionHosts)
    .where(eq(executionHosts.id, selected.hostId))
    .limit(1);

  if (!host) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The selected company execution host is no longer registered",
      {
        details: {
          reason: "execution_host_unavailable",
          companyId: input.companyId,
          hostId: selected.hostId,
        },
      },
    );
  }

  assertCompanyToolsetAllowedOnHost({
    host,
    companyId: input.companyId,
    hasInstallationGrant: Boolean(input.hasInstallationGrant),
  });

  const preflight = await prefetchCompanyLaunchPreflight(host, input.transport);

  return { host, selected, preflight: { ...preflight, standaloneRunnerId } };
}

export type CompanyPlacementDemand = Readonly<{
  runnerIds: readonly string[];
  standaloneRunnerId?: string;
  platformMcp?: boolean;
  hasInstallationGrant: boolean;
  requireSessionResume: boolean;
}>;

/**
 * Resolve runner and session-resume placement demand for a standalone company
 * specialist so `company-placement.ts` filters heterogeneous hosts by actual
 * runner readiness and adapter resume capability.
 */
export async function resolveCompanyAgentPlacementDemand(
  db: Db,
  input: Readonly<{
    bindingRunnerId?: string | null;
    agentRunnerId?: string | null;
    definition?: ParsedAgentDefinition | null;
    hasInstallationGrant?: boolean;
  }>,
): Promise<CompanyPlacementDemand> {
  let runnerId = input.bindingRunnerId ?? input.agentRunnerId ?? null;
  if (!runnerId) {
    const [runtime] = await db
      .select({ defaultRunnerId: platformRuntimeSettings.defaultRunnerId })
      .from(platformRuntimeSettings)
      .where(eq(platformRuntimeSettings.id, "singleton"))
      .limit(1);
    runnerId = runtime?.defaultRunnerId ?? null;
  }
  const hasInstallationGrant = Boolean(input.hasInstallationGrant);
  const requireSessionResume = input.definition
    ? operationalRequiresSessionResume({ definition: input.definition })
    : false;

  return {
    runnerIds: runnerId ? [runnerId] : [],
    standaloneRunnerId:
      runnerId &&
      supportsCompanyAgentIsolationCapture(
        input.definition,
        hasInstallationGrant,
      )
        ? runnerId
        : undefined,
    platformMcp: Boolean(input.definition?.platformMcp),
    hasInstallationGrant,
    requireSessionResume,
  };
}

/**
 * Resolve all required runner IDs for a company coordinator Flow manifest so
 * heterogeneous auto-placement selects only hosts ready for every node session.
 */
export async function resolveCompanyFlowPlacementDemand(
  db: Db,
  input: Readonly<{
    bindingRunnerId?: string | null;
    agentRunnerId?: string | null;
    flowDefaultRunnerId?: string | null;
    manifest: Parameters<typeof inspectFlowRunners>[0]["manifest"];
    hasInstallationGrant?: boolean;
  }>,
): Promise<CompanyPlacementDemand> {
  const [[runtime], allRunners] = await Promise.all([
    db
      .select({ defaultRunnerId: platformRuntimeSettings.defaultRunnerId })
      .from(platformRuntimeSettings)
      .where(eq(platformRuntimeSettings.id, "singleton"))
      .limit(1),
    db.select().from(platformAcpRunners),
  ]);
  const catalog = allRunners.map((row) => ({
    ...runnerCatalogEntry(row),
    readinessStatus: row.enabled ? ("Ready" as const) : row.readinessStatus,
  }));
  const inspection = inspectFlowRunners({
    manifest: input.manifest,
    bindings: [],
    launchOverrideRunnerId: input.bindingRunnerId ?? input.agentRunnerId ?? null,
    projectFlow: {},
    platformFlow: { defaultRunnerId: input.flowDefaultRunnerId ?? null },
    project: {},
    platform: { defaultRunnerId: runtime?.defaultRunnerId ?? null },
    runners: catalog,
  });
  const runnerIds = [
    ...new Set(
      inspection.sessions.flatMap((session) =>
        session.status === "resolved" ? [session.resolution.runnerId] : [],
      ),
    ),
  ];
  return {
    runnerIds,
    hasInstallationGrant: Boolean(input.hasInstallationGrant),
    requireSessionResume: false,
  };
}

/**
 * Resolve runner, installation-grant, and session-resume demand for a company
 * specialist binding before opening the reservation transaction.
 */
export async function resolveCompanyBindingPlacementDemand(
  db: Db,
  input: Readonly<{
    companyId: string;
    bindingId: string;
    bindingRevision?: number;
  }>,
): Promise<CompanyPlacementDemand> {
  const [head] = await db
    .select({
      id: companySpecialistBindings.id,
      agentId: companySpecialistBindings.agentId,
      revision: companySpecialistBindings.revision,
    })
    .from(companySpecialistBindings)
    .where(
      and(
        eq(companySpecialistBindings.id, input.bindingId),
        eq(companySpecialistBindings.companyId, input.companyId),
      ),
    )
    .limit(1);
  if (!head) {
    return {
      runnerIds: [],
      hasInstallationGrant: false,
      requireSessionResume: false,
    };
  }
  const targetRevision = input.bindingRevision ?? head.revision;
  const [rev] = await db
    .select({ snapshot: companySpecialistBindingRevisions.snapshot })
    .from(companySpecialistBindingRevisions)
    .where(
      and(
        eq(companySpecialistBindingRevisions.bindingId, head.id),
        eq(companySpecialistBindingRevisions.revision, targetRevision),
      ),
    )
    .limit(1);
  if (!rev) {
    return {
      runnerIds: [],
      hasInstallationGrant: false,
      requireSessionResume: false,
    };
  }
  const snapshot = rev.snapshot;
  const hasInstallationGrant = Boolean(snapshot.installationGrant);

  let effectiveDefinition: ParsedAgentDefinition | null = null;
  let currentStandaloneBinding = false;
  try {
    const resolved = await resolveInstalledAgentDefinition(db, {
      agentId: head.agentId,
      packageInstallId: snapshot.packageInstallId,
    });
    effectiveDefinition = resolved.parsed;
    currentStandaloneBinding =
      targetRevision === head.revision &&
      snapshot.enabled &&
      snapshot.detachedAt === null &&
      snapshot.coordinatorFlowRevisionId === null &&
      resolved.resolvedRevision === snapshot.packageRevision &&
      agentDefinitionSha256(resolved.parsed) === snapshot.definitionSha256;
  } catch {
    effectiveDefinition = null;
  }

  if (snapshot.coordinatorFlowRevisionId) {
    const [flowRev] = await db
      .select({
        manifest: flowRevisions.manifest,
        flowDefaultRunnerId: flowRevisions.defaultRunnerId,
      })
      .from(flowRevisions)
      .where(eq(flowRevisions.id, snapshot.coordinatorFlowRevisionId))
      .limit(1);
    if (flowRev?.manifest) {
      return resolveCompanyFlowPlacementDemand(db, {
        bindingRunnerId: snapshot.runnerId,
        agentRunnerId: effectiveDefinition?.runner ?? null,
        flowDefaultRunnerId: flowRev.flowDefaultRunnerId ?? null,
        manifest: flowRev.manifest as Parameters<
          typeof inspectFlowRunners
        >[0]["manifest"],
        hasInstallationGrant,
      });
    }
  }

  const demand = await resolveCompanyAgentPlacementDemand(db, {
    bindingRunnerId: snapshot.runnerId,
    agentRunnerId: effectiveDefinition?.runner ?? null,
    definition: effectiveDefinition,
    hasInstallationGrant,
  });

  return currentStandaloneBinding
    ? demand
    : { ...demand, standaloneRunnerId: undefined };
}

/**
 * Look up the company ID owning a specialist assignment before opening a
 * reservation transaction so host placement runs outside SQL locks.
 */
export async function lookupAssignmentCompanyId(
  db: Db,
  assignmentId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ companyId: specialistAssignments.companyId })
    .from(specialistAssignments)
    .where(eq(specialistAssignments.id, assignmentId))
    .limit(1);
  return row?.companyId ?? null;
}

/**
 * Prefetch local supervisor diagnostics OUTSIDE any SQL transaction.
 * Outbound hosts validate per-host runner readiness through
 * `execution_host_company_readiness` and never invoke `/diagnostics`.
 */
export async function prefetchCompanyLaunchPreflight(
  host: ExecutionHost,
  transport?: ExecutionHostTransport,
): Promise<CompanyLaunchPreflight> {
  if (host.kind === "outbound") {
    return {};
  }
  const diagnostics = await transportForExecutionHost(
    host,
    transport,
  ).diagnostics({ refresh: true });
  return { diagnostics };
}

/**
 * Build the runner catalog for a company workload on the selected host.
 * On outbound hosts, per-host `execution_host_company_readiness` governs
 * readiness instead of Host A's global `platform_acp_runners.readiness_status`.
 */
export async function loadCompanyHostRunnerCatalog(
  tx: Db,
  host: Pick<ExecutionHost, "id" | "kind">,
  companyId: string,
): Promise<RunnerCatalogEntry[]> {
  const runners = await tx.select().from(platformAcpRunners).for("share");
  if (host.kind !== "outbound") {
    return runners.map(runnerCatalogEntry);
  }

  const [grant] = await tx
    .select({ revision: executionHostCompanyGrants.revision })
    .from(executionHostCompanyGrants)
    .where(
      and(
        eq(executionHostCompanyGrants.hostId, host.id),
        eq(executionHostCompanyGrants.companyId, companyId),
        isNull(executionHostCompanyGrants.revokedAt),
      ),
    )
    .orderBy(desc(executionHostCompanyGrants.revision))
    .limit(1);

  if (!grant) {
    return runners.map((row) => ({
      ...runnerCatalogEntry(row),
      ready: false,
    }));
  }

  const readinessRows = await tx
    .select({
      runnerId: executionHostCompanyReadiness.runnerId,
      ready: executionHostCompanyReadiness.ready,
      observedAt: executionHostCompanyReadiness.observedAt,
    })
    .from(executionHostCompanyReadiness)
    .where(
      and(
        eq(executionHostCompanyReadiness.hostId, host.id),
        eq(executionHostCompanyReadiness.companyId, companyId),
        eq(executionHostCompanyReadiness.grantRevision, grant.revision),
      ),
    );

  const staleCutoffMs = Date.now() - COMPANY_RUNNER_READINESS_TTL_MS;
  const readySet = new Set(
    readinessRows
      .filter(
        (row) => row.ready && row.observedAt.getTime() >= staleCutoffMs,
      )
      .map((row) => row.runnerId),
  );

  return runners.map((row) => ({
    ...runnerCatalogEntry(row),
    ready: row.enabled && readySet.has(row.id),
  }));
}

/**
 * Verify per-host readiness for an existing company run's runner in a SQL
 * transaction. Uses `execution_host_company_readiness` when the run is placed
 * on an outbound host and falls back to `platform_acp_runners.readiness_status`
 * on `local_direct` hosts.
 */
export async function isCompanyRunRunnerReadyInTx(
  tx: Db,
  input: Readonly<{
    runId?: string;
    host?: Pick<ExecutionHost, "id" | "kind"> | null;
    companyId: string;
    runner: Pick<
      typeof platformAcpRunners.$inferSelect,
      "id" | "enabled" | "readinessStatus"
    >;
  }>,
): Promise<boolean> {
  if (!input.runner.enabled) return false;

  let host = input.host ?? null;
  if (!host && input.runId) {
    const [assigned] = await tx
      .select({
        id: executionHosts.id,
        kind: executionHosts.kind,
      })
      .from(runs)
      .innerJoin(
        executionAssignments,
        and(
          eq(executionAssignments.id, runs.executionAssignmentId),
          eq(executionAssignments.runId, runs.id),
        ),
      )
      .innerJoin(
        executionHosts,
        eq(executionHosts.id, executionAssignments.executionHostId),
      )
      .where(eq(runs.id, input.runId))
      .limit(1);
    host = assigned ?? null;
  }

  if (!host || host.kind !== "outbound") {
    return input.runner.readinessStatus === "Ready";
  }

  const [grant] = await tx
    .select({ revision: executionHostCompanyGrants.revision })
    .from(executionHostCompanyGrants)
    .where(
      and(
        eq(executionHostCompanyGrants.hostId, host.id),
        eq(executionHostCompanyGrants.companyId, input.companyId),
        isNull(executionHostCompanyGrants.revokedAt),
      ),
    )
    .orderBy(desc(executionHostCompanyGrants.revision))
    .limit(1);
  if (!grant) return false;

  const [readiness] = await tx
    .select({
      ready: executionHostCompanyReadiness.ready,
      observedAt: executionHostCompanyReadiness.observedAt,
    })
    .from(executionHostCompanyReadiness)
    .where(
      and(
        eq(executionHostCompanyReadiness.hostId, host.id),
        eq(executionHostCompanyReadiness.companyId, input.companyId),
        eq(executionHostCompanyReadiness.grantRevision, grant.revision),
        eq(executionHostCompanyReadiness.runnerId, input.runner.id),
      ),
    )
    .limit(1);

  if (!readiness || !readiness.ready) return false;
  return readiness.observedAt.getTime() >= Date.now() - COMPANY_RUNNER_READINESS_TTL_MS;
}

/**
 * Shared atomic reservation for a company host-owned `emptyDirectory`
 * workspace + `operational_workspace_resources` (`owner_kind = 'company'`) +
 * `workspace_input_captures` + queued `workspace.prepare` command.
 * Reused by both standalone company specialists (T34) and company coordinator
 * Flows (T35) with zero Web filesystem calls.
 */
export async function reserveAddressedCompanyWorkspace(
  tx: Db,
  input: Readonly<{
    runId: string;
    companyId: string;
    host: ExecutionHost;
    assignment: ExecutionAssignment;
    inputDigest?: string;
    workspaceInputs?: readonly WorkspaceInputFile[];
    agentCompanions?: ProtectedAgentCompanions;
  }>,
): Promise<string | null> {
  if (!usesHostWorkspacePreparation(input.host)) {
    return null;
  }

  const lease =
    input.host.kind === "outbound"
      ? await readActiveDeliveryLease(tx, input.host.id)
      : null;

  assertRemoteOperationalHostCapable(input.host, lease);

  const opWs = OperationalWorkspaceCapabilitySchema.safeParse(
    input.host.capabilities.operationalWorkspace,
  );
  if (!opWs.success || !opWs.data.companyWorkspace) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The selected supervisor does not support company operational workspaces",
      {
        details: {
          reason: "workspace_protocol_unsupported",
          hostId: input.host.id,
          companyId: input.companyId,
        },
      },
    );
  }

  const capacityRefusal = await reserveRunHostCapacity(tx, input.runId);
  if (capacityRefusal) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "A supervisor slot is unavailable for this company Run",
      {
        details: {
          reason: capacityRefusal,
          hostId: input.host.id,
          companyId: input.companyId,
        },
      },
    );
  }

  const inputDigest =
    input.inputDigest ??
    workspaceEvidenceDigest({
      scope: "company",
      companyId: input.companyId,
      runId: input.runId,
    });

  const hostStoreId = await resolveHostStoreIdInTx(tx, input.host);
  const workspaceId = await reserveHostWorkspace(
    tx,
    { host: input.host, assignment: input.assignment },
    {
      projectId: null,
      companyId: input.companyId,
      branch: null,
      baseCommit: null,
    },
    {
      mode: "emptyDirectory",
      inputDigest,
      companyId: input.companyId,
    },
    input.workspaceInputs ?? [],
    input.agentCompanions ? { agentCompanions: input.agentCompanions } : {},
  );

  await tx.insert(operationalWorkspaceResources).values({
    id: randomUUID(),
    runId: input.runId,
    ownerKind: "company",
    projectId: null,
    companyId: input.companyId,
    role: "primary",
    ordinal: 0,
    workspaceId,
    executionHostId: input.host.id,
    hostStoreId,
    executionWorkspaceId: null,
    workspaceGeneration: 1,
    resourceKind: "plain_directory",
    contextProjectId: null,
    contextSlug: null,
    ownedBranchRef: null,
    pinnedCommit: null,
    contextVectorDigest: null,
  });

  log.info(
    {
      companyId: input.companyId,
      runId: input.runId,
      hostId: input.host.id,
      workspaceId,
      assignmentId: input.assignment.id,
    },
    "reserved pending host-owned company workspace",
  );

  return workspaceId;
}
