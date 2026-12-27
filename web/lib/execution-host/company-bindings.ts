import "server-only";

import type {
  CompanyBindingControl,
  CompanyBindingRelay,
  CompanyBindingResponse,
  CompanyFacadeProbeControl,
  CompanyFacadeProbeRelay,
  CompanyFacadeProbeResponse,
  CompanyRunnerCheckControl,
  CompanyRunnerCheckRelay,
  CompanyRunnerCheckResponse,
} from "../../../runtime/execution-host-company-binding";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import type { ExecutionHostTransport } from "./contracts";
import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  COMPANY_EXECUTION_CAPABILITY,
  readCompanyBindingResponse,
  readCompanyFacadeProbeResponse,
  readCompanyRunnerCheckResponse,
} from "../../../runtime/execution-host-company-binding";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { runnerSmokeProfileDigest } from "../../../runtime/runner-smoke-profile";
import { probeIsolationNotRequired, probeRequiresIsolation } from "@/lib/acp-runners/isolation-settings";
import { runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { executionProfileDigest } from "./capability-evidence";
import {
  companies,
  executionHostCompanyGrants,
  executionHostCompanyOffers,
  executionHostCompanyReadiness,
  executionHostEnrollments,
  executionHosts,
  platformAcpRunners,
  users,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { databaseNow } from "./enrollment/invitations";
import { readActiveDeliveryLease } from "./enrollment/session-lease";
import {
  personalHostGrantActiveSql,
  personalHostGrantInactiveSql,
} from "./grant-eligibility-sql";

export function companyBindingDigest(args: Readonly<{
  hostId: string;
  companyId: string;
  offerRevision: string | null;
}>): string {
  return workspaceEvidenceDigest({
    kind: "company_binding.v1",
    hostId: args.hostId,
    companyId: args.companyId,
    offerRevision: args.offerRevision,
  });
}

const log = pino({
  name: "company.bindings",
  level: process.env.LOG_LEVEL ?? "info",
});

const COMPANY_RUNNER_READINESS_TTL_MS = 24 * 60 * 60 * 1000;

export function companyBindingUnavailable(message: string): MaisterError {
  return new MaisterError("PRECONDITION", message, {
    details: { reason: "company_binding_required" },
  });
}

function companyGrantRequired(message = "The host is not granted for this company"): never {
  throw new MaisterError("UNAUTHORIZED", message, {
    details: { reason: "company_host_grant_required" },
  });
}

function companyBindingRequired(message = "The host needs an applied binding for this company"): never {
  throw new MaisterError("PRECONDITION", message, {
    details: { reason: "company_binding_required" },
  });
}

export async function companyBindingControl(
  db: Pick<Db, "select">,
  hostId: string,
  request: CompanyBindingRelay,
): Promise<CompanyBindingControl> {
  const [companyId, expectedRevision] = request.arguments;
  const [current] = await db
    .select({
      grant: executionHostCompanyGrants,
      company: companies,
      ownerId: executionHostEnrollments.ownerUserId,
      credentialRevokedAt: executionHostEnrollments.credentialRevokedAt,
      retiredAt: executionHosts.retiredAt,
      ownerStatus: users.accountStatus,
      offer: executionHostCompanyOffers,
    })
    .from(executionHostCompanyGrants)
    .innerJoin(companies, eq(companies.id, executionHostCompanyGrants.companyId))
    .innerJoin(
      executionHosts,
      eq(executionHosts.id, executionHostCompanyGrants.hostId),
    )
    .innerJoin(
      executionHostEnrollments,
      eq(executionHostEnrollments.hostId, executionHostCompanyGrants.hostId),
    )
    .leftJoin(users, eq(users.id, executionHostEnrollments.ownerUserId))
    .leftJoin(
      executionHostCompanyOffers,
      and(
        eq(executionHostCompanyOffers.hostId, executionHostCompanyGrants.hostId),
        eq(executionHostCompanyOffers.companyId, companyId),
        eq(
          executionHostCompanyOffers.revision,
          executionHostCompanyGrants.offerRevision,
        ),
      ),
    )
    .where(
      and(
        eq(executionHostCompanyGrants.hostId, hostId),
        eq(executionHostCompanyGrants.companyId, companyId),
      ),
    )
    .orderBy(desc(executionHostCompanyGrants.revision))
    .limit(1);

  if (!current || Number(current.grant.revision) !== expectedRevision) {
    throw companyBindingUnavailable("The approved company binding was replaced");
  }

  const { grant, ownerId, ownerStatus, offer, credentialRevokedAt, retiredAt } =
    current;
  const expectedDigest = companyBindingDigest({
    hostId,
    companyId,
    offerRevision: grant.offerRevision?.toString() ?? null,
  });
  const install =
    grant.revokedAt === null &&
    credentialRevokedAt === null &&
    retiredAt === null &&
    (ownerId === null ||
      (ownerStatus === "active" && offer?.withdrawnAt === null)) &&
    grant.bindingDigest === expectedDigest;

  return {
    operation: "applyCompanyBinding",
    arguments: [
      {
        companyId,
        grantRevision: expectedRevision,
        bindingDigest: grant.bindingDigest,
        action: install ? "install" : "remove",
      },
    ],
  };
}

async function lockScheduler(tx: Db): Promise<void> {
  await takeSchedulerLock(tx);
}

export async function acknowledgeCompanyBinding(
  db: Db,
  lease: ActiveDeliveryLease,
  request: CompanyBindingRelay,
  result: ExecutionHostReadResult,
): Promise<CompanyBindingResponse> {
  const [companyId, expectedRevision] = request.arguments;
  const parsed = readCompanyBindingResponse(result.body);
  if (
    result.status !== 200 ||
    !parsed ||
    parsed.revision !== expectedRevision
  ) {
    throw companyBindingUnavailable(
      "The workload did not acknowledge the approved company binding",
    );
  }

  await db.transaction(async (tx) => {
    await lockScheduler(tx);
    await tx
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.id, companyId))
      .for("share");
    await tx
      .select({ hostId: executionHostEnrollments.hostId })
      .from(executionHostEnrollments)
      .where(eq(executionHostEnrollments.hostId, lease.hostId))
      .for("update");
    const currentLease = await readActiveDeliveryLease(tx, lease.hostId);
    if (
      !currentLease ||
      currentLease.sessionId !== lease.sessionId ||
      currentLease.generation !== lease.generation
    ) {
      throw companyBindingUnavailable(
        "The host changed its delivery connection",
      );
    }
    const {
      arguments: [expected],
    } = await companyBindingControl(tx, lease.hostId, request);
    if (
      parsed.action !== expected.action ||
      parsed.digest !== expected.bindingDigest
    ) {
      throw companyBindingUnavailable(
        "The workload acknowledged mismatched company binding evidence",
      );
    }
    const now = await databaseNow(tx);
    await declareStageDHostRegistryWriter(tx);
    await tx
      .update(executionHostCompanyGrants)
      .set({
        bindingAckGeneration: lease.generation,
        bindingAckAction: expected.action,
        ...(expected.action === "install"
          ? {
              appliedAt: sql`COALESCE(${executionHostCompanyGrants.appliedAt}, ${now})`,
            }
          : {
              revokedAt: sql`COALESCE(${executionHostCompanyGrants.revokedAt}, ${now})`,
            }),
      })
      .where(
        and(
          eq(executionHostCompanyGrants.hostId, lease.hostId),
          eq(executionHostCompanyGrants.companyId, companyId),
          eq(executionHostCompanyGrants.revision, BigInt(expectedRevision)),
        ),
      );
  });

  log.info(
    {
      companyId,
      hostId: lease.hostId,
      grantRevision: expectedRevision,
      action: parsed.action,
    },
    "company binding acknowledged",
  );
  return parsed;
}

