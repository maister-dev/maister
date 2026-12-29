import "server-only";

import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";

import { and, eq, isNull, or, sql } from "drizzle-orm";
import pino, { type Logger } from "pino";

import { CAPABILITY_PROFILE_V2 } from "../../../runtime/execution-host-address";
import { negotiatedExecutionIsolation } from "../../../runtime/execution-host-profile";
import {
  CAPABILITY_EVIDENCE_VERSION,
  parseExecutionHostCapabilities,
  parseStructuredAskTuple,
  type CapabilityEvidenceEnvelope,
} from "../../../runtime/structured-ask-capability";
import {
  executionHostCredentials,
  executionHostDelivery,
  executionHostEnrollments,
  executionHostObservations,
  executionHosts,
  users,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { takeSchedulerLock } from "@/lib/scheduler/lock";

import {
  evidenceMatchesActiveLease,
  executionProfileDigest,
  isolationMatchesEnrolledDescriptor,
  stripStaleCapabilityEvidenceSql,
} from "./capability-evidence";

export { evidenceMatchesActiveLease, stripStaleCapabilityEvidenceSql };

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "capability-refresh" });

type RefreshStatus = "retired" | "fresh" | "needs_refresh";

async function readOutboundCapabilityRefreshStatus(
  db: Pick<Db, "select">,
  lease: ActiveDeliveryLease,
): Promise<RefreshStatus> {
  if (!lease.effectiveOperations.includes("capabilities")) return "fresh";
  if (!lease.observationId) return "fresh";
  const [row] = await db
    .select({
      capabilities: executionHosts.capabilities,
      retiredAt: executionHosts.retiredAt,
    })
    .from(executionHosts)
    .where(eq(executionHosts.id, lease.hostId))
    .limit(1);

  if (!row || (row.retiredAt !== null && row.retiredAt !== undefined)) {
    return "retired";
  }

  return evidenceMatchesActiveLease(row.capabilities.capabilityEvidence, lease)
    ? "fresh"
    : "needs_refresh";
}

export async function needsOutboundCapabilityRefresh(
  db: Pick<Db, "select">,
  lease: ActiveDeliveryLease,
): Promise<boolean> {
  return (
    (await readOutboundCapabilityRefreshStatus(db, lease)) === "needs_refresh"
  );
}

export type ApplyOutboundCapabilityResult =
  | { applied: true; evidence: CapabilityEvidenceEnvelope }
  | { applied: false; reason: string };

/**
 * Commit an outbound `/capabilities` observation under `takeSchedulerLock(tx)`
 * + `declareStageDHostRegistryWriter(tx)` ONLY when all 9 live authority fence
 * fields still match the lease that initiated the probe.
 */
