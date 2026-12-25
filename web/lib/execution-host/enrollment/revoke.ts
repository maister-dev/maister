import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  executionHostCredentials,
  executionHostDelivery,
  executionHostEnrollments,
  executionHostInstances,
  executionHosts,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { stripStaleCapabilityEvidenceSql } from "../capability-evidence";
import { MaisterError } from "@/lib/errors";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";

import { databaseNow, lockInvitationPrincipals } from "./invitations";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
export const HOST_CREDENTIAL_FENCE_CHANNEL =
  "execution_host_credential_changed";
const log = pino({ name: "execution-host-revoke" });

export async function fenceHostDelivery(
  tx: Transaction,
  hostId: string,
  revision: bigint,
  now: Date,
  reason: "credential_revoked" | "credential_rotated",
): Promise<void> {
  await tx
    .update(executionHostDelivery)
    .set({ closedAt: now })
    .where(
      and(
        eq(executionHostDelivery.hostId, hostId),
        isNull(executionHostDelivery.closedAt),
      ),
    );
  const payload = JSON.stringify({
    hostId,
    revision: revision.toString(),
    reason,
  });
  await tx.execute(
    sql`SELECT pg_notify(${HOST_CREDENTIAL_FENCE_CHANNEL}, ${payload})`,
  );
}

export async function recordHostRevocation(
  tx: Transaction,
  hostId: string,
  previousRevision: bigint,
  now: Date,
): Promise<bigint> {
  const revision = previousRevision + 1n;
  await declareStageDHostRegistryWriter(tx);
  await tx
    .update(executionHostEnrollments)
    .set({ credentialRevokedAt: now, revision })
    .where(eq(executionHostEnrollments.hostId, hostId));
  await tx
    .update(executionHostCredentials)
    .set({ state: "revoked", revokedAt: now })
    .where(
      and(
        eq(executionHostCredentials.hostId, hostId),
        isNull(executionHostCredentials.revokedAt),
      ),
    );
  await fenceHostDelivery(tx, hostId, revision, now, "credential_revoked");
  await tx
    .update(executionHosts)
    .set({
      readiness: "unavailable",
      readinessReason: "credential_revoked",
      capabilities: stripStaleCapabilityEvidenceSql(),
      updatedAt: now,
    })
    .where(eq(executionHosts.id, hostId));

  return revision;
}

export async function revokeHostCredential(
  db: Db,
  actorId: string,
  hostId: string,
  expectedRevision: bigint,
): Promise<string> {
  const result = await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await lockInvitationPrincipals(tx, actorId, null);
    const [host] = await tx
      .select({
        revision: executionHostEnrollments.revision,
        revokedAt: executionHostEnrollments.credentialRevokedAt,
      })
      .from(executionHostEnrollments)
      .innerJoin(
        executionHostInstances,
        eq(
          executionHostEnrollments.instanceId,
          executionHostInstances.instanceId,
        ),
      )
      .where(eq(executionHostEnrollments.hostId, hostId))
      .for("update", { of: executionHostEnrollments });
    if (host?.revokedAt && host.revision === expectedRevision + 1n)
      return { changed: false, revision: host.revision.toString() };
    if (!host || host.revokedAt || host.revision !== expectedRevision)
      throw new MaisterError(
        "CONFLICT",
        "The enrolled host changed or was already revoked",
        {
          details: { reason: "execution_host_revocation_conflict" },
        },
      );

    const revision = await recordHostRevocation(
      tx,
      hostId,
      host.revision,
      await databaseNow(tx),
    );
    const revisionText = revision.toString();
    return { changed: true, revision: revisionText };
  });
  if (result.changed)
    {
      log.info({ actorId, hostId, revision: result.revision }, "execution host revoked");
      runEventWakeBus.wakeProjection();
    }
  return result.revision;
}