export async function pendingCompanyBindings(
  db: Db,
  lease: ActiveDeliveryLease,
): Promise<CompanyBindingRelay[]> {
  const { rows } = await db.execute<{
    company_id: string;
    revision: string;
  }>(sql`
    WITH latest AS (
      SELECT DISTINCT ON (company_id) *
      FROM execution_host_company_grants
      WHERE host_id = ${lease.hostId}
      ORDER BY company_id, revision DESC
    )
    SELECT latest.company_id, latest.revision::text AS revision
    FROM latest
    JOIN companies company ON company.id = latest.company_id
    JOIN execution_hosts eh ON eh.id = latest.host_id
    JOIN execution_host_enrollments e ON e.host_id = latest.host_id
    LEFT JOIN users owner ON owner.id = e.owner_user_id
    LEFT JOIN execution_host_company_offers offer
      ON offer.host_id = latest.host_id
      AND offer.company_id = latest.company_id
      AND offer.revision = latest.offer_revision
    WHERE latest.binding_ack_generation IS DISTINCT FROM ${lease.generation.toString()}::bigint
      OR (
        latest.binding_ack_action = 'install'
        AND (
          latest.revoked_at IS NOT NULL
          OR eh.retired_at IS NOT NULL
          OR e.credential_revoked_at IS NOT NULL
          OR ${personalHostGrantInactiveSql({
            ownerUserId: sql`e.owner_user_id`,
            ownerAccountStatus: sql`owner.account_status`,
            offerRevision: sql`latest.offer_revision`,
            offerWithdrawnAt: sql`offer.withdrawn_at`,
          })}
        )
      )
    ORDER BY
      CASE WHEN latest.binding_ack_action = 'install' THEN 0 ELSE 1 END,
      latest.approved_at ASC,
      latest.company_id ASC
    LIMIT 16
  `);
  return rows.map((row) => ({
    operation: "applyCompanyBinding" as const,
    arguments: [row.company_id, Number(row.revision)],
  }));
}

