import { randomUUID } from "node:crypto";

import { executionHostDelivery, executionHostEnrollments, executionHosts, executionHostCredentials, executionHostObservations } from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { mintAssignment, releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import type { Db } from "@/lib/execution-host/db";
import { executionHostWssOperations } from "../../runtime/execution-host-control";

export async function seedRetainedOutboundOwner(db: Db, runId: string) {
  const hostId = randomUUID();
  const hostKey = `eh_${hostId.replaceAll("-", "")}`;
  const bootId = randomUUID();
  const now = new Date();
  return db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(executionHosts).values({ id: hostId, hostKey, lastBootId: bootId,
      displayName: "Original enrolled owner", kind: "outbound", transport: { kind: "outbound" } });
    await tx.insert(executionHostEnrollments).values({ hostId, instanceId: randomUUID(), storeId: randomUUID() });
    await tx.insert(executionHostCredentials).values({ hostId, id: randomUUID(), generation: 1n,
      publicKey: "fixture-key", keyFingerprint: hostId.replaceAll("-", "").repeat(2), state: "active" });
    await tx.insert(executionHostObservations).values({ hostId, observationId: randomUUID(), observedAt: now,
      bootId, ownerSlots: 2, descriptor: { source: "enrolled", negotiatedWireVersion: 1, capabilities: [...executionHostWssOperations] } });
    await tx.insert(executionHostDelivery).values({ hostId, generation: 1n, credentialGeneration: 1n,
      sessionId: randomUUID(), bootId, gatewayId: `https-poll:${hostId}`, mode: "httpsPoll",
      attemptId: randomUUID(), attemptDigest: "a".repeat(64), successorPublicKey: "fixture-key",
      lastContactAt: now, expiresAt: new Date(now.getTime() + 180_000), effectiveOperations: [...executionHostWssOperations] });
    await mintAssignment(tx, { runId, hostId, reason: "launch", now });
    await releaseAssignmentForRun(tx, runId, "checkpointed", { now });
    return { hostId, hostKey, bootId };
  });
}
