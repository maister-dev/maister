import "server-only";

import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { ExecutionHostTransport } from "./contracts";
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "../../../runtime/execution-host-reads";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { ParsedAgentDefinition } from "@/lib/agents/definition";
import type { ExecutionHost } from "@/lib/db/schema";
import type { StoredIsolationCapture } from "@/lib/db/isolation-storage-types";
import type { SupervisorDiagnosticsStatus } from "@/lib/supervisor-client";

import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { runnerEnvironmentRefs } from "./project-runner-probes";
import {
  type EnvironmentProbe,
  readPresence,
} from "../../../runtime/project-runner-probe";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { executionProfileDigest } from "./capability-evidence";
import { evaluateIsolationDemand, requiresIsolation } from "./operation-demand";
import { projectRunnerSmokeDigest, runnerTransportRefusal } from "./project-readiness-predicate";
import { facadeHttpsProbeCapability } from "../../../runtime/execution-host-facade-probe";
import { probeIsolationNotRequired, probeRequiresIsolation } from "@/lib/acp-runners/isolation-settings";
import { evaluateRunnerReadiness, projectRunnerRevision } from "@/lib/acp-runners/readiness";
import {
  executionHostObservations,
  executionHostProjectGrants,
  executionHostRunnerCheckLocks,
  executionHostDeliveryNonces,
  executionHostProjectReadiness,
  platformAcpRunners,
  projectHostOperations,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { resolveAndAssertRequiredOperationalMcps } from "@/lib/mcp/materialization-gate";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { SupervisorDiagnosticsSchema } from "@/lib/supervisor-client";
import { databaseNow } from "./enrollment/invitations";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { requireAppliedProjectBinding } from "./project-binding-delivery";
import { assertProjectMcpProbeSupported, reserveMcpProbe } from "./project-mcp-authority";
import { reconcileProjectOperation } from "./project-operation-recovery";
import { WorkspaceRevisionObservationSchema } from "./workspace-prepare-schema";

const log = pino({ name: "project-run-readiness" });
const readinessLifetimeMs = 60_000;
const failedReadinessLifetimeMs = 20_000;
const readinessRefreshLeadMs = 15_000;
const smokeLifetimeMs = 24 * 60 * 60_000;
const facadeEvidence = z.strictObject({
  state: z.literal("ready"),
  toolset: z.literal("project-run"),
  challenge: z.uuid(),
});
type Runner = typeof platformAcpRunners.$inferSelect;
type Candidate = Readonly<{ project_id: string; runner_id: string }>;
type Read = (request: ExecutionHostRead) => Promise<ExecutionHostReadResult>;

export { executionProfileDigest };

export { noteInteractiveRunnerDemand } from "./project-admission";
export { directRunnersAreReady } from "./direct-runner-readiness";

export async function pendingProjectRunnerReadiness(
  db: Db,
  lease: ActiveDeliveryLease,
): Promise<Candidate | undefined> {
  const { rows } = await db.execute<Candidate>(sql`
    WITH demand AS (
      SELECT project.id AS project_id, COALESCE(project.default_runner_id, platform.default_runner_id) AS runner_id
      FROM projects project LEFT JOIN platform_runtime_settings platform ON platform.id = 'singleton'
      WHERE project.archived_at IS NULL
      UNION
      SELECT interactive.project_id, interactive.runner_id FROM execution_host_interactive_runner_demand interactive
      JOIN execution_host_project_grants scope ON scope.project_id = interactive.project_id
        AND scope.host_id = ${lease.hostId} AND scope.revoked_at IS NULL
      WHERE interactive.expires_at > statement_timestamp()
      UNION
      SELECT intent.project_id, session->>'runnerId'
      FROM task_launch_intents intent
      JOIN task_launch_requests request ON request.id = intent.id AND request.policy_version = 2
      JOIN execution_host_project_grants scope ON scope.project_id = intent.project_id
        AND scope.host_id = ${lease.hostId} AND scope.revoked_at IS NULL
      CROSS JOIN LATERAL jsonb_array_elements(intent.settings_snapshot->'sessions') AS session
      WHERE intent.state IN ('queued', 'preparing', 'run_bound') AND intent.dispatch_committed_at IS NULL
        AND (request.policy_kind = 'anyEligible' OR request.policy_host_id = ${lease.hostId})
      UNION
      SELECT link.project_id, COALESCE(link.runner_override_id, agent.runner_id, project.default_runner_id, platform.default_runner_id) AS runner_id
      FROM agent_project_links link
      JOIN agents agent ON agent.id = link.agent_id AND agent.enabled = true AND agent.kind = 'operational'
      JOIN projects project ON project.id = link.project_id AND project.archived_at IS NULL
      LEFT JOIN platform_runtime_settings platform ON platform.id = 'singleton'
      JOIN execution_host_project_grants scope ON scope.project_id = link.project_id
        AND scope.host_id = ${lease.hostId} AND scope.revoked_at IS NULL
      WHERE link.enabled = true
    )
    SELECT project.id AS project_id, runner.id AS runner_id
    FROM execution_host_project_grants binding
    JOIN projects project ON project.id = binding.project_id AND project.archived_at IS NULL
    JOIN demand ON demand.project_id = project.id
    JOIN platform_acp_runners runner ON runner.id = demand.runner_id
    JOIN execution_host_observations observed ON observed.host_id = binding.host_id
    LEFT JOIN execution_host_project_readiness readiness
      ON readiness.host_id = binding.host_id AND readiness.project_id = project.id
      AND readiness.grant_revision = binding.revision AND readiness.runner_id = runner.id
    WHERE binding.host_id = ${lease.hostId}
      AND binding.binding_ack_generation = ${lease.generation.toString()}::bigint
      AND binding.binding_ack_action = 'install' AND binding.revoked_at IS NULL
      AND project.execution_host_source_revision::text = binding.source_revision
      AND ${probeIsolationNotRequired(sql`project.isolation_policy`, sql`runner.isolation_policy`)}
      AND NOT EXISTS (
        SELECT 1 FROM execution_host_runner_check_locks claim
        WHERE claim.host_id = binding.host_id AND claim.project_id = project.id
          AND claim.grant_revision = binding.revision AND claim.runner_id = runner.id
          AND claim.in_flight_until > statement_timestamp()
      )
      AND (readiness.expires_at IS NULL OR readiness.expires_at <= statement_timestamp()
          + make_interval(secs=>${readinessRefreshLeadMs / 1_000})
        OR readiness.observation_id <> observed.observation_id
        OR readiness.effective_profile_digest <> ${executionProfileDigest(lease)}
        OR (readiness.reason IS NULL AND readiness.runner_smoke_profile_digest IS NULL)
        OR (readiness.reason = 'git_source_unavailable' AND readiness.runner_smoke_profile_digest IS NULL)
        OR runner.updated_at > readiness.checked_at)
    ORDER BY readiness.checked_at NULLS FIRST, project.id, runner.id
    LIMIT 1
  `);
  return rows[0];
}

async function observeCandidate(
  db: Db,
  runner: Runner,
  projectId: string,
  binding: Awaited<ReturnType<typeof requireAppliedProjectBinding>>,
  lease: ActiveDeliveryLease,
  read: Read,
): Promise<string | null> {
  const selection = { projectId, runnerIds: [runner.id] };
  if (await probeRequiresIsolation(selection, db))
    return "host_readiness_probe_unavailable";
  const refusal = runnerTransportRefusal(lease.effectiveOperations, {
    requiresRepositorySource: false,
  });
  if (refusal) return refusal;
  if (!lease.effectiveOperations.includes(facadeHttpsProbeCapability))
    return "facade_https_proof_required";
  if (!runner.enabled) return "runner_disabled";
  const expectedDigest = projectRunnerSmokeDigest(runner);
  const checks = executionHostRunnerCheckLocks;
  const [check] = await db
    .select({
      reason: checks.lastReason,
      checkedAt: checks.lastCheckedAt,
      inFlightToken: checks.inFlightToken,
    })
    .from(checks)
    .where(
      and(
        eq(checks.hostId, lease.hostId),
        eq(checks.projectId, projectId),
        eq(checks.grantRevision, BigInt(binding.revision)),
        eq(checks.runnerId, runner.id),
        eq(checks.profileDigest, expectedDigest),
      ),
    );
  // The host can still report a cached success when a newer request failed before acquiring its lock.
  if (check && check.reason !== "ready") {
    if (check.reason === "runner_adapter_unavailable" || check.reason === "runner_configuration_unavailable")
      return check.reason;
    return "runner_smoke_required";
  }
  const diagnosticResult = await read({ operation: "diagnostics", arguments: [true] });
  const diagnostic = SupervisorDiagnosticsSchema.safeParse(diagnosticResult.body);
  if (diagnosticResult.status !== 200 || !diagnostic.success)
    return "runner_diagnostics_unavailable";
  const adapter = diagnostic.data.adapters.find(({ id }) => id === runner.adapter);
  if (!adapter?.available)
    return adapter?.version && adapter.smoke.status === "error" ? "runner_configuration_unavailable" : "runner_adapter_unavailable";
  const observation = adapter.smoke.attestedRunnerProfiles?.find(
    ({ profileDigest }) => profileDigest === expectedDigest,
  );
  const checked = Date.parse(observation?.checkedAt ?? "");
  if (
    !Number.isFinite(checked) ||
    Math.abs(Date.now() - checked) > smokeLifetimeMs
  )
    return "runner_smoke_required";
  const names = runnerEnvironmentRefs(runner);
  const envRefs = [];
  if (names.length) {
    if (
      check?.reason !== "ready" ||
      check.inFlightToken !== null ||
      !check.checkedAt ||
      Math.abs(Date.now() - check.checkedAt.getTime()) > smokeLifetimeMs
    )
      return "runner_smoke_required";
    if (!lease.effectiveOperations.includes("probeProjectEnvRefs"))
      return "runner_diagnostics_unavailable";
    const probe: EnvironmentProbe = {
      operation: "probeProjectEnvRefs",
      arguments: [
        projectId,
        {
          hostId: lease.hostId,
          storeId: lease.storeId,
          projectId,
          grantRevision: binding.revision,
          sourceRevision: binding.sourceRevision,
          runnerId: runner.id,
          runnerRevision: projectRunnerRevision(runner),
          approvedProfile: expectedDigest,
          envRefNames: names,
        },
      ],
    };
    const result = await read(probe);
    if (result.status !== 200) return "runner_diagnostics_unavailable";
    envRefs.push(...readPresence(probe, result.body));
  }
  if (
    evaluateRunnerReadiness({
      runner,
      diagnostics: { ...diagnostic.data, envRefs },
    }).status !== "Ready"
  )
    return "runner_configuration_unavailable";
  if (await probeRequiresIsolation(selection, db))
    return "host_readiness_probe_unavailable";
  const challenge = randomUUID();
  const hasGitOp = lease.effectiveOperations.includes(
    "resolveWorkspaceRevision",
  );
  const [facade, git] = await Promise.all([
    read({
      operation: "probeProjectFacade",
      arguments: [
        binding.repositoryId,
        { challenge, revision: binding.revision, digest: binding.digest },
      ],
    }),
    hasGitOp
      ? read({
          operation: "resolveWorkspaceRevision",
          arguments: [binding.repositoryId, binding.ref],
        })
      : Promise.resolve(null),
  ]);
  const witness = facadeEvidence.safeParse(facade.body);
  if (
    facade.status !== 200 ||
    !witness.success ||
    witness.data.challenge !== challenge
  )
    return "facade_web_unreachable";
  const [verified] = await db
    .select({ nonce: executionHostDeliveryNonces.nonce })
    .from(executionHostDeliveryNonces)
    .where(
      and(
        eq(executionHostDeliveryNonces.sessionId, lease.sessionId),
        eq(executionHostDeliveryNonces.nonce, challenge),
        sql`${executionHostDeliveryNonces.expiresAt} > statement_timestamp()`,
      ),
    );
  if (!verified) return "facade_web_unreachable";
  if (
    !hasGitOp ||
    !git ||
    git.status !== 200 ||
    !WorkspaceRevisionObservationSchema.safeParse(git.body).success
  )
    return "git_source_unavailable";
  return null;
}

export async function refreshProjectRunnerReadiness(
  db: Db,
  lease: ActiveDeliveryLease,
  candidate: Candidate,
  read: Read,
): Promise<void> {
  const { hostId } = lease;
  const { project_id: projectId, runner_id: runnerId } = candidate;
  const binding = await requireAppliedProjectBinding(db, hostId, projectId);
  const [observation] = await db.select().from(executionHostObservations)
    .where(eq(executionHostObservations.hostId, hostId));
  const [runner] = await db.select().from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, runnerId));
  if (!observation || !runner) return;
  const runnerRevision = projectRunnerRevision(runner);
  const checkedAt = await databaseNowFromRead(db);
  let reason: string | null;
  try {
    reason = await observeCandidate(db, runner, projectId, binding, lease, read);
  } catch (error) {
    if (!isMaisterError(error) || error.code !== "EXECUTOR_UNAVAILABLE") throw error;
    reason = "host_readiness_probe_unavailable";
  }
  await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    const currentLease = await readActiveDeliveryLease(tx, hostId);
    if (!currentLease || currentLease.sessionId !== lease.sessionId || currentLease.generation !== lease.generation ||
        currentLease.observationId !== observation.observationId || currentLease.credentialGeneration !== lease.credentialGeneration ||
        currentLease.bootId !== lease.bootId || currentLease.storeId !== lease.storeId ||
        executionProfileDigest(currentLease) !== executionProfileDigest(lease))
      return;
    const [currentRunner] = await tx.select().from(platformAcpRunners)
      .where(eq(platformAcpRunners.id, runnerId)).for("share");
    if (!currentRunner || projectRunnerRevision(currentRunner) !== runnerRevision) return;
    if (
      (reason === null || reason === "git_source_unavailable") &&
      await probeRequiresIsolation({ projectId, runnerIds: [runnerId] }, tx)
    )
      reason = "host_readiness_probe_unavailable";
    const currentBinding = await requireAppliedProjectBinding(tx, hostId, projectId);
    if (currentBinding.revision !== binding.revision || currentBinding.digest !== binding.digest) return;
    // Both writers take the scheduler lock. Use Web time, never the workload clock.
    const checks = executionHostRunnerCheckLocks;
    const [superseded] = await tx.select({ id: checks.hostId }).from(checks).where(and(
      eq(checks.hostId, hostId), eq(checks.projectId, projectId), eq(checks.runnerId, runnerId),
      eq(checks.grantRevision, BigInt(binding.revision)),
      sql`(${checks.inFlightUntil} > statement_timestamp() OR ${checks.lastCheckedAt} >= ${checkedAt.toISOString()}::timestamptz)`,
    ));
    if (superseded) return;
    log.debug({
      hostId, projectId, runnerId, runnerRevision,
      observationAgeMs: checkedAt.getTime() - observation.observedAt.getTime(),
      reason: reason ?? "ready",
    }, "selected host runner observation");
    const values = {
      hostId,
      projectId,
      grantRevision: BigInt(binding.revision),
      runnerId,
      runnerRevision,
      observationId: observation.observationId,
      effectiveProfileDigest: executionProfileDigest(lease),
      runnerSmokeProfileDigest:
        reason === null || reason === "git_source_unavailable"
          ? projectRunnerSmokeDigest(runner)
          : null,
      checkedAt,
      expiresAt: new Date(
        checkedAt.getTime() +
          (reason === null ? readinessLifetimeMs : failedReadinessLifetimeMs),
      ),
      reason,
    };
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(executionHostProjectReadiness).values(values).onConflictDoUpdate({
      target: [
        executionHostProjectReadiness.hostId,
        executionHostProjectReadiness.projectId,
        executionHostProjectReadiness.grantRevision,
        executionHostProjectReadiness.runnerId,
      ],
      set: values,
      setWhere: sql`${executionHostProjectReadiness.checkedAt} <= ${checkedAt.toISOString()}::timestamptz`,
    });
  });
}