export type CompanyRunnerReadinessCandidate = Readonly<{
  companyId: string;
  grantRevision: number;
  runnerId: string;
}>;

const COMPANY_RUNNER_READY_REFRESH_INTERVAL = "1 hour";
const COMPANY_RUNNER_FAILED_RETRY_INTERVAL = "20 seconds";

/**
 * Find company runner readiness probes needed for active applied company grants
 * on this host so production outbound hosts populate `execution_host_company_readiness`
 * through real supervisor runner probes (mirroring `pendingProjectRunnerReadiness`).
 */
export async function pendingCompanyRunnerReadiness(
  db: Db,
  lease: ActiveDeliveryLease,
): Promise<CompanyRunnerReadinessCandidate[]> {
  const { rows } = await db.execute<{
    company_id: string;
    grant_revision: string;
    runner_id: string;
  }>(sql`
    WITH active_grants AS (
      SELECT DISTINCT ON (g.company_id)
        g.host_id,
        g.company_id,
        g.revision
      FROM execution_host_company_grants g
      JOIN execution_hosts eh ON eh.id = g.host_id AND eh.retired_at IS NULL
      JOIN execution_host_enrollments e
        ON e.host_id = g.host_id AND e.credential_revoked_at IS NULL
      LEFT JOIN users owner ON owner.id = e.owner_user_id
      LEFT JOIN execution_host_company_offers offer
        ON offer.host_id = g.host_id
        AND offer.company_id = g.company_id
        AND offer.revision = g.offer_revision
      WHERE g.host_id = ${lease.hostId}
        AND g.revoked_at IS NULL
        AND g.binding_ack_action = 'install'
        AND g.binding_ack_generation = ${lease.generation.toString()}::bigint
        AND ${personalHostGrantActiveSql({
          ownerUserId: sql`e.owner_user_id`,
          ownerAccountStatus: sql`owner.account_status`,
          offerRevision: sql`g.offer_revision`,
          offerWithdrawnAt: sql`offer.withdrawn_at`,
        })}
      ORDER BY g.company_id, g.revision DESC
    ),
    demand AS (
      SELECT ag.company_id, prs.default_runner_id AS runner_id
      FROM active_grants ag
      JOIN platform_runtime_settings prs ON prs.id = 'singleton'
      WHERE prs.default_runner_id IS NOT NULL
      UNION
      SELECT csb.company_id,
        COALESCE(
          rev.snapshot->>'runnerId',
          rev.snapshot->'definition'->>'runner',
          prs.default_runner_id
        ) AS runner_id
      FROM company_specialist_bindings csb
      JOIN active_grants ag ON ag.company_id = csb.company_id
      JOIN company_specialist_binding_revisions rev
        ON rev.binding_id = csb.id AND rev.revision = csb.revision
      LEFT JOIN platform_runtime_settings prs ON prs.id = 'singleton'
      WHERE csb.detached_at IS NULL AND csb.enabled = true
      UNION
      SELECT cfb.company_id,
        COALESCE(fr.default_runner_id, prs.default_runner_id) AS runner_id
      FROM company_flow_bindings cfb
      JOIN active_grants ag ON ag.company_id = cfb.company_id
      LEFT JOIN flow_revisions fr ON fr.id = cfb.flow_revision_id
      LEFT JOIN platform_runtime_settings prs ON prs.id = 'singleton'
      WHERE cfb.detached_at IS NULL AND cfb.enabled = true
      UNION
      SELECT r.company_id, rs.runner_id
      FROM runs r
      JOIN active_grants ag ON ag.company_id = r.company_id
      JOIN run_sessions rs ON rs.run_id = r.id
      WHERE r.status = 'Pending' AND rs.runner_id IS NOT NULL
    )
    SELECT
      ag.company_id,
      ag.revision::text AS grant_revision,
      runner.id AS runner_id
    FROM active_grants ag
    JOIN demand ON demand.company_id = ag.company_id
    JOIN platform_acp_runners runner
      ON runner.id = demand.runner_id AND runner.enabled = true
    LEFT JOIN execution_host_company_readiness readiness
      ON readiness.host_id = ag.host_id
      AND readiness.company_id = ag.company_id
      AND readiness.grant_revision = ag.revision
      AND readiness.runner_id = runner.id
    WHERE ${probeIsolationNotRequired(sql`runner.isolation_policy`)}
      AND (readiness.observed_at IS NULL
      OR readiness.effective_profile_digest <> ${executionProfileDigest(lease)}
      OR runner.updated_at > readiness.observed_at
      OR (
        readiness.ready = true
        AND readiness.observed_at <= statement_timestamp() - interval ${sql.raw(`'${COMPANY_RUNNER_READY_REFRESH_INTERVAL}'`)}
      )
      OR (
        readiness.ready = false
        AND readiness.observed_at <= statement_timestamp() - interval ${sql.raw(`'${COMPANY_RUNNER_FAILED_RETRY_INTERVAL}'`)}
      ))
    ORDER BY readiness.observed_at NULLS FIRST, ag.company_id, runner.id
    LIMIT 4
  `);
  return rows.map((row) => ({
    companyId: row.company_id,
    grantRevision: Number(row.grant_revision),
    runnerId: row.runner_id,
  }));
}

