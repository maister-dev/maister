import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { randomBytes, randomUUID, timingSafeEqual, verify } from "node:crypto";

import { and, count, eq, lte } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { readDirectHostConversion } from "../../../../runtime/execution-host-conversion";
import {
  decodeMachinePublicKey,
  enrollmentProofBytes,
  machineProofActions,
  parseEnrollmentInvitation,
} from "../../../../runtime/execution-host-enrollment";
import { isUniqueViolation } from "@/lib/db/pg-error";
import {
  executionHostChallenges,
  executionHostCredentials,
  executionHostEnrollments,
  executionHostInstances,
  executionHostInvitations,
  executionHosts,
  executionEventStreams,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { isMaisterError } from "@/lib/errors";
import { upgradeMaintenanceEngaged } from "@/lib/maintenance/upgrade-fence";

import {
  configuredOrigin,
  databaseNow,
  lockInvitationPrincipals,
} from "./invitations";
import { lockConvertibleDirectHost } from "./direct-conversion";
import { EnrollmentProblem } from "./problem";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
const log = pino({ name: "execution-host-redemption" });
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const challengeLifetimeMs = 60_000;
const maxOutstandingChallenges = 1_024;

export const enrollmentChallengeInput = z.strictObject({
  instanceId: identifier,
  action: z.enum(["enroll", ...machineProofActions]),
  attemptId: identifier,
});

export const enrollmentProofInput = z.strictObject({
  instanceId: identifier,
  challengeId: identifier,
  attemptId: identifier,
  hostKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u),
  storeId: identifier,
  invitation: z.string().min(1).max(512),
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{59}$/u),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
});

type Proof = z.infer<typeof enrollmentProofInput>;

async function lockInstance(
  tx: Transaction,
  instanceId: string,
  instanceOrigin: string,
) {
  const [instance] = await tx
    .select()
    .from(executionHostInstances)
    .where(
      and(
        eq(executionHostInstances.instanceId, instanceId),
        eq(executionHostInstances.origin, instanceOrigin),
      ),
    )
    .for("update");
  if (!instance)
    throw new EnrollmentProblem(
      403,
      "instance_mismatch",
      "This invitation belongs to a different MAIster instance",
    );
}

export async function issueEnrollmentChallenge(
  db: Db,
  input: z.infer<typeof enrollmentChallengeInput>,
) {
  const origin = configuredOrigin();
  return db.transaction(async (tx) => {
    // Serialize the global capacity check across Web processes.
    await lockInstance(tx, input.instanceId, origin);
    const now = await databaseNow(tx);
    await tx
      .delete(executionHostChallenges)
      .where(lte(executionHostChallenges.expiresAt, now));
    const scope = and(
      eq(executionHostChallenges.instanceId, input.instanceId),
      eq(executionHostChallenges.action, input.action),
      eq(executionHostChallenges.attemptId, input.attemptId),
    );
    await tx.delete(executionHostChallenges).where(scope);
    const [pending] = await tx
      .select({ total: count() })
      .from(executionHostChallenges);
    if (!pending || pending.total >= maxOutstandingChallenges)
      throw new EnrollmentProblem(
        429,
        "challenge_limit",
        "Enrollment is busy. Retry after the current challenges expire.",
      );

    const challengeId = randomUUID();
    const nonce = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + challengeLifetimeMs);
    await tx.insert(executionHostChallenges).values({
      id: challengeId,
      instanceId: input.instanceId,
      action: input.action,
      attemptId: input.attemptId,
      nonce,
      expiresAt,
    });
    return { instanceId: input.instanceId, challengeId, nonce, expiresAt };
  });
}

function invalidProof(): EnrollmentProblem {
  return new EnrollmentProblem(
    401,
    "invalid_enrollment_proof",
    "Use a fresh challenge and the original invitation and key",
  );
}

function identityConflict(): EnrollmentProblem {
  return new EnrollmentProblem(
    409,
    "enrollment_identity_conflict",
    "This invitation or host identity is already bound to a different enrollment",
  );
}

function decodeProofKey(input: Proof) {
  const publicKey = decodeMachinePublicKey(input.publicKey);
  const signature = Buffer.from(input.signature, "base64url");
  if (
    !publicKey ||
    signature.length !== 64 ||
    signature.toString("base64url") !== input.signature
  )
    throw invalidProof();
  return {
    ...publicKey,
    signature,
  };
}

async function recoverRedemption(
  tx: Transaction,
  input: Proof,
  redeemedHostId: string,
  redeemedCredentialId: string,
) {
  const [binding] = await tx
    .select({
      hostId: executionHosts.id,
      hostKey: executionHosts.hostKey,
      instanceId: executionHostEnrollments.instanceId,
      storeId: executionHostEnrollments.storeId,
      revokedAt: executionHostEnrollments.credentialRevokedAt,
      credentialId: executionHostCredentials.id,
      publicKey: executionHostCredentials.publicKey,
      generation: executionHostCredentials.generation,
      state: executionHostCredentials.state,
    })
    .from(executionHostCredentials)
    .innerJoin(
      executionHostEnrollments,
      eq(executionHostCredentials.hostId, executionHostEnrollments.hostId),
    )
    .innerJoin(
      executionHosts,
      eq(executionHostEnrollments.hostId, executionHosts.id),
    )
    .where(
      and(
        eq(executionHosts.id, redeemedHostId),
        eq(executionHostCredentials.id, redeemedCredentialId),
      ),
    )
    .for("share", { of: [executionHostCredentials, executionHostEnrollments] });

  if (
    !binding ||
    binding.hostKey !== input.hostKey ||
    binding.storeId !== input.storeId ||
    binding.instanceId !== input.instanceId ||
    binding.publicKey !== input.publicKey
  )
    throw identityConflict();
  if (binding.revokedAt || binding.state !== "active")
    throw new EnrollmentProblem(
      403,
      "credential_revoked",
      "The original enrollment credential is no longer active",
    );
  return {
    instanceId: binding.instanceId,
    hostId: binding.hostId,
    credentialId: binding.credentialId,
    credentialGeneration: binding.generation.toString(),
  };
}