export async function applyOutboundCapabilityRefresh(
  db: Db,
  lease: ActiveDeliveryLease,
  rawCapabilities: unknown,
  opts?: { now?: () => Date; logger?: Logger },
): Promise<ApplyOutboundCapabilityResult> {
  const logger = opts?.logger ?? defaultLog;
  const now = opts?.now ?? (() => new Date());
  const parsed = parseExecutionHostCapabilities(rawCapabilities);

  if (!parsed.ok) {
    logger.warn(
      { hostId: lease.hostId, reason: parsed.reason },
      "outbound-capability-refresh-invalid-payload",
    );

    return { applied: false, reason: parsed.reason };
  }

  const wire = parsed.value;
  const requiresIdentity =
    lease.effectiveOperations.includes(CAPABILITY_PROFILE_V2) ||
    wire.multiWindowUploadV2 !== undefined ||
    wire.workspaceFileRefV1 !== undefined ||
    wire.workspaceBranchUpdate !== undefined ||
    wire.isolation !== undefined ||
    wire.workspaceOutputVerification !== undefined;
  const missingIdentity =
    requiresIdentity &&
    (wire.hostKey === undefined ||
      wire.bootId === undefined ||
      wire.storeId === undefined);

  if (
    missingIdentity ||
    (wire.bootId !== undefined && wire.bootId !== lease.bootId) ||
    (wire.storeId !== undefined && wire.storeId !== lease.storeId)
  ) {
    logger.warn(
      {
        hostId: lease.hostId,
        identityRequired: requiresIdentity,
        hostKeyPresent: wire.hostKey !== undefined,
        bootIdMatched:
          wire.bootId !== undefined
            ? wire.bootId === lease.bootId
            : !requiresIdentity,
        storeIdMatched:
          wire.storeId !== undefined
            ? wire.storeId === lease.storeId
            : !requiresIdentity,
      },
      "outbound-capability-refresh-identity-mismatch",
    );

    return { applied: false, reason: "capability_identity_mismatch" };
  }

  const expectedProfileDigest = executionProfileDigest(lease);
  const structuredAsk = parseStructuredAskTuple(
    wire.structuredAskMediaVersion,
    wire.structuredAskFileRunners,
  );
  const logNoActiveLease = () => {
    logger.warn(
      { hostId: lease.hostId, sessionId: lease.sessionId },
      "outbound-capability-refresh-fenced-no-active-lease",
    );
  };

  const commitAttempt = (): Promise<
    ApplyOutboundCapabilityResult | { applied: false; reason: "retry_owner" }
  > =>
    db.transaction(async (tx) => {
      await takeSchedulerLock(tx);

      // Peek ownerUserId unlocked so `users FOR SHARE` is acquired before
      // `execution_host_enrollments FOR UPDATE` (matching `revoke.ts`) and
      // never on a `LEFT JOIN` query (`0A000`).
      const [peek] = await tx
        .select({ ownerUserId: executionHostEnrollments.ownerUserId })
        .from(executionHostEnrollments)
        .where(eq(executionHostEnrollments.hostId, lease.hostId))
        .limit(1);

      if (!peek) {
        logNoActiveLease();

        return { applied: false, reason: "lease_inactive" };
      }

      if (peek.ownerUserId !== null) {
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, peek.ownerUserId))
          .for("share");
      }

      const [lockedEnrollment] = await tx
        .select({ ownerUserId: executionHostEnrollments.ownerUserId })
        .from(executionHostEnrollments)
        .where(eq(executionHostEnrollments.hostId, lease.hostId))
        .for("update");

      if (!lockedEnrollment) {
        logNoActiveLease();

        return { applied: false, reason: "lease_inactive" };
      }

      if (lockedEnrollment.ownerUserId !== peek.ownerUserId) {
        return { applied: false, reason: "retry_owner" };
      }

      await tx
        .select({ hostId: executionHostDelivery.hostId })
        .from(executionHostDelivery)
        .where(eq(executionHostDelivery.hostId, lease.hostId))
        .for("share");

      await tx
        .select({ id: executionHosts.id })
        .from(executionHosts)
        .where(eq(executionHosts.id, lease.hostId))
        .for("update");

      await declareStageDHostRegistryWriter(tx);

    const [current] = await tx
      .select({
        hostId: executionHosts.id,
        hostKey: executionHosts.hostKey,
        kind: executionHosts.kind,
        retiredAt: executionHosts.retiredAt,
        capabilities: executionHosts.capabilities,
        storeId: executionHostEnrollments.storeId,
        bootId: executionHostDelivery.bootId,
        deliveryGeneration: executionHostDelivery.generation,
        credentialGeneration: executionHostDelivery.credentialGeneration,
        sessionId: executionHostDelivery.sessionId,
        mode: executionHostDelivery.mode,
        effectiveOperations: executionHostDelivery.effectiveOperations,
        observationId: executionHostObservations.observationId,
        descriptor: executionHostObservations.descriptor,
      })
      .from(executionHosts)
      .innerJoin(
        executionHostEnrollments,
        eq(executionHostEnrollments.hostId, executionHosts.id),
      )
      .innerJoin(
        executionHostDelivery,
        eq(executionHostDelivery.hostId, executionHosts.id),
      )
      .innerJoin(
        executionHostCredentials,
        and(
          eq(executionHostCredentials.hostId, executionHostDelivery.hostId),
          eq(
            executionHostCredentials.generation,
            executionHostDelivery.credentialGeneration,
          ),
        ),
      )
      .innerJoin(
        executionHostObservations,
        eq(executionHostObservations.hostId, executionHosts.id),
      )
      .leftJoin(users, eq(users.id, executionHostEnrollments.ownerUserId))
      .where(
        and(
          eq(executionHosts.id, lease.hostId),
          eq(executionHosts.kind, "outbound"),
          isNull(executionHosts.retiredAt),
          isNull(executionHostDelivery.closedAt),
          isNull(executionHostEnrollments.credentialRevokedAt),
          eq(executionHostCredentials.state, "active"),
          or(
            isNull(executionHostEnrollments.ownerUserId),
            eq(users.accountStatus, "active"),
          ),
          sql`${executionHostDelivery.expiresAt} > statement_timestamp()`,
        ),
      )
      .limit(1);

    if (!current) {
      logNoActiveLease();

      return { applied: false, reason: "lease_inactive" };
    }

    if (
      (requiresIdentity && wire.hostKey === undefined) ||
      (wire.hostKey !== undefined && wire.hostKey !== current.hostKey)
    ) {
      logger.warn(
        { hostId: lease.hostId, sessionId: lease.sessionId },
        "outbound-capability-refresh-host-key-mismatch",
      );

      return { applied: false, reason: "host_key_mismatch" };
    }

    const currentProfileDigest = executionProfileDigest({
      generation: current.deliveryGeneration,
      mode: current.mode,
      effectiveOperations: current.effectiveOperations,
    });

    if (
      current.hostId !== lease.hostId ||
      current.storeId !== lease.storeId ||
      current.bootId !== lease.bootId ||
      current.observationId !== lease.observationId ||
      current.credentialGeneration !== lease.credentialGeneration ||
      current.deliveryGeneration !== lease.generation ||
      current.sessionId !== lease.sessionId ||
      current.mode !== lease.mode ||
      currentProfileDigest !== expectedProfileDigest
    ) {
      logger.warn(
        {
          hostId: lease.hostId,
          sessionId: lease.sessionId,
          generation: lease.generation.toString(),
        },
        "outbound-capability-refresh-fenced-stale-authority",
      );

      return { applied: false, reason: "stale_authority" };
    }

    const observedAt = now();
    const evidence: CapabilityEvidenceEnvelope = {
      evidenceVersion: CAPABILITY_EVIDENCE_VERSION,
      sourceMode: "outbound",
      bootId: current.bootId,
      storeId: current.storeId,
      observationId: current.observationId,
      deliveryGeneration: current.deliveryGeneration.toString(),
      credentialGeneration: current.credentialGeneration.toString(),
      sessionId: current.sessionId,
      mode: current.mode,
      effectiveProfileDigest: currentProfileDigest,
      observedAt: observedAt.toISOString(),
    };

    const nextCapabilities: Record<string, unknown> = {
      ...current.capabilities,
      dataPlane: {
        version: wire.dataPlaneVersion,
        eventStream: wire.eventStream,
        asyncPrompt: wire.asyncPrompt,
        runtimeObjects: wire.runtimeObjects,
        limits: wire.limits,
      },
      capabilityEvidence: evidence,
    };

    if (wire.workspaceProtocol) {
      nextCapabilities.workspaceProtocol = wire.workspaceProtocol;
    } else {
      delete nextCapabilities.workspaceProtocol;
    }
    if (wire.workspaceGitRecovery)
      nextCapabilities.workspaceGitRecovery = wire.workspaceGitRecovery;
    else delete nextCapabilities.workspaceGitRecovery;
    if (wire.workspaceBranchUpdate)
      nextCapabilities.workspaceBranchUpdate = wire.workspaceBranchUpdate;
    else delete nextCapabilities.workspaceBranchUpdate;
    if (wire.operationalWorkspace)
      nextCapabilities.operationalWorkspace = wire.operationalWorkspace;
    else delete nextCapabilities.operationalWorkspace;
    if (wire.isolation &&
      negotiatedExecutionIsolation(current.effectiveOperations) &&
      isolationMatchesEnrolledDescriptor(wire.isolation, current.descriptor)) {
      nextCapabilities.isolation = wire.isolation;
    } else {
      delete nextCapabilities.isolation;
    }
    if (wire.workspaceSyncResolver) {
      nextCapabilities.workspaceSyncResolver = wire.workspaceSyncResolver;
    } else {
      delete nextCapabilities.workspaceSyncResolver;
    }

    if (wire.multiWindowUploadV2) {
      nextCapabilities.multiWindowUploadV2 = true;
    } else {
      delete nextCapabilities.multiWindowUploadV2;
    }

    if (wire.workspaceFileRefV1) {
      nextCapabilities.workspaceFileRefV1 = true;
    } else {
      delete nextCapabilities.workspaceFileRefV1;
    }

    if (wire.workspaceOutputVerification === 1) {
      nextCapabilities.workspaceOutputVerification = 1;
    } else {
      delete nextCapabilities.workspaceOutputVerification;
    }

    if (
      structuredAsk.ok &&
      structuredAsk.structuredAskMediaVersion === 2 &&
      structuredAsk.structuredAskFileRunners?.length
    ) {
      nextCapabilities.structuredAskMediaVersion = 2;
      nextCapabilities.structuredAskFileRunners =
        structuredAsk.structuredAskFileRunners;
    } else {
      delete nextCapabilities.structuredAskMediaVersion;
      delete nextCapabilities.structuredAskFileRunners;
    }

    await tx
      .update(executionHosts)
      .set({
        capabilities: nextCapabilities,
        updatedAt: observedAt,
      })
      .where(eq(executionHosts.id, current.hostId));

    logger.info(
      {
        hostId: current.hostId,
        mode: current.mode,
        sessionId: current.sessionId,
        generation: current.deliveryGeneration.toString(),
        structuredAskRunnerCount:
          structuredAsk.ok && structuredAsk.structuredAskFileRunners
            ? structuredAsk.structuredAskFileRunners.length
            : 0,
      },
      "outbound-capability-refresh-committed",
    );

    return { applied: true, evidence };
  });

  const first = await commitAttempt();

  if (first.applied || first.reason !== "retry_owner") return first;

  const second = await commitAttempt();

  if (!second.applied && second.reason === "retry_owner") {
    logger.warn(
      { hostId: lease.hostId, sessionId: lease.sessionId },
      "outbound-capability-refresh-owner-changed",
    );

    return { applied: false, reason: "stale_authority" };
  }

  return second;
}