export async function refreshCompanyRunnerReadiness(
  db: Db,
  lease: ActiveDeliveryLease,
  candidate: CompanyRunnerReadinessCandidate,
  checkRunner: (
    request: CompanyRunnerCheckControl["arguments"][0],
  ) => Promise<ExecutionHostReadResult>,
): Promise<void> {
  const { hostId } = lease;
  const binding = await readAppliedCompanyProbeBinding(db, hostId, candidate.companyId);
  if (binding?.grantRevision !== candidate.grantRevision || binding.generation !== lease.generation ||
      await probeRequiresIsolation({ projectId: null, runnerIds: [candidate.runnerId] }, db))
    return;

  const [runnerRow] = await db
    .select()
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, candidate.runnerId))
    .limit(1);
  if (!runnerRow) return;

  const launch = runnerSupervisorInput({
    snapshot: { ...runnerRow, providerKind: runnerRow.provider.kind },
  });
  const profileDigest = runnerSmokeProfileDigest(launch);
  const runnerRevision = projectRunnerRevision(runnerRow);

  if (!runnerRow.enabled) {
    await recordCompanyRunnerReadiness(db, {
      lease, runnerRevision,
      hostId: lease.hostId,
      companyId: candidate.companyId,
      grantRevision: candidate.grantRevision,
      runnerId: candidate.runnerId,
      response: {
        ready: false,
        runnerId: candidate.runnerId,
        effectiveProfileDigest: profileDigest,
        reason: "runner_disabled",
        observedAt: new Date().toISOString(),
      },
    });
    return;
  }

  let result: ExecutionHostReadResult;
  try {
    result = await checkRunner({
      companyId: candidate.companyId,
      grantRevision: candidate.grantRevision,
      runnerId: candidate.runnerId,
      profileDigest,
      runner: launch as unknown as Record<string, unknown>,
    });
  } catch (error) {
    if (!isMaisterError(error) || error.code !== "EXECUTOR_UNAVAILABLE") {
      throw error;
    }
    await recordCompanyRunnerReadiness(db, {
      lease, runnerRevision,
      hostId: lease.hostId,
      companyId: candidate.companyId,
      grantRevision: candidate.grantRevision,
      runnerId: candidate.runnerId,
      response: {
        ready: false,
        runnerId: candidate.runnerId,
        effectiveProfileDigest: profileDigest,
        reason: "host_readiness_probe_unavailable",
        observedAt: new Date().toISOString(),
      },
    });
    return;
  }

  if (result.status === 409) {
    log.debug(
      {
        hostId: lease.hostId,
        companyId: candidate.companyId,
        grantRevision: candidate.grantRevision,
        runnerId: candidate.runnerId,
      },
      "company runner readiness probe deferred due to binding or drain conflict",
    );
    return;
  }

  const parsed =
    result.status === 200 ? readCompanyRunnerCheckResponse(result.body) : null;
  if (
    !parsed ||
    parsed.runnerId !== candidate.runnerId ||
    parsed.effectiveProfileDigest !== profileDigest
  ) {
    await recordCompanyRunnerReadiness(db, {
      lease, runnerRevision,
      hostId: lease.hostId,
      companyId: candidate.companyId,
      grantRevision: candidate.grantRevision,
      runnerId: candidate.runnerId,
      response: {
        ready: false,
        runnerId: candidate.runnerId,
        effectiveProfileDigest: profileDigest,
        reason: "host_readiness_probe_unavailable",
        observedAt: new Date().toISOString(),
      },
    });
    return;
  }

  await recordCompanyRunnerReadiness(db, {
    lease, runnerRevision,
    hostId: lease.hostId,
    companyId: candidate.companyId,
    grantRevision: candidate.grantRevision,
    runnerId: candidate.runnerId,
    response: parsed,
  });
}