function databaseNowFromRead(db: Db): Promise<Date> {
  return db.transaction((tx) => databaseNow(tx));
}

const workloadReadinessLog = pino({
  name: "agents.workload-readiness",
  level: process.env.LOG_LEVEL ?? "info",
});

export const GITHUB_INTAKE_REQUIRED_MCP_TOOLS = [
  "get_me",
  "list_issues",
  "search_issues",
  "issue_read",
  "add_issue_comment",
] as const;

export type OperationalWorkloadTransportClass = "gh" | "mcp" | "none";

export type OperationalWorkloadRequirement = Readonly<{
  transportClass: OperationalWorkloadTransportClass;
  requiredMcpRefs: readonly string[];
  requiredMcpToolsByRef: Readonly<Record<string, readonly string[]>>;
  packageDigest: string;
  configDigest: string;
}>;

/**
 * Derive operational workload transport and tool requirements strictly from
 * frozen agent declarations and resolved config — zero agent-name branching.
 */
export function deriveOperationalWorkloadRequirement(args: Readonly<{
  definition: ParsedAgentDefinition;
  resolvedConfig: Readonly<Record<string, unknown>> | null;
  packageDigest: string;
}>): OperationalWorkloadRequirement {
  const requiredMcpRefs = [
    ...new Set(args.definition.capabilityProfile?.mcps ?? []),
  ]
    .filter(Boolean)
    .sort();
  const isGithubRepoIntake =
    args.definition.taskQualification?.role === "intake" &&
    (args.definition.config ?? []).some(
      (field) => field.key === "github_repository",
    );
  const configDigest = workspaceEvidenceDigest([
    "operational-workload-config.v1",
    args.resolvedConfig ?? {},
  ]);

  if (requiredMcpRefs.length > 0) {
    const requiredMcpToolsByRef: Record<string, readonly string[]> = {};
    if (isGithubRepoIntake) {
      for (const ref of requiredMcpRefs) {
        requiredMcpToolsByRef[ref] = GITHUB_INTAKE_REQUIRED_MCP_TOOLS;
      }
    }
    return {
      transportClass: "mcp",
      requiredMcpRefs,
      requiredMcpToolsByRef,
      packageDigest: args.packageDigest,
      configDigest,
    };
  }

  if (args.definition.workspace === "worktree" && isGithubRepoIntake) {
    return {
      transportClass: "gh",
      requiredMcpRefs: [],
      requiredMcpToolsByRef: {},
      packageDigest: args.packageDigest,
      configDigest,
    };
  }

  return {
    transportClass: "none",
    requiredMcpRefs: [],
    requiredMcpToolsByRef: {},
    packageDigest: args.packageDigest,
    configDigest,
  };
}

