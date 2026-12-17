import "server-only";

import type { Db } from "./db";
import type { ActiveDeliveryLease } from "./enrollment/session-lease";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";

import { and, eq, isNull, or, sql } from "drizzle-orm";
import pino, { type Logger } from "pino";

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
import { takeSchedulerLock } from "@/lib/scheduler";

import {
  evidenceMatchesActiveLease,
  executionProfileDigest,
  stripStaleCapabilityEvidenceSql,
} from "./capability-evidence";

export { evidenceMatchesActiveLease, stripStaleCapabilityEvidenceSql };

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "capability-refresh" });

export async function needsOutboundCapabilityRefresh(
  db: Pick<Db, "select">,
  lease: ActiveDeliveryLease,
): Promise<boolean> {
  if (!lease.effectiveOperations.includes("capabilities")) return false;
  if (!lease.observationId) return false;
  const [row] = await db
    .select({ capabilities: executionHosts.capabilities })
    .from(executionHosts)
    .where(eq(executionHosts.id, lease.hostId))
    .limit(1);

  if (!row) return false;

  return !evidenceMatchesActiveLease(row.capabilities.capabilityEvidence, lease);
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

  if (
    (wire.bootId !== undefined && wire.bootId !== lease.bootId) ||
    (wire.storeId !== undefined && wire.storeId !== lease.storeId)
  ) {
    logger.warn(
      {
        hostId: lease.hostId,
        bootIdMatched: wire.bootId === undefined || wire.bootId === lease.bootId,
        storeIdMatched:
          wire.storeId === undefined || wire.storeId === lease.storeId,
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

  return db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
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
      logger.warn(
        { hostId: lease.hostId, sessionId: lease.sessionId },
        "outbound-capability-refresh-fenced-no-active-lease",
      );

      return { applied: false, reason: "lease_inactive" };
    }

    if (wire.hostKey !== undefined && wire.hostKey !== current.hostKey) {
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
    }
    if (wire.workspaceGitRecovery)
      nextCapabilities.workspaceGitRecovery = wire.workspaceGitRecovery;
    else delete nextCapabilities.workspaceGitRecovery;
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
}

type BackoffState = {
  fenceKey: string;
  attempts: number;
  nextAttemptAt: number;
};

const MAX_CONCURRENT_REFRESHES = 8;
const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 30_000;

export function createOutboundCapabilityRefresher(opts: {
  db: Db;
  readCapabilities: (lease: ActiveDeliveryLease) => Promise<ExecutionHostReadResult>;
  isDraining: () => boolean;
  logger?: Logger;
}) {
  const logger = opts.logger ?? defaultLog;
  const inFlight = new Set<string>();
  const backoff = new Map<string, BackoffState>();

  function leaseFenceKey(lease: ActiveDeliveryLease): string {
    return `${lease.sessionId}:${lease.generation.toString()}:${lease.credentialGeneration.toString()}:${lease.bootId}:${lease.observationId ?? ""}:${lease.mode}`;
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

    const fenceKey = leaseFenceKey(lease);
    const existingBackoff = backoff.get(lease.hostId);

    if (existingBackoff && existingBackoff.fenceKey === fenceKey) {
      if (Date.now() < existingBackoff.nextAttemptAt) return;
    } else if (existingBackoff) {
      backoff.delete(lease.hostId);
    }

    inFlight.add(lease.hostId);
    void (async () => {
      if (!(await needsOutboundCapabilityRefresh(opts.db, lease))) {
        backoff.delete(lease.hostId);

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

  return { trigger };
}
