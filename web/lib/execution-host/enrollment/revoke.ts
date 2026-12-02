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
import { MaisterError } from "@/lib/errors";

import { databaseNow, lockInvitationPrincipals } from "./invitations";

export const HOST_CREDENTIAL_FENCE_CHANNEL =
  "execution_host_credential_changed";
const log = pino({ name: "execution-host-revoke" });

export async function revokeHostCredential(
  db: Db,
  actorId: string,
  hostId: string,
  expectedRevision: bigint,
): Promise<string> {
  const result = await db.transaction(async (tx) => {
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

    const now = await databaseNow(tx);
    const revision = host.revision + 1n;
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
    await tx
      .update(executionHostDelivery)
      .set({ closedAt: now })
      .where(
        and(
          eq(executionHostDelivery.hostId, hostId),
          isNull(executionHostDelivery.closedAt),
        ),
      );
    await tx
      .update(executionHosts)
      .set({
        readiness: "unavailable",
        readinessReason: "credential_revoked",
        updatedAt: now,
      })
      .where(eq(executionHosts.id, hostId));

    const revisionText = revision.toString();
    const payload = JSON.stringify({
      hostId,
      revision: revisionText,
      reason: "credential_revoked",
    });
    await tx.execute(
      sql`SELECT pg_notify(${HOST_CREDENTIAL_FENCE_CHANNEL}, ${payload})`,
    );
    return { changed: true, revision: revisionText };
  });
  if (result.changed)
    log.info(
      { actorId, hostId, revision: result.revision },
      "execution host revoked",
    );
  return result.revision;
}