export type AppliedCompanyBinding = Readonly<{
  companyId: string;
  hostId: string;
  grantRevision: number;
  bindingDigest: string;
  generation: bigint | null;
}>;

export async function requireAppliedCompanyBinding(
  db: Pick<Db, "select">,
  hostId: string,
  companyId: string,
): Promise<AppliedCompanyBinding> {
  const [host] = await db
    .select({
      id: executionHosts.id,
      kind: executionHosts.kind,
      retiredAt: executionHosts.retiredAt,
    })
    .from(executionHosts)
    .where(eq(executionHosts.id, hostId))
    .limit(1);
  if (!host || host.retiredAt !== null) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The selected execution host is retired or unavailable",
      { details: { reason: "execution_host_unavailable", hostId } },
    );
  }

  const [grant] = await db
    .select({
      revision: executionHostCompanyGrants.revision,
      bindingDigest: executionHostCompanyGrants.bindingDigest,
      appliedAt: executionHostCompanyGrants.appliedAt,
      revokedAt: executionHostCompanyGrants.revokedAt,
      ackGeneration: executionHostCompanyGrants.bindingAckGeneration,
      ackAction: executionHostCompanyGrants.bindingAckAction,
      offerRevision: executionHostCompanyGrants.offerRevision,
      ownerId: executionHostEnrollments.ownerUserId,
      credentialRevokedAt: executionHostEnrollments.credentialRevokedAt,
      ownerStatus: users.accountStatus,
      offerWithdrawnAt: executionHostCompanyOffers.withdrawnAt,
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
        eq(executionHostCompanyGrants.hostId, hostId),
        eq(executionHostCompanyGrants.companyId, companyId),
        isNull(executionHostCompanyGrants.revokedAt),
      ),
    )
    .orderBy(desc(executionHostCompanyGrants.revision))
    .limit(1);

  if (
    !grant ||
    grant.credentialRevokedAt !== null ||
    (grant.ownerId !== null &&
      (grant.ownerStatus !== "active" ||
        grant.offerRevision === null ||
        grant.offerWithdrawnAt !== null))
  ) {
    companyGrantRequired();
  }

  const expectedDigest = companyBindingDigest({
    hostId,
    companyId,
    offerRevision: grant.offerRevision?.toString() ?? null,
  });
  if (grant.bindingDigest !== expectedDigest) {
    companyBindingRequired("The company binding digest is stale");
  }

  if (host.kind === "outbound") {
    const lease = await readActiveDeliveryLease(db, hostId);
    if (!lease) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The execution host is momentarily disconnected. Retry shortly.",
        { details: { reason: "host_channel_unavailable", hostId } },
      );
    }
    if (!lease.effectiveOperations.includes(COMPANY_EXECUTION_CAPABILITY)) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The execution host does not advertise company execution support",
        { details: { reason: "workspace_protocol_unsupported", hostId } },
      );
    }
    if (
      grant.ackAction !== "install" ||
      grant.ackGeneration === null ||
      grant.ackGeneration !== lease.generation
    ) {
      companyBindingRequired();
    }
    return {
      companyId,
      hostId,
      grantRevision: Number(grant.revision),
      bindingDigest: grant.bindingDigest,
      generation: lease.generation,
    };
  }

  if (grant.appliedAt === null || grant.ackAction !== "install") {
    companyBindingRequired();
  }
  return {
    companyId,
    hostId,
    grantRevision: Number(grant.revision),
    bindingDigest: grant.bindingDigest,
    generation: grant.ackGeneration,
  };
}

