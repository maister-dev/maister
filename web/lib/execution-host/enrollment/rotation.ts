import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { MachineCredentialScope } from "../../../../runtime/execution-host-enrollment";

import { randomUUID } from "node:crypto";

import { and, desc, eq, or } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { decodeMachinePublicKey } from "../../../../runtime/execution-host-enrollment";
import { isUniqueViolation } from "@/lib/db/pg-error";
import {
  executionHostCredentials,
  executionHostEnrollments,
  executionHosts,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { stripStaleCapabilityEvidenceSql } from "../capability-evidence";

import {
  invalidCredential,
  MAX_CREDENTIAL_GENERATION,
  proveMachineCredential,
} from "./proof";
import { EnrollmentProblem } from "./problem";
import { fenceHostDelivery } from "./revoke";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type StoredCredential = typeof executionHostCredentials.$inferSelect;
const log = pino({ name: "execution-host-rotation" });
const pendingTtlMs = 5 * 60_000;
const proofFields = {
  challengeId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  attemptId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
};
export const rotationInput = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("begin"),
    ...proofFields,
    successorPublicKey: z.string().regex(/^[A-Za-z0-9_-]{59}$/u),
  }),
  z.strictObject({ kind: z.literal("confirm"), ...proofFields }),
  z.strictObject({ kind: z.literal("recover"), ...proofFields }),
]);
type Rotation = z.infer<typeof rotationInput>;
type BeginRotation = Extract<Rotation, { kind: "begin" }>;

const actions = {
  begin: "beginRotation",
  confirm: "confirmRotation",
  recover: "recoverRotation",
} as const;

type RotationReply =
  | {
      kind: "pending";
      attemptId: string;
      credentialId: string;
      credentialGeneration: string;
      expiresAt: Date;
    }
  | { kind: "active"; credential: MachineCredentialScope };

function rotationConflict(message: string): EnrollmentProblem {
  return new EnrollmentProblem(409, "rotation_conflict", message);
}

function rotationExpired(): EnrollmentProblem {
  return new EnrollmentProblem(
    409,
    "rotation_expired",
    "The pending rotation expired before activation",
  );
}

function pendingReply(current: StoredCredential): RotationReply {
  if (!current.rotationAttempt || !current.expiresAt)
    throw new Error("Pending rotation is missing its attempt or expiry");
  return {
    kind: "pending",
    attemptId: current.rotationAttempt,
    credentialId: current.id,
    credentialGeneration: current.generation.toString(),
    expiresAt: current.expiresAt,
  };
}

async function beginRotation(
  tx: Transaction,
  scope: MachineCredentialScope,
  input: BeginRotation,
  now: Date,
): Promise<RotationReply> {
  const successor = decodeMachinePublicKey(input.successorPublicKey);
  if (!successor)
    throw new EnrollmentProblem(
      400,
      "invalid_successor_key",
      "Provide a valid Ed25519 successor public key",
    );
  const existing = await tx
    .select()
    .from(executionHostCredentials)
    .where(
      and(
        eq(executionHostCredentials.hostId, scope.hostId),
        or(
          eq(executionHostCredentials.state, "pending"),
          eq(executionHostCredentials.rotationAttempt, input.attemptId),
        ),
      ),
    );
  const previousAttempt = existing.find(
    (row) => row.rotationAttempt === input.attemptId,
  );
  if (previousAttempt) {
    if (previousAttempt.publicKey !== input.successorPublicKey)
      throw rotationConflict("The rotation attempt belongs to a different key");
    if (previousAttempt.expiresAt && previousAttempt.expiresAt <= now)
      throw rotationExpired();
    if (previousAttempt.state !== "pending")
      throw rotationConflict("The rotation attempt is no longer pending");
    return pendingReply(previousAttempt);
  }
  const pending = existing.find((row) => row.state === "pending");
  if (pending) {
    if (!pending.expiresAt || pending.expiresAt > now)
      throw rotationConflict("A different rotation is still pending");
    await tx
      .update(executionHostCredentials)
      .set({ state: "revoked", revokedAt: now })
      .where(eq(executionHostCredentials.id, pending.id));
  }
  const [latest] = await tx
    .select({ generation: executionHostCredentials.generation })
    .from(executionHostCredentials)
    .where(eq(executionHostCredentials.hostId, scope.hostId))
    .orderBy(desc(executionHostCredentials.generation))
    .limit(1);
  if (!latest || latest.generation >= MAX_CREDENTIAL_GENERATION)
    throw rotationConflict("No successor generation is available");
  const [credential] = await tx
    .insert(executionHostCredentials)
    .values({
      id: randomUUID(),
      hostId: scope.hostId,
      generation: latest.generation + 1n,
      publicKey: input.successorPublicKey,
      keyFingerprint: successor.keyFingerprint,
      rotationAttempt: input.attemptId,
      state: "pending",
      createdAt: now,
      expiresAt: new Date(now.getTime() + pendingTtlMs),
    })
    .returning();
  if (!credential)
    throw new Error("Postgres did not return the pending credential");
  return pendingReply(credential);
}

export async function rotateCredential(
  db: Db,
  scope: MachineCredentialScope,
  input: Rotation,
): Promise<RotationReply> {
  try {
    return await db.transaction(async (tx) => {
      const { host, credential, now } = await proveMachineCredential(
        tx,
        scope,
        {
          ...input,
          action: actions[input.kind],
          payloadWitness:
            input.kind === "begin" ? input.successorPublicKey : "",
        },
      );
      if (input.kind === "begin") {
        if (credential.state !== "active") throw invalidCredential();
        return beginRotation(tx, scope, input, now);
      }
      if (credential.rotationAttempt !== input.attemptId)
        throw rotationConflict("This key does not own the rotation attempt");
      if (credential.state === "active")
        return { kind: "active", credential: scope };
      if (!credential.expiresAt || credential.expiresAt <= now)
        throw rotationExpired();
      if (input.kind === "recover") return pendingReply(credential);

      const previous = await tx
        .update(executionHostCredentials)
        .set({ state: "revoked", revokedAt: now })
        .where(
          and(
            eq(executionHostCredentials.hostId, scope.hostId),
            eq(executionHostCredentials.state, "active"),
          ),
        )
        .returning({ id: executionHostCredentials.id });
      if (previous.length !== 1)
        throw new Error(
          "A pending credential must have one active predecessor",
        );
      await tx
        .update(executionHostCredentials)
        .set({ state: "active", expiresAt: null })
        .where(eq(executionHostCredentials.id, scope.credentialId));
      const revision = host.revision + 1n;
      await tx
        .update(executionHostEnrollments)
        .set({ revision })
        .where(eq(executionHostEnrollments.hostId, scope.hostId));
      await fenceHostDelivery(
        tx,
        scope.hostId,
        revision,
        now,
        "credential_rotated",
      );
      await declareStageDHostRegistryWriter(tx);
      await tx
        .update(executionHosts)
        .set({
          capabilities: stripStaleCapabilityEvidenceSql(),
          updatedAt: now,
        })
        .where(eq(executionHosts.id, scope.hostId));
      return { kind: "active", credential: scope };
    });
  } catch (error) {
    if (isUniqueViolation(error))
      throw rotationConflict("The successor key or generation already exists");
    throw error;
  }
}