type WorkloadReadinessCacheEntry = Readonly<{
  outcome: "ready" | "refused";
  reason: string | null;
  expiresAtMs: number;
}>;

const WORKLOAD_READINESS_CACHE_MAX = 512;
const workloadReadinessCache = new Map<string, WorkloadReadinessCacheEntry>();

export function clearOperationalWorkloadReadinessCacheForTests(): void {
  workloadReadinessCache.clear();
}

function readWorkloadReadinessCache(
  key: string,
  nowMs: number,
): WorkloadReadinessCacheEntry | null {
  const entry = workloadReadinessCache.get(key);
  if (!entry) return null;
  if (entry.expiresAtMs <= nowMs) {
    workloadReadinessCache.delete(key);
    return null;
  }
  return entry;
}

function writeWorkloadReadinessCache(
  key: string,
  entry: WorkloadReadinessCacheEntry,
): void {
  if (workloadReadinessCache.size >= WORKLOAD_READINESS_CACHE_MAX) {
    const oldest = workloadReadinessCache.keys().next().value;
    if (oldest !== undefined) workloadReadinessCache.delete(oldest);
  }
  workloadReadinessCache.set(key, entry);
}

/**
 * Verify bounded, read-only operational workload readiness on the selected
 * supervisor BEFORE workspace creation. Distinguishes host `gh` CLI auth from
 * project-bound MCP servers (`mcp.prepare.v1`, `MAISTER_MCP_ALLOWED_DIGESTS`,
 * and required MCP tools) with zero transport substitution and zero secret
 * logging.
 */