async function readAppliedCompanyProbeBinding(
  db: Pick<Db, "select">,
  hostId: string,
  companyId: string,
): Promise<AppliedCompanyBinding | null> {
  try {
    return await requireAppliedCompanyBinding(db, hostId, companyId);
  } catch (error) {
    if (isMaisterError(error) && [
      "company_host_grant_required",
      "company_binding_required",
      "execution_host_unavailable",
      "host_channel_unavailable",
      "workspace_protocol_unsupported",
    ].some((reason) => reason === error.details?.reason)) return null;
    throw error;
  }
}

async function assertCompanyProbeAllowed(
  db: Pick<Db, "select">,
  runnerIds: readonly string[],
): Promise<void> {
  if (await probeRequiresIsolation({ projectId: null, runnerIds }, db))
    throw new MaisterError("PRECONDITION", "The company probe lacks a qualified isolation driver", {
      details: { reason: "isolation_unavailable" },
    });
}

export async function companyFacadeProbeControl(
  db: Pick<Db, "select">,
  hostId: string,
  request: CompanyFacadeProbeRelay,
): Promise<CompanyFacadeProbeControl> {
  const [payload] = request.arguments;
  const applied = await requireAppliedCompanyBinding(db, hostId, payload.companyId);
  if (applied.grantRevision !== payload.grantRevision) {
    companyBindingRequired("Company facade probe revision does not match applied binding");
  }
  await assertCompanyProbeAllowed(db, []);
  return {
    operation: "probeCompanyFacade",
    arguments: [payload],
  };
}