export async function redeemInvitation(db: Db, input: Proof) {
  const instanceOrigin = configuredOrigin();
  const token = parseEnrollmentInvitation(input.invitation);
  if (!token) throw invalidProof();
  if (token.instanceId !== input.instanceId)
    throw new EnrollmentProblem(
      403,
      "instance_mismatch",
      "This invitation belongs to a different MAIster instance",
    );
  const { key, signature, keyFingerprint } = decodeProofKey(input);

  try {
    const result = await db.transaction(async (tx) => {
      await lockInstance(tx, input.instanceId, instanceOrigin);
      const [challenge] = await tx
        .select()
        .from(executionHostChallenges)
        .where(
          and(
            eq(executionHostChallenges.id, input.challengeId),
            eq(executionHostChallenges.instanceId, input.instanceId),
            eq(executionHostChallenges.attemptId, input.attemptId),
            eq(executionHostChallenges.action, "enroll"),
          ),
        )
        .for("update");
      if (
        !challenge ||
        !verify(
          null,
          enrollmentProofBytes({
            ...input,
            instanceOrigin,
            nonce: challenge.nonce,
            invitationDigest: token.digest,
          }),
          key,
          signature,
        )
      )
        throw invalidProof();

      const [invite] = await tx
        .select()
        .from(executionHostInvitations)
        .where(
          and(
            eq(executionHostInvitations.id, token.inviteId),
            eq(executionHostInvitations.instanceId, input.instanceId),
          ),
        )
        .for("update");
      if (
        !invite ||
        !timingSafeEqual(
          Buffer.from(invite.secretDigest, "hex"),
          Buffer.from(token.digest, "hex"),
        )
      )
        throw invalidProof();
      await lockInvitationPrincipals(
        tx,
        invite.issuedByUserId,
        invite.ownerUserId,
      );
      const now = await databaseNow(tx);
      if (challenge.expiresAt <= now) throw invalidProof();
      if (!invite.consumedAt && (invite.revokedAt || invite.expiresAt <= now))
        throw new EnrollmentProblem(
          403,
          invite.revokedAt ? "invitation_cancelled" : "invitation_expired",
          "Ask an administrator for a new invitation",
        );

      // Deleting the challenge and mutating the invitation must commit together.
      await tx
        .delete(executionHostChallenges)
        .where(eq(executionHostChallenges.id, challenge.id));
      if (invite.consumedAt) {
        if (
          invite.attemptId !== input.attemptId ||
          !invite.redeemedHostId ||
          !invite.redeemedCredentialId
        )
          throw identityConflict();
        return {
          created: false,
          body: await recoverRedemption(
            tx,
            input,
            invite.redeemedHostId,
            invite.redeemedCredentialId,
          ),
        };
      }

      if (upgradeMaintenanceEngaged())
        throw new EnrollmentProblem(503, "upgrade_maintenance_fence", "Enrollment is paused during the Web upgrade");
      const conversion = readDirectHostConversion(invite.directConversion);
      if (invite.directConversion && (!conversion || conversion.publicKey !== input.publicKey ||
        conversion.hostKey !== input.hostKey || conversion.storeId !== input.storeId))
        throw identityConflict();
      const previous = conversion ? await lockConvertibleDirectHost(tx, conversion).catch((error: unknown) => {
        if (isMaisterError(error) && error.code === "PRECONDITION" && typeof error.details?.reason === "string")
          throw new EnrollmentProblem(409, error.details.reason, error.message);
        throw error;
      }) : null;
      await declareStageDHostRegistryWriter(tx);
      const hostId = previous?.host.id ?? randomUUID();
      const credentialId = randomUUID();
      const outbound = { kind: "outbound", displayName: invite.label,
        transport: { kind: "outbound" }, readiness: "unknown" } as const;
      if (previous) {
        await tx.update(executionHosts).set({ ...outbound, capabilities: {}, updatedAt: now })
          .where(eq(executionHosts.id, hostId));
        await tx.update(executionEventStreams).set({ claimOwner: null, claimExpiresAt: null })
          .where(eq(executionEventStreams.id, previous.stream.id));
      } else await tx.insert(executionHosts).values({ ...outbound, id: hostId, hostKey: input.hostKey });
      await tx.insert(executionHostEnrollments).values({
        hostId,
        instanceId: input.instanceId,
        ownerUserId: invite.ownerUserId,
        storeId: input.storeId,
        ...(previous ? { drainRequestedAt: now, slotCeiling: previous.slotCeiling } : {}),
      });
      await tx.insert(executionHostCredentials).values({
        id: credentialId,
        hostId,
        generation: 1n,
        publicKey: input.publicKey,
        keyFingerprint,
        state: "active",
      });
      await tx
        .update(executionHostInvitations)
        .set({
          consumedAt: now,
          attemptId: input.attemptId,
          redeemedHostId: hostId,
          redeemedCredentialId: credentialId,
          revision: invite.revision + 1,
        })
        .where(eq(executionHostInvitations.id, invite.id));
      return {
        created: true,
        body: {
          instanceId: input.instanceId,
          hostId,
          credentialId,
          credentialGeneration: "1",
        },
      };
    });

    log.info(
      {
        inviteId: token.inviteId,
        hostId: result.body.hostId,
        created: result.created,
      },
      "execution host enrollment proven",
    );
    return result;
  } catch (error) {
    if (isUniqueViolation(error)) throw identityConflict();
    throw error;
  }
}