export async function assertOperationalWorkloadReadiness(args: Readonly<{
  db: Db;
  host: ExecutionHost;
  projectId: string;
  runnerId: string;
  adapter: AdapterId;
  execTrust: "untrusted" | "trusted";
  definition: ParsedAgentDefinition;
  resolvedConfig: Readonly<Record<string, unknown>> | null;
  packageDigest: string;
  transport: ExecutionHostTransport;
  readDiagnostics: () => Promise<SupervisorDiagnosticsStatus>;
  isolation?: StoredIsolationCapture | null;
}>): Promise<{ transportClass: OperationalWorkloadTransportClass; cached: boolean }> {
  const requirement = deriveOperationalWorkloadRequirement({
    definition: args.definition,
    resolvedConfig: args.resolvedConfig,
    packageDigest: args.packageDigest,
  });

  if (requiresIsolation(args.isolation)) {
    const lease = args.host.kind === "outbound"
      ? await readActiveDeliveryLease(args.db, args.host.id)
      : null;
    const decision = evaluateIsolationDemand(args.host, lease ?? null, {
      runnerIds: [args.runnerId],
      isolation: args.isolation,
    });
    // Provider and MCP probes need their own admitted protected operation.
    if (decision.reason || requirement.transportClass !== "none")
      throw new MaisterError("PRECONDITION", "Operational readiness requires current isolation for each effect", {
        details: { reason: "isolation_unavailable", hostId: args.host.id },
      });
  }

  if (requirement.transportClass === "none") {
    return { transportClass: "none", cached: false };
  }

  const lease =
    args.host.kind === "outbound"
      ? await readActiveDeliveryLease(args.db, args.host.id)
      : null;
  const [grant] = await args.db
    .select({ revision: executionHostProjectGrants.revision })
    .from(executionHostProjectGrants)
    .where(
      and(
        eq(executionHostProjectGrants.hostId, args.host.id),
        eq(executionHostProjectGrants.projectId, args.projectId),
        isNull(executionHostProjectGrants.revokedAt),
      ),
    )
    .limit(1);
  const bindingRevision = grant?.revision?.toString() ?? "direct";
  const storeId =
    lease?.storeId ??
    (
      args.host.capabilities as {
        capabilityEvidence?: { storeId?: string };
      }
    )?.capabilityEvidence?.storeId ??
    args.host.hostKey;
  const bootId = lease?.bootId ?? "local";

  let resolvedMcps:
    | Awaited<ReturnType<typeof resolveAndAssertRequiredOperationalMcps>>
    | null = null;
  let mcpBindingsDigest = "none";

  // Always enforce required MCP binding, trust, and adapter transport BEFORE
  // consulting any cache or creating a workspace — never silently withhold.
  if (requirement.transportClass === "mcp") {
    await assertProjectMcpProbeSupported(args.db, args.projectId, args.runnerId);
    resolvedMcps = await resolveAndAssertRequiredOperationalMcps({
      db: args.db,
      projectId: args.projectId,
      requiredMcpRefs: requirement.requiredMcpRefs,
      adapter: args.adapter,
      execTrust: args.execTrust,
    });
    mcpBindingsDigest = workspaceEvidenceDigest([
      "operational-mcp-bindings.v1",
      resolvedMcps.servers.map((server) => ({
        name: server.name,
        transport: server.transport,
        command: server.command ?? null,
        args: server.args ?? [],
        url: server.url ?? null,
        distributionDigest: server.distribution?.artifactDigest ?? null,
        targetKind:
          resolvedMcps?.bindingsByRef.get(server.name)?.targetKind ?? null,
        targetId:
          resolvedMcps?.bindingsByRef.get(server.name)?.targetId ?? null,
        configOverlay:
          resolvedMcps?.bindingsByRef.get(server.name)?.configOverlay ?? {},
      })),
    ]);
  }

  const cacheKey = workspaceEvidenceDigest([
    "workload-readiness.v1",
    args.host.id,
    storeId,
    bootId,
    args.projectId,
    bindingRevision,
    args.runnerId,
    requirement.packageDigest,
    requirement.configDigest,
    requirement.transportClass,
    mcpBindingsDigest,
  ]);
  const nowMs = Date.now();
  const cached = readWorkloadReadinessCache(cacheKey, nowMs);
  if (cached) {
    if (cached.outcome === "ready") {
      workloadReadinessLog.info(
        {
          transportClass: requirement.transportClass,
          outcome: "ready",
          cached: true,
          hostId: args.host.id,
          projectId: args.projectId,
          bindingRevision,
        },
        "operational workload readiness satisfied from bounded observation cache",
      );
      return { transportClass: requirement.transportClass, cached: true };
    }
    const reason = cached.reason ?? "workload_probe_failed";
    workloadReadinessLog.warn(
      {
        transportClass: requirement.transportClass,
        outcome: "refused",
        cached: true,
        hostId: args.host.id,
        projectId: args.projectId,
        bindingRevision,
        reason,
      },
      "operational workload readiness refused from bounded observation cache",
    );
    throw new MaisterError(
      "PRECONDITION",
      `Selected supervisor is not ready for operational ${requirement.transportClass} workload`,
      {
        details: {
          reason,
          transportClass: requirement.transportClass,
          hostId: args.host.id,
        },
      },
    );
  }

  function refuseAndCache(reason: string, message: string): never {
    writeWorkloadReadinessCache(cacheKey, {
      outcome: "refused",
      reason,
      expiresAtMs: Date.now() + failedReadinessLifetimeMs,
    });
    workloadReadinessLog.warn(
      {
        transportClass: requirement.transportClass,
        outcome: "refused",
        cached: false,
        hostId: args.host.id,
        projectId: args.projectId,
        bindingRevision,
        reason,
      },
      "operational workload readiness probe refused launch before workspace creation",
    );
    throw new MaisterError("PRECONDITION", message, {
      details: {
        reason,
        transportClass: requirement.transportClass,
        hostId: args.host.id,
      },
    });
  }

  const diagStatus = await args.readDiagnostics();
  if (diagStatus.kind !== "ready") {
    writeWorkloadReadinessCache(cacheKey, {
      outcome: "refused",
      reason: "workload_probe_failed",
      expiresAtMs: Date.now() + failedReadinessLifetimeMs,
    });
    workloadReadinessLog.warn(
      {
        transportClass: requirement.transportClass,
        outcome: "refused",
        cached: false,
        hostId: args.host.id,
        projectId: args.projectId,
        bindingRevision,
        reason: "workload_probe_failed",
      },
      "operational workload readiness probe unavailable before workspace creation",
    );
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "Selected supervisor diagnostics are unavailable for operational workload verification",
      {
        details: {
          reason: "workload_probe_failed",
          transportClass: requirement.transportClass,
          hostId: args.host.id,
        },
      },
    );
  }
  const diagnostics = diagStatus.diagnostics;

  if (requirement.transportClass === "gh") {
    const ghCli = diagnostics.workloadReadiness?.ghCli;
    if (!ghCli?.available || !ghCli.authenticated) {
      refuseAndCache(
        ghCli?.reason ?? "gh_auth_missing",
        "Selected supervisor lacks authenticated gh CLI for this operational workload",
      );
    }
  } else if (requirement.transportClass === "mcp" && resolvedMcps) {
    const allowedDigests = new Set(
      diagnostics.workloadReadiness?.allowedMcpDigests ?? [],
    );
    const hasAllowedDigestEvidence =
      diagnostics.workloadReadiness !== undefined;

    for (const server of resolvedMcps.servers) {
      if (server.distribution) {
        if (
          lease &&
          (!lease.effectiveOperations.includes("prepareMcp") ||
            !lease.effectiveOperations.includes("mcp.prepare.v1"))
        ) {
          refuseAndCache(
            "mcp_prepare_unsupported",
            `Selected supervisor lacks mcp.prepare.v1 required for MCP "${server.name}"`,
          );
        }
        if (
          hasAllowedDigestEvidence &&
          !allowedDigests.has(server.distribution.artifactDigest.toLowerCase())
        ) {
          refuseAndCache(
            "mcp_distribution_untrusted",
            `MCP "${server.name}" distribution digest is not approved in MAISTER_MCP_ALLOWED_DIGESTS on the selected supervisor`,
          );
        }
      }

      const requiredTools = requirement.requiredMcpToolsByRef[server.name];
      if (!requiredTools?.length) continue;

      if (args.host.kind === "local_direct") {
        await assertProjectMcpProbeSupported(args.db, args.projectId, args.runnerId);
        const { name: _name, ...probeSpec } = server;
        let probeResult: { ok: boolean; reason?: string };
        try {
          probeResult = await args.transport.probeMcp({
            ...probeSpec,
            requiredTools,
          });
        } catch {
          probeResult = { ok: false, reason: "mcp_probe_failed" };
        }
        if (!probeResult.ok) {
          refuseAndCache(
            "mcp_probe_failed",
            `Required MCP "${server.name}" failed bounded readiness probe on the selected supervisor`,
          );
        }
      } else {
        if (
          !lease ||
          !lease.effectiveOperations.includes("probeProjectMcp")
        ) {
          refuseAndCache(
            "mcp_probe_failed",
            `Selected supervisor lacks bounded MCP probe support for "${server.name}"`,
          );
        }
        let opId: string;
        try {
          opId = await args.db.transaction((tx) =>
            reserveMcpProbe(
              tx,
              args.projectId,
              null,
              args.host.id,
              { refId: server.name },
              {
                requiredTools,
                runnerId: args.runnerId,
                serviceOwnerRef: "operational-workload-readiness",
              },
            ),
          );
        } catch (err) {
          const reason =
            isMaisterError(err) && typeof err.details?.reason === "string"
              ? err.details.reason
              : "mcp_probe_failed";
          return refuseAndCache(
            reason,
            `Required MCP "${server.name}" cannot be verified on the selected supervisor`,
          );
        }
        await reconcileProjectOperation(args.db, opId);
        const [opRow] = await args.db
          .select({
            state: projectHostOperations.state,
            errorReason: projectHostOperations.errorReason,
          })
          .from(projectHostOperations)
          .where(eq(projectHostOperations.id, opId));
        if (opRow?.state !== "succeeded") {
          refuseAndCache(
            opRow?.errorReason ?? "mcp_probe_failed",
            `Required MCP "${server.name}" failed bounded readiness probe on the selected supervisor`,
          );
        }
      }
    }
  }

  writeWorkloadReadinessCache(cacheKey, {
    outcome: "ready",
    reason: null,
    expiresAtMs: Date.now() + readinessLifetimeMs,
  });
  workloadReadinessLog.info(
    {
      transportClass: requirement.transportClass,
      outcome: "ready",
      cached: false,
      hostId: args.host.id,
      projectId: args.projectId,
      bindingRevision,
    },
    "operational workload readiness probe verified on selected supervisor",
  );
  return { transportClass: requirement.transportClass, cached: false };
}