export async function companyRunnerCheckControl(
  db: Pick<Db, "select">,
  hostId: string,
  request: CompanyRunnerCheckRelay,
): Promise<CompanyRunnerCheckControl> {
  const [payload] = request.arguments;
  const applied = await requireAppliedCompanyBinding(db, hostId, payload.companyId);
  if (applied.grantRevision !== payload.grantRevision) {
    companyBindingRequired("Company runner check revision does not match applied binding");
  }

  await assertCompanyProbeAllowed(db, [payload.runnerId]);
  const [runnerRow] = await db
    .select()
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, payload.runnerId))
    .limit(1);
  if (!runnerRow?.enabled)
    throw new MaisterError("PRECONDITION", "The company probe runner is unavailable", {
      details: { reason: "runner_configuration_unavailable" },
    });
  const launch = runnerSupervisorInput({
    snapshot: { ...runnerRow, providerKind: runnerRow.provider.kind },
  });
  const profileDigest = runnerSmokeProfileDigest(launch);
  if (payload.runner !== undefined && payload.profileDigest !== profileDigest)
    throw new MaisterError("CONFLICT", "The company probe runner profile changed", {
      details: { reason: "settings_revision_mismatch" },
    });

  return {
    operation: "checkCompanyRunner",
    arguments: [
      {
        companyId: payload.companyId,
        grantRevision: payload.grantRevision,
        runnerId: payload.runnerId,
        profileDigest,
        runner: launch as unknown as Record<string, unknown>,
      },
    ],
  };
}

export async function recordCompanyRunnerReadiness(
  db: Db,
  input: Readonly<{
    hostId: string;
    companyId: string;
    grantRevision: number;
    runnerId: string;
    response: CompanyRunnerCheckResponse;
    lease: ActiveDeliveryLease;
    runnerRevision: string;
  }>,
): Promise<void> {
  const recorded = await db.transaction(async (tx) => {
    await lockScheduler(tx);
    await declareStageDHostRegistryWriter(tx);
    const lease = await readActiveDeliveryLease(tx, input.hostId);
    if (!lease || lease.hostId !== input.lease.hostId || lease.sessionId !== input.lease.sessionId ||
      lease.generation !== input.lease.generation ||
      lease.bootId !== input.lease.bootId || lease.storeId !== input.lease.storeId ||
      lease.observationId !== input.lease.observationId ||
      lease.credentialGeneration !== input.lease.credentialGeneration ||
      executionProfileDigest(lease) !== executionProfileDigest(input.lease)) return false;
    const binding = await readAppliedCompanyProbeBinding(tx, input.hostId, input.companyId);
    if (binding?.grantRevision !== input.grantRevision || binding.generation !== lease.generation ||
        await probeRequiresIsolation({ projectId: null, runnerIds: [input.runnerId] }, tx))
      return false;
    const [runner] = await tx.select().from(platformAcpRunners)
      .where(eq(platformAcpRunners.id, input.runnerId)).for("share");
    if (!runner || projectRunnerRevision(runner) !== input.runnerRevision) return false;
    const profile = executionProfileDigest(lease);
    const observedAt = new Date(input.response.observedAt);
    const reason = input.response.ready
      ? null
      : (input.response.reason ?? "runner_configuration_unavailable");

    const rows = await tx
      .insert(executionHostCompanyReadiness)
      .values({
        hostId: input.hostId,
        companyId: input.companyId,
        grantRevision: BigInt(input.grantRevision),
        runnerId: input.runnerId,
        runnerSmokeProfileDigest: input.response.ready
          ? input.response.effectiveProfileDigest
          : null,
        effectiveProfileDigest: profile,
        ready: input.response.ready,
        reason,
        observedAt,
      })
      .onConflictDoUpdate({
        target: [
          executionHostCompanyReadiness.hostId,
          executionHostCompanyReadiness.companyId,
          executionHostCompanyReadiness.grantRevision,
          executionHostCompanyReadiness.runnerId,
        ],
        set: {
          runnerSmokeProfileDigest: input.response.ready
            ? input.response.effectiveProfileDigest
            : null,
          effectiveProfileDigest: profile,
          ready: input.response.ready,
          reason,
          observedAt,
        },
        // Overlapping probes can complete in reverse observation order.
        setWhere: sql`${executionHostCompanyReadiness.observedAt} <= excluded.observed_at`,
      })
      .returning({ runnerId: executionHostCompanyReadiness.runnerId });

    return rows.length === 1;
  });

  log.info(
    {
      companyId: input.companyId,
      hostId: input.hostId,
      grantRevision: input.grantRevision,
      runnerId: input.runnerId,
      observedAt: input.response.observedAt,
      recorded,
      ready: input.response.ready,
      reason: input.response.reason,
    },
    recorded
      ? "recorded company runner readiness"
      : "ignored stale company runner readiness",
  );
}

