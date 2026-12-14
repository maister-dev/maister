import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import {
  executionHostCredentials, executionHostDelivery, executionHostEnrollments, executionHostObservations,
  executionHostProjectGrants, executionHostProjectReadiness, executionHosts, platformAcpRunners, projects,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { mintAssignment, releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { bindingDigest, projectSource } from "@/lib/execution-host/project-bindings";
import { executionProfileDigest } from "@/lib/execution-host/project-run-readiness";
import { PROJECT_RUNNER_CHECK_CAPABILITY } from "../../runtime/execution-host-runner-check";
import { executionHostWssOperations } from "../../runtime/execution-host-control";

async function insertOutboundFixture(tx: Db, ownerSlots: number) {
  const hostId = randomUUID();
  const hostKey = `eh_${hostId.replaceAll("-", "")}`;
  const bootId = randomUUID();
  const observationId = randomUUID();
  const now = new Date();
  await declareStageDHostRegistryWriter(tx);
  await tx.insert(executionHosts).values({ id: hostId, hostKey, lastBootId: bootId,
    displayName: "Enrolled fixture supervisor", kind: "outbound", transport: { kind: "outbound" } });
  await tx.insert(executionHostEnrollments).values({ hostId, instanceId: randomUUID(), storeId: randomUUID() });
  await tx.insert(executionHostCredentials).values({ hostId, id: randomUUID(), generation: 1n,
    publicKey: "fixture-key", keyFingerprint: hostId.replaceAll("-", "").repeat(2), state: "active" });
  await tx.insert(executionHostObservations).values({ hostId, observationId, observedAt: now,
    bootId, ownerSlots, descriptor: { source: "enrolled", negotiatedWireVersion: 1, capabilities: [...executionHostWssOperations, PROJECT_RUNNER_CHECK_CAPABILITY] } });
  await tx.insert(executionHostDelivery).values({ hostId, generation: 1n, credentialGeneration: 1n,
    sessionId: randomUUID(), bootId, gatewayId: `https-poll:${hostId}`, mode: "httpsPoll",
    attemptId: randomUUID(), attemptDigest: "a".repeat(64), successorPublicKey: "fixture-key",
    lastContactAt: now, expiresAt: new Date(now.getTime() + 180_000), effectiveOperations: [...executionHostWssOperations, PROJECT_RUNNER_CHECK_CAPABILITY] });
  return { hostId, hostKey, bootId, now, observationId };
}

export async function seedRetainedOutboundOwner(db: Db, runId: string) {
  return db.transaction(async (tx) => {
    const { hostId, hostKey, bootId, now } = await insertOutboundFixture(tx, 2);
    await mintAssignment(tx, { runId, hostId, reason: "launch", now });
    await releaseAssignmentForRun(tx, runId, "checkpointed", { now });
    return { hostId, hostKey, bootId };
  });
}

/** Seed the post-probe state. Transport qualification is covered by the TLS fixture. */
export async function seedReadyProjectSupervisor(db: Db, input: Readonly<{
  projectId: string; adminId: string; runnerId: string; slots: number;
}>) {
  return db.transaction(async (tx) => {
    const host = await insertOutboundFixture(tx, input.slots);
    const [project] = await tx.select().from(projects).where(eq(projects.id, input.projectId));
    const [runner] = await tx.select().from(platformAcpRunners).where(eq(platformAcpRunners.id, input.runnerId));
    const lease = await readActiveDeliveryLease(tx, host.hostId);
    if (!project || !runner || !lease) throw new Error("Fixture needs a project, runner and live supervisor lease");
    const source = projectSource(project);
    await tx.insert(executionHostProjectGrants).values({
      hostId: host.hostId, projectId: project.id, revision: 1n, approvedByUserId: input.adminId,
      repositoryId: source.repositoryId, sourceRevision: source.sourceRevision, bindingDigest: bindingDigest(project, host.hostId, null),
      bindingAckGeneration: lease.generation, bindingAckAction: "install", appliedAt: host.now,
    });
    await tx.insert(executionHostProjectReadiness).values({
      hostId: host.hostId, projectId: project.id, grantRevision: 1n, runnerId: runner.id,
      runnerRevision: projectRunnerRevision(runner), observationId: host.observationId,
      effectiveProfileDigest: executionProfileDigest(lease), reason: null, checkedAt: host.now,
      expiresAt: new Date(host.now.getTime() + 180_000),
    });
    return host;
  });
}
