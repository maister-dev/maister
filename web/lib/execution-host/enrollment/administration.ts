import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";
import pino from "pino";

import { executionHostEnrollments } from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError } from "@/lib/errors";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { databaseNow, lockInvitationPrincipals } from "./invitations";

const log = pino({ name: "execution-host-administration" });
export type HostDrainDecision = "drain" | "resume";

export function readHostMutationRevision(request: Request): bigint {
  const ifMatch = request.headers.get("if-match");
  if (!ifMatch || !/^"[1-9][0-9]{0,18}"$/u.test(ifMatch))
    throw new MaisterError("CONFIG", "If-Match must contain the quoted execution host revision");
  const revision = BigInt(ifMatch.slice(1, -1));
  if (revision > 9_223_372_036_854_775_807n)
    throw new MaisterError("CONFIG", "Execution host revision exceeds the supported range");
  return revision;
}

export function assertEnrollmentHostId(id: string): void {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(id)) throw new MaisterError("CONFIG", "Invalid execution host identifier");
}

export function readOptionalNonNegativeRevisionHeader(request: Request): bigint | null {
  const ifMatch = request.headers.get("if-match");
  if (ifMatch === null) return null;
  if (!/^"(0|[1-9][0-9]{0,9})"$/u.test(ifMatch))
    throw new MaisterError("CONFLICT", "If-Match must contain a quoted non-negative integer revision", {
      details: { reason: "revision_mismatch" },
    });
  const revision = BigInt(ifMatch.slice(1, -1));
  if (revision > 2_147_483_647n)
    throw new MaisterError("CONFLICT", "Revision exceeds the supported range", {
      details: { reason: "revision_mismatch" },
    });
  return revision;
}

export async function changeHostDrain(
  db: Db, actorId: string, hostId: string, expectedRevision: bigint, decision: HostDrainDecision,
): Promise<{ revision: string; draining: boolean }> {
  const draining = decision === "drain";
  const result = await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await lockInvitationPrincipals(tx, actorId, null);
    const [host] = await tx.select().from(executionHostEnrollments)
      .where(eq(executionHostEnrollments.hostId, hostId)).for("update");
    const matches = host && (host.drainRequestedAt !== null) === draining;
    if (host && !host.credentialRevokedAt && matches &&
      (host.revision === expectedRevision || host.revision === expectedRevision + 1n))
      return { revision: host.revision.toString(), draining, changed: false };
    if (!host || host.credentialRevokedAt || host.revision !== expectedRevision)
      throw new MaisterError("CONFLICT", "Refresh execution host inventory before changing its drain state", {
        details: { reason: "execution_host_drain_conflict" },
      });
    const revision = expectedRevision + 1n;
    await declareStageDHostRegistryWriter(tx);
    await tx.update(executionHostEnrollments).set({ revision, drainRequestedAt: draining ? await databaseNow(tx) : null })
      .where(eq(executionHostEnrollments.hostId, hostId));
    return { revision: revision.toString(), draining, changed: true };
  });
  if (result.changed) {
    log.info({ actorId, hostId, revision: result.revision, draining }, "execution host drain changed");
    runEventWakeBus.wakeProjection();
  }
  return { revision: result.revision, draining };
}