type BackoffState = {
  fenceKey: string;
  attempts: number;
  nextAttemptAt: number;
};

const MAX_CONCURRENT_REFRESHES = 8;
const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 30_000;
const BACKOFF_IDLE_TTL_MS = 5 * 60_000;
const PRUNE_INTERVAL_MS = 60_000;
const MAX_CACHED_HOSTS = 4_096;

export function createOutboundCapabilityRefresher(opts: {
  db: Db;
  readCapabilities: (lease: ActiveDeliveryLease) => Promise<ExecutionHostReadResult>;
  isDraining: () => boolean;
  logger?: Logger;
}) {
  const logger = opts.logger ?? defaultLog;
  const inFlight = new Set<string>();
  const backoff = new Map<string, BackoffState>();
  const verifiedFence = new Map<string, string>();
  let lastPrunedAt = 0;

  function leaseFenceKey(lease: ActiveDeliveryLease): string {
    return `${lease.sessionId}:${lease.generation.toString()}:${lease.credentialGeneration.toString()}:${lease.bootId}:${lease.storeId}:${lease.observationId ?? ""}:${lease.mode}:${executionProfileDigest(lease)}`;
  }

  function rememberVerifiedFence(hostId: string, fenceKey: string): void {
    verifiedFence.delete(hostId);
    verifiedFence.set(hostId, fenceKey);
    while (verifiedFence.size > MAX_CACHED_HOSTS) {
      const oldest = verifiedFence.keys().next().value;
      if (oldest === undefined) break;
      verifiedFence.delete(oldest);
    }
  }

  function pruneStaleState(nowMs: number): void {
    if (
      nowMs - lastPrunedAt < PRUNE_INTERVAL_MS &&
      backoff.size <= MAX_CACHED_HOSTS
    ) {
      return;
    }
    lastPrunedAt = nowMs;
    for (const [hostId, entry] of backoff) {
      if (
        !inFlight.has(hostId) &&
        nowMs - entry.nextAttemptAt > BACKOFF_IDLE_TTL_MS
      ) {
        backoff.delete(hostId);
      }
    }
    while (backoff.size > MAX_CACHED_HOSTS) {
      const oldest = backoff.keys().next().value;
      if (oldest === undefined) break;
      backoff.delete(oldest);
    }
  }

  function forget(hostId: string): void {
    backoff.delete(hostId);
    verifiedFence.delete(hostId);
  }

  function trigger(lease: ActiveDeliveryLease): void {
    if (
      opts.isDraining() ||
      !lease.effectiveOperations.includes("capabilities") ||
      !lease.observationId ||
      inFlight.has(lease.hostId) ||
      inFlight.size >= MAX_CONCURRENT_REFRESHES
    ) {
      return;
    }

    const nowMs = Date.now();
    pruneStaleState(nowMs);

    const fenceKey = leaseFenceKey(lease);
    const cachedFence = verifiedFence.get(lease.hostId);

    if (cachedFence === fenceKey) {
      rememberVerifiedFence(lease.hostId, fenceKey);

      return;
    }
    if (cachedFence !== undefined) {
      verifiedFence.delete(lease.hostId);
    }

    const existingBackoff = backoff.get(lease.hostId);

    if (existingBackoff && existingBackoff.fenceKey === fenceKey) {
      if (nowMs < existingBackoff.nextAttemptAt) return;
    } else if (existingBackoff) {
      backoff.delete(lease.hostId);
    }

    inFlight.add(lease.hostId);
    void (async () => {
      const status = await readOutboundCapabilityRefreshStatus(opts.db, lease);

      if (status === "retired") {
        forget(lease.hostId);

        return;
      }
      if (status === "fresh") {
        backoff.delete(lease.hostId);
        rememberVerifiedFence(lease.hostId, fenceKey);

        return;
      }
      if (opts.isDraining()) return;
      const result = await opts.readCapabilities(lease);

      if (opts.isDraining()) return;
      if (result.status !== 200) {
        throw new Error(`capabilities read returned status ${result.status}`);
      }
      const applied = await applyOutboundCapabilityRefresh(
        opts.db,
        lease,
        result.body,
        { logger },
      );

      if (applied.applied) {
        backoff.delete(lease.hostId);
        rememberVerifiedFence(lease.hostId, fenceKey);
      } else {
        const attempts = (backoff.get(lease.hostId)?.attempts ?? 0) + 1;
        const delayMs = Math.min(
          MAX_BACKOFF_MS,
          INITIAL_BACKOFF_MS * 2 ** (attempts - 1),
        );

        backoff.set(lease.hostId, {
          fenceKey,
          attempts,
          nextAttemptAt: Date.now() + delayMs,
        });
      }
    })()
      .catch((error: unknown) => {
        const attempts = (backoff.get(lease.hostId)?.attempts ?? 0) + 1;
        const delayMs = Math.min(
          MAX_BACKOFF_MS,
          INITIAL_BACKOFF_MS * 2 ** (attempts - 1),
        );

        backoff.set(lease.hostId, {
          fenceKey,
          attempts,
          nextAttemptAt: Date.now() + delayMs,
        });
        logger.warn(
          {
            hostId: lease.hostId,
            sessionId: lease.sessionId,
            attempts,
            errorName: error instanceof Error ? error.name : "unknown",
          },
          "outbound-capability-refresh-deferred",
        );
      })
      .finally(() => {
        inFlight.delete(lease.hostId);
      });
  }

  return { trigger, forget };
}
