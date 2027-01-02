import type { Pool } from "pg";
import type { StageDRunProof } from "../scripts/stage-d-run-proof";
import type { Db } from "@/lib/execution-host/db";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import {
  executionHostCredentials, executionHostDelivery, executionHostEnrollments, executionHostObservations,
  executionHostProjectGrants, executionHostProjectReadiness, executionHosts, platformAcpRunners, projects,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { projectRunnerSmokeDigest } from "@/lib/execution-host/project-readiness-predicate";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { mintAssignment, releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { bindingDigest, projectSource } from "@/lib/execution-host/project-bindings";
import { executionProfileDigest } from "@/lib/execution-host/project-run-readiness";
import { PROJECT_RUNNER_CHECK_CAPABILITY } from "../../runtime/execution-host-runner-check";
import { executionHostWssOperations } from "../../runtime/execution-host-control";

/** A post-probe SQL seed is useful for routing tests but cannot prove enrollment. */
export async function requireInvitationRedemption(pool: Pool, hostId: string): Promise<void> {
  const result = await pool.query(
    "SELECT 1 FROM execution_host_invitations WHERE redeemed_host_id=$1 AND consumed_at IS NOT NULL",
    [hostId],
  );
  assert.equal(result.rowCount, 1, "Missing invitation redemption");
}

type ProjectEffect = Readonly<{
  hostId: string;
  sourceRevision: string;
  effects: number;
  proof: StageDRunProof | null;
}>;

export function assertProjectEffect(expectedHost: string, expectedRevision: string, effect: ProjectEffect): void {
  assert(effect.proof, "Missing workspace receipt");
  assert.equal(effect.hostId, expectedHost, "Wrong execution host");
  assert.equal(effect.proof.hostId, expectedHost, "Wrong receipt host");
  assert.equal(effect.proof.commandId, effect.proof.receipt.commandId, "Wrong command receipt");
  assert.equal(effect.sourceRevision, expectedRevision, "Stale source revision");
  assert.equal(effect.effects, 1, "Expected one workspace effect");
}

async function insertOutboundFixture(tx: Db, ownerSlots: number, tokens: readonly string[] = []) {
  const capabilities = [...executionHostWssOperations, PROJECT_RUNNER_CHECK_CAPABILITY, ...tokens];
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
    bootId, ownerSlots, descriptor: { source: "enrolled", negotiatedWireVersion: 1, capabilities } });
  await tx.insert(executionHostDelivery).values({ hostId, generation: 1n, credentialGeneration: 1n,
    sessionId: randomUUID(), bootId, gatewayId: `https-poll:${hostId}`, mode: "httpsPoll",
    attemptId: randomUUID(), attemptDigest: "a".repeat(64), successorPublicKey: "fixture-key",
    lastContactAt: now, expiresAt: new Date(now.getTime() + 180_000), effectiveOperations: capabilities });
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
  projectId: string; adminId: string; runnerId: string; slots: number; tokens?: readonly string[];
}>) {
  return db.transaction(async (tx) => {
    const host = await insertOutboundFixture(tx, input.slots, input.tokens);
    await seedProjectRunnerReadiness(tx, { ...input, hostId: host.hostId });
    return host;
  });
}

/** Attach post-probe evidence to an existing enrolled supervisor and its current lease. */
export async function seedProjectRunnerReadiness(db: Db, input: Readonly<{
  projectId: string; adminId: string; runnerId: string; hostId: string;
}>): Promise<void> {
  const now = new Date();
  const [project] = await db.select().from(projects).where(eq(projects.id, input.projectId));
  const [runner] = await db.select().from(platformAcpRunners).where(eq(platformAcpRunners.id, input.runnerId));
  const lease = await readActiveDeliveryLease(db, input.hostId);
  if (!project || !runner || !lease?.observationId) throw new Error("Fixture needs a project, runner and live supervisor lease");
  const source = projectSource(project);
  await db.insert(executionHostProjectGrants).values({
    hostId: input.hostId, projectId: project.id, revision: 1n, approvedByUserId: input.adminId,
    repositoryId: source.repositoryId, sourceRevision: source.sourceRevision, bindingDigest: bindingDigest(project, input.hostId, null),
    bindingAckGeneration: lease.generation, bindingAckAction: "install", appliedAt: now,
  });
  await db.insert(executionHostProjectReadiness).values({
    hostId: input.hostId, projectId: project.id, grantRevision: 1n, runnerId: runner.id,
    runnerRevision: projectRunnerRevision(runner), runnerSmokeProfileDigest: projectRunnerSmokeDigest(runner), observationId: lease.observationId,
    effectiveProfileDigest: executionProfileDigest(lease), reason: null, checkedAt: now,
    expiresAt: new Date(now.getTime() + 180_000),
  });
}
