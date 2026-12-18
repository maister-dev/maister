import "server-only";

import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "../../../runtime/execution-host-reads";

import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { runnerEnvironmentRefs } from "./project-runner-probes";
import {
  type EnvironmentProbe,
  readPresence,
} from "../../../runtime/project-runner-probe";
import { executionProfileDigest } from "./capability-evidence";
import { projectRunnerSmokeDigest, runnerTransportRefusal } from "./project-readiness-predicate";
import { facadeHttpsProbeCapability } from "../../../runtime/execution-host-facade-probe";
import { evaluateRunnerReadiness, projectRunnerRevision } from "@/lib/acp-runners/readiness";
import {
  executionHostObservations,
  executionHostRunnerCheckLocks,
  executionHostDeliveryNonces,
  executionHostProjectReadiness,
  platformAcpRunners,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { isMaisterError } from "@/lib/errors";
import { takeSchedulerLock } from "@/lib/scheduler";
import { SupervisorDiagnosticsSchema } from "@/lib/supervisor-client";
import { databaseNow } from "./enrollment/invitations";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import { requireAppliedProjectBinding } from "./project-binding-delivery";
import { WorkspaceRevisionObservationSchema } from "./workspace-prepare-schema";

const log = pino({ name: "project-run-readiness" });
const readinessLifetimeMs = 60_000;
const failedReadinessLifetimeMs = 20_000;
const readinessRefreshLeadMs = 15_000;
const smokeLifetimeMs = 24 * 60 * 60_000;
const interactiveDemandSeconds = 120;
const facadeEvidence = z.strictObject({
  state: z.literal("ready"),
  toolset: z.literal("project-run"),
  challenge: z.uuid(),
});
type Runner = typeof platformAcpRunners.$inferSelect;
type Candidate = Readonly<{ project_id: string; runner_id: string }>;
type Read = (request: ExecutionHostRead) => Promise<ExecutionHostReadResult>;

export { executionProfileDigest };

/** Refresh the existing demand for an authorized project's resolved runner scope. */
export async function noteInteractiveRunnerDemand(db: Db, projectId: string, runnerIds: readonly string[]): Promise<void> {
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
  const refusal = runnerTransportRefusal(lease.effectiveOperations);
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
  const challenge = randomUUID();
  const [git, facade] = await Promise.all([
    read({
      operation: "resolveWorkspaceRevision",
      arguments: [binding.repositoryId, binding.ref],
    }),
    read({ operation: "probeProjectFacade", arguments: [binding.repositoryId,
      { challenge, revision: binding.revision, digest: binding.digest }] }),
  ]);
  if (git.status !== 200 || !WorkspaceRevisionObservationSchema.safeParse(git.body).success)
    return "git_source_unavailable";
  const witness = facadeEvidence.safeParse(facade.body);
  if (facade.status !== 200 || !witness.success || witness.data.challenge !== challenge)
    return "facade_web_unreachable";
  const [verified] = await db.select({ nonce: executionHostDeliveryNonces.nonce }).from(executionHostDeliveryNonces)
    .where(and(eq(executionHostDeliveryNonces.sessionId, lease.sessionId), eq(executionHostDeliveryNonces.nonce, challenge),
      sql`${executionHostDeliveryNonces.expiresAt} > statement_timestamp()`));
  if (!verified) return "facade_web_unreachable";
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
      runnerSmokeProfileDigest: reason === null ? projectRunnerSmokeDigest(runner) : null,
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