export async function syncCompanyHostBinding(
  db: Db,
  hostId: string,
  companyId: string,
  transport: Pick<ExecutionHostTransport, "applyCompanyBinding">,
): Promise<CompanyBindingResponse> {
  if (!transport.applyCompanyBinding) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The selected host transport does not support company bindings",
      { details: { reason: "workspace_protocol_unsupported", hostId } },
    );
  }
  const [latest] = await db
    .select({ revision: executionHostCompanyGrants.revision })
    .from(executionHostCompanyGrants)
    .where(
      and(
        eq(executionHostCompanyGrants.hostId, hostId),
        eq(executionHostCompanyGrants.companyId, companyId),
      ),
    )
    .orderBy(desc(executionHostCompanyGrants.revision))
    .limit(1);
  if (!latest) companyGrantRequired();

  const relay: CompanyBindingRelay = {
    operation: "applyCompanyBinding",
    arguments: [companyId, Number(latest.revision)],
  };
  const control = await companyBindingControl(db, hostId, relay);
  const result = await transport.applyCompanyBinding(control.arguments[0]);
  const lease = await readActiveDeliveryLease(db, hostId);
  if (lease) {
    return acknowledgeCompanyBinding(db, lease, relay, result);
  }
  const parsed = readCompanyBindingResponse(result.body);
  const expected = control.arguments[0];
  if (
    result.status !== 200 ||
    !parsed ||
    parsed.revision !== Number(latest.revision) ||
    parsed.action !== expected.action ||
    parsed.digest !== expected.bindingDigest
  ) {
    throw companyBindingUnavailable(
      "The execution host returned mismatched or rejected company binding evidence",
    );
  }
  await db.transaction(async (tx) => {
    await lockScheduler(tx);
    await declareStageDHostRegistryWriter(tx);
    const now = await databaseNow(tx);
    await tx
      .update(executionHostCompanyGrants)
      .set({
        bindingAckAction: expected.action,
        ...(expected.action === "install"
          ? {
              appliedAt: sql`COALESCE(${executionHostCompanyGrants.appliedAt}, ${now})`,
            }
          : {
              revokedAt: sql`COALESCE(${executionHostCompanyGrants.revokedAt}, ${now})`,
            }),
      })
      .where(
        and(
          eq(executionHostCompanyGrants.hostId, hostId),
          eq(executionHostCompanyGrants.companyId, companyId),
          eq(executionHostCompanyGrants.revision, latest.revision),
        ),
      );
  });
  return parsed;
}

export async function probeAndValidateCompanyFacade(
  db: Pick<Db, "select">,
  hostId: string,
  companyId: string,
  transport: Pick<ExecutionHostTransport, "probeCompanyFacade">,
): Promise<CompanyFacadeProbeResponse> {
  if (!transport.probeCompanyFacade) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The selected host transport does not support company facade probes",
      { details: { reason: "workspace_protocol_unsupported", hostId } },
    );
  }
  const applied = await requireAppliedCompanyBinding(db, hostId, companyId);
  await assertCompanyProbeAllowed(db, []);
  const result = await transport.probeCompanyFacade({
    companyId,
    grantRevision: applied.grantRevision,
    toolset: "company",
  });
  const parsed = readCompanyFacadeProbeResponse(result.body);
  if (result.status !== 200 || !parsed) {
    log.warn(
      { companyId, hostId, status: result.status },
      "company facade probe returned unusable reply",
    );
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The execution host company facade probe failed",
      { details: { reason: "host_readiness_probe_unavailable", hostId } },
    );
  }
  return parsed;
}
