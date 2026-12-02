import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { MachineCredentialScope } from "../../../../runtime/execution-host-enrollment";

import { randomUUID, verify } from "node:crypto";

import { and, desc, eq, or } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  decodeMachinePublicKey,
  machineCredentialProofBytes,
} from "../../../../runtime/execution-host-enrollment";
import { isUniqueViolation } from "@/lib/db/pg-error";
import {
  executionHostChallenges,
  executionHostCredentials,
  executionHostEnrollments,
  executionHostInstances,
  users,
} from "@/lib/db/schema";

import { configuredOrigin, databaseNow } from "./invitations";
import { EnrollmentProblem } from "./redemption";
import { fenceHostDelivery } from "./revoke";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type StoredCredential = typeof executionHostCredentials.$inferSelect;
const log = pino({ name: "execution-host-rotation" });
const maxGeneration = 9_223_372_036_854_775_807n;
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

function invalidCredential(): EnrollmentProblem {
  return new EnrollmentProblem(
    401,
    "invalid_credential_proof",
    "Provide a fresh challenge signed by this host credential",
  );
}

export function credentialScope(header: string | null): MachineCredentialScope {
  const match =
    /^Bearer ehp1\.([A-Za-z0-9_-]{1,128})\.([A-Za-z0-9_-]{1,128})\.([A-Za-z0-9_-]{1,128})\.([1-9][0-9]{0,18})$/u.exec(
      header ?? "",
    );
  if (!match || BigInt(match[4]) > maxGeneration) throw invalidCredential();
  const [, instanceId, hostId, credentialId, credentialGeneration] = match;
  return { instanceId, hostId, credentialId, credentialGeneration };
}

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
  if (!latest || latest.generation >= maxGeneration)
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

async function lockRotationCredential(
  tx: Transaction,
  scope: MachineCredentialScope,
  instanceOrigin: string,
) {
  const [host] = await tx
    .select({
      revision: executionHostEnrollments.revision,
      revokedAt: executionHostEnrollments.credentialRevokedAt,
      ownerId: executionHostEnrollments.ownerUserId,
    })
    .from(executionHostEnrollments)
    .innerJoin(
      executionHostInstances,
      eq(
        executionHostEnrollments.instanceId,
        executionHostInstances.instanceId,
      ),
    )
    .where(
      and(
        eq(executionHostEnrollments.hostId, scope.hostId),
        eq(executionHostInstances.instanceId, scope.instanceId),
        eq(executionHostInstances.origin, instanceOrigin),
      ),
    )
    .for("update", { of: executionHostEnrollments });
  if (!host) throw invalidCredential();
  const [credential] = await tx
    .select()
    .from(executionHostCredentials)
    .where(
      and(
        eq(executionHostCredentials.hostId, scope.hostId),
        eq(executionHostCredentials.id, scope.credentialId),
        eq(
          executionHostCredentials.generation,
          BigInt(scope.credentialGeneration),
        ),
      ),
    );
  if (!credential) throw invalidCredential();
  return { host, credential };
}

export async function rotateCredential(
  db: Db,
  scope: MachineCredentialScope,
  input: Rotation,
): Promise<RotationReply> {
  const instanceOrigin = configuredOrigin();
  try {
    return await db.transaction(async (tx) => {
      const { host, credential } = await lockRotationCredential(
        tx,
        scope,
        instanceOrigin,
      );
      const action = actions[input.kind];
      const [challenge] = await tx
        .select()
        .from(executionHostChallenges)
        .where(
          and(
            eq(executionHostChallenges.id, input.challengeId),
            eq(executionHostChallenges.instanceId, scope.instanceId),
            eq(executionHostChallenges.action, action),
            eq(executionHostChallenges.attemptId, input.attemptId),
          ),
        )
        .for("update");
      if (!challenge) throw invalidCredential();
      const key = decodeMachinePublicKey(credential.publicKey);
      const signature = Buffer.from(input.signature, "base64url");
      const bytes = machineCredentialProofBytes(scope, {
        action,
        instanceOrigin,
        challengeId: challenge.id,
        nonce: challenge.nonce,
        attemptId: input.attemptId,
        payloadWitness: input.kind === "begin" ? input.successorPublicKey : "",
      });
      if (
        !key ||
        signature.toString("base64url") !== input.signature ||
        !verify(null, bytes, key.key, signature)
      )
        throw invalidCredential();
      if (host.revokedAt || credential.state === "revoked")
        throw new EnrollmentProblem(
          403,
          "credential_revoked",
          "This host credential has been revoked",
        );
      if (host.ownerId) {
        const [owner] = await tx
          .select({ accountStatus: users.accountStatus })
          .from(users)
          .where(eq(users.id, host.ownerId))
          .for("share");
        if (owner?.accountStatus !== "active")
          throw new EnrollmentProblem(
            403,
            "host_owner_inactive",
            "The personal host owner must have an active account",
          );
      }
      const now = await databaseNow(tx);
      if (challenge.expiresAt <= now) throw invalidCredential();
      await tx
        .delete(executionHostChallenges)
        .where(eq(executionHostChallenges.id, challenge.id));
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
      return { kind: "active", credential: scope };
    });
  } catch (error) {
    if (isUniqueViolation(error))
      throw rotationConflict("The successor key or generation already exists");
    throw error;
  }
}
