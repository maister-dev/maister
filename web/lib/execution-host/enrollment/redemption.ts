import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { BrowserAuthorizationAction, BrowserAuthorizationProofScope } from "../../../../runtime/execution-host-enrollment";

import { randomBytes, randomUUID, timingSafeEqual, verify } from "node:crypto";

import { and, eq, inArray, lte, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { readDirectHostConversion } from "../../../../runtime/execution-host-conversion";
import {
  decodeMachinePublicKey,
  browserAuthorizationActions,
  browserAuthorizationPayloadDigest,
  browserAuthorizationProofBytes,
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
  users,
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
import { chargeHostAuthorizationBudget } from "./browser-limits";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
const log = pino({ name: "execution-host-redemption" });
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
const challengeLifetimeMs = 60_000;
const maxOutstandingChallenges = 1_024;

export const enrollmentChallengeInput = z.strictObject({
  instanceId: identifier,
  action: z.enum(["enroll", "recoverEnrollment", ...machineProofActions, ...browserAuthorizationActions]),
  attemptId: identifier,
});

export const enrollmentProofFields = {
  instanceId: identifier,
  challengeId: identifier,
  attemptId: identifier,
  hostKey: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/u),
  storeId: identifier,
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{59}$/u),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
};
export const enrollmentProofInput = z.strictObject({
  ...enrollmentProofFields,
  invitation: z.string().min(1).max(512),
});
export const enrollmentRecoveryInput = z.strictObject({
  ...enrollmentProofFields,
  invitationDigest: z.string().regex(/^[a-f0-9]{64}$/u),
});

type Proof = z.infer<typeof enrollmentProofInput>;
type EnrollmentProof = z.infer<z.ZodObject<typeof enrollmentProofFields>>;
type RecoveryProof = z.infer<typeof enrollmentRecoveryInput>;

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
  return instance;
}

export async function issueEnrollmentChallenge(
  db: Db,
  input: z.infer<typeof enrollmentChallengeInput>,
) {
  const origin = configuredOrigin();
  const browserIntake = input.action === "browserBegin" || input.action === "browserBind";
  const browserRecovery = input.action === "browserStatus" || input.action === "browserComplete" || input.action === "browserCancel";
  const browser = browserIntake || browserRecovery;
  // No raw forwarded address is trusted by this boundary.
  await chargeHostAuthorizationBudget(db,
    browserIntake ? "browserChallenge" : browserRecovery ? "browserRecoveryChallenge" : "legacyChallenge",
    "shared");
  return db.transaction(async (tx) => {
    // Serialize the global capacity check across Web processes.
    const instance = await lockInstance(tx, input.instanceId, origin);
    if (browserIntake && !instance.personalRegistrationEnabled) {
      throw new EnrollmentProblem(403, "personal_registration_disabled", "Personal host registration is unavailable");
    }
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
      .select({
        total: sql<number>`count(*)::int`,
        browser: sql<number>`(count(*) FILTER (WHERE ${inArray(executionHostChallenges.action, browserAuthorizationActions)}))::int`,
        intake: sql<number>`(count(*) FILTER (WHERE ${inArray(executionHostChallenges.action, ["browserBegin", "browserBind"])}))::int`,
      })
      .from(executionHostChallenges);
    if (!pending || pending.total >= maxOutstandingChallenges ||
        (browser && pending.browser >= 128) || (browserIntake && pending.intake >= 96))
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

function decodeProofKey(input: Pick<EnrollmentProof, "publicKey" | "signature">) {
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

export async function readActiveEnrollmentReceipt(
  tx: Transaction,
  input: Pick<EnrollmentProof, "instanceId" | "hostKey" | "storeId" | "publicKey">,
  redeemedHostId: string,
  redeemedCredentialId: string,
  ownerId?: string | null,
) {
  const [owner] = ownerId
    ? await tx.select({ status: users.accountStatus }).from(users).where(eq(users.id, ownerId)).for("share")
    : [];
  // Revocation and rotation update the enrollment before its credentials.
  // Separate lock queries preserve that order independently of the join plan.
  const [binding] = await tx
    .select({
      hostId: executionHosts.id,
      hostKey: executionHosts.hostKey,
      instanceId: executionHostEnrollments.instanceId,
      storeId: executionHostEnrollments.storeId,
      ownerUserId: executionHostEnrollments.ownerUserId,
      revokedAt: executionHostEnrollments.credentialRevokedAt,
    })
    .from(executionHostEnrollments)
    .innerJoin(
      executionHosts,
      eq(executionHostEnrollments.hostId, executionHosts.id),
    )
    .where(eq(executionHostEnrollments.hostId, redeemedHostId))
    .for("share", { of: executionHostEnrollments });

  if (
    !binding ||
    binding.hostKey !== input.hostKey ||
    binding.storeId !== input.storeId ||
    binding.instanceId !== input.instanceId ||
    (ownerId !== undefined && binding.ownerUserId !== ownerId)
  )
    throw identityConflict();
  const [credential] = await tx
    .select({
      id: executionHostCredentials.id,
      publicKey: executionHostCredentials.publicKey,
      generation: executionHostCredentials.generation,
      state: executionHostCredentials.state,
    })
    .from(executionHostCredentials)
    .where(and(eq(executionHostCredentials.hostId, binding.hostId), eq(executionHostCredentials.id, redeemedCredentialId)))
    .for("share");

  if (!credential || credential.publicKey !== input.publicKey) throw identityConflict();
  if (ownerId && owner?.status !== "active")
    throw new EnrollmentProblem(403, "host_owner_inactive", "The personal host owner must have an active account");
  if (binding.revokedAt || credential.state !== "active")
    throw new EnrollmentProblem(
      403,
      "credential_revoked",
      "The original enrollment credential is no longer active",
    );
  return {
    instanceId: binding.instanceId,
    hostId: binding.hostId,
    credentialId: credential.id,
    credentialGeneration: credential.generation.toString(),
  };
}

async function lockSignedChallenge(
  tx: Transaction,
  input: Pick<EnrollmentProof, "instanceId" | "challengeId" | "attemptId">,
  action: z.infer<typeof enrollmentChallengeInput>["action"],
  matchesSignature: (nonce: string) => boolean,
) {
  const [challenge] = await tx.select().from(executionHostChallenges).where(and(
    eq(executionHostChallenges.id, input.challengeId),
    eq(executionHostChallenges.instanceId, input.instanceId),
    eq(executionHostChallenges.attemptId, input.attemptId),
    eq(executionHostChallenges.action, action),
  )).for("update");
  if (!challenge || !matchesSignature(challenge.nonce))
    throw invalidProof();
  return challenge;
}

function unconsumedInvitationProblem(invite: typeof executionHostInvitations.$inferSelect, now: Date): EnrollmentProblem | null {
  if (invite.revokedAt || invite.expiresAt <= now)
    return new EnrollmentProblem(403, invite.revokedAt ? "invitation_cancelled" : "invitation_expired",
      "Ask an administrator for a new invitation");
  return null;
}

function assertConversionIdentity(invite: typeof executionHostInvitations.$inferSelect, input: EnrollmentProof) {
  const conversion = readDirectHostConversion(invite.directConversion);
  if (invite.directConversion && (!conversion || conversion.publicKey !== input.publicKey ||
    conversion.hostKey !== input.hostKey || conversion.storeId !== input.storeId))
    throw identityConflict();
  return conversion;
}

function committedReceipt(invite: typeof executionHostInvitations.$inferSelect, attemptId: string) {
  if (!invite.attemptId || !invite.redeemedHostId || !invite.redeemedCredentialId) throw identityConflict();
  if (invite.attemptId !== attemptId)
    throw new EnrollmentProblem(409, "invitation_already_used", "Ask an administrator for a new invitation");
  return { hostId: invite.redeemedHostId, credentialId: invite.redeemedCredentialId };
}

/** Commit a verified challenge exactly once, even when the signed operation is refused. */
async function consumeVerifiedProof<T>(
  db: Db,
  input: Pick<EnrollmentProof, "instanceId" | "challengeId" | "attemptId">,
  match: Readonly<{
    action: z.infer<typeof enrollmentChallengeInput>["action"];
    origin: string;
    matchesSignature: (nonce: string) => boolean;
  }>,
  execute: (tx: Transaction, expiresAt: Date, instance: typeof executionHostInstances.$inferSelect) => Promise<T>,
): Promise<T> {
  const outcome = await db.transaction(async (tx) => {
    const instance = await lockInstance(tx, input.instanceId, match.origin);
    const challenge = await lockSignedChallenge(tx, input, match.action, match.matchesSignature);
    await tx.delete(executionHostChallenges).where(eq(executionHostChallenges.id, challenge.id));
    try {
      // The savepoint rolls back any partial identity writes without restoring the challenge.
      return { value: await tx.transaction((operation) => execute(operation, challenge.expiresAt, instance)) };
    } catch (error) {
      if (error instanceof EnrollmentProblem || (isMaisterError(error) && error.code === "UNAUTHORIZED"))
        return { problem: error };
      if (isUniqueViolation(error)) return { problem: identityConflict() };
      throw error;
    }
  });
  if ("problem" in outcome) throw outcome.problem;
  return outcome.value;
}

function consumeEnrollmentProof<T>(
  db: Db,
  input: EnrollmentProof,
  proof: Readonly<{
    action: "enroll" | "recoverEnrollment";
    instanceOrigin: string;
    invitationDigest: string;
    signing: ReturnType<typeof decodeProofKey>;
  }>,
  execute: (tx: Transaction, expiresAt: Date) => Promise<T>,
): Promise<T> {
  return consumeVerifiedProof(db, input, {
    action: proof.action,
    origin: proof.instanceOrigin,
    matchesSignature: (nonce) => verify(null, enrollmentProofBytes({
      ...input, action: proof.action, instanceOrigin: proof.instanceOrigin, invitationDigest: proof.invitationDigest, nonce,
    }), proof.signing.key, proof.signing.signature),
  }, execute);
}

type BrowserProof = Omit<BrowserAuthorizationProofScope, "instanceOrigin" | "nonce"> & { signature: string };
type BrowserProofContext = Readonly<{
  now: Date;
  challengeExpiresAt: Date;
  instance: typeof executionHostInstances.$inferSelect;
  keyFingerprint: string;
}>;

export function consumeBrowserAuthorizationProof<T>(
  db: Db,
  input: BrowserProof,
  operation: Readonly<{ action: BrowserAuthorizationAction; payload: Readonly<Record<string, unknown>> }>,
  execute: (tx: Transaction, context: BrowserProofContext) => Promise<T>,
): Promise<T> {
  const origin = configuredOrigin();
  const signing = decodeProofKey(input);
  const digest = browserAuthorizationPayloadDigest(operation.payload);
  return consumeVerifiedProof(db, input, {
    action: operation.action,
    origin,
    matchesSignature: (nonce) => verify(null, browserAuthorizationProofBytes({
      ...input, action: operation.action, instanceOrigin: origin, actionPayloadDigest: digest, nonce,
    }), signing.key, signing.signature),
  }, async (tx, expiresAt, instance) => {
    const now = await databaseNow(tx);
    if (expiresAt <= now) throw invalidProof();
    return execute(tx, { now, challengeExpiresAt: expiresAt, instance, keyFingerprint: signing.keyFingerprint });
  });
}

type RegistrationInput = Pick<EnrollmentProof, "instanceId" | "hostKey" | "storeId" | "publicKey"> & Readonly<{
  ownerUserId: string | null;
  displayName: string;
  keyFingerprint: string;
  now: Date;
}>;

export async function writeOutboundEnrollment(
  tx: Transaction,
  input: RegistrationInput,
  previous: Awaited<ReturnType<typeof lockConvertibleDirectHost>> | null = null,
) {
  await declareStageDHostRegistryWriter(tx);
  const hostId = previous?.host.id ?? randomUUID();
  const credentialId = randomUUID();
  const outbound = {
    kind: "outbound",
    displayName: input.displayName,
    transport: { kind: "outbound" },
    readiness: "unknown",
  } as const;
  if (previous) {
    await tx.update(executionHosts).set({ ...outbound, capabilities: {}, updatedAt: input.now })
      .where(eq(executionHosts.id, hostId));
    await tx.update(executionEventStreams).set({ claimOwner: null, claimExpiresAt: null })
      .where(eq(executionEventStreams.id, previous.stream.id));
  } else {
    await tx.insert(executionHosts).values({ ...outbound, id: hostId, hostKey: input.hostKey });
  }
  await tx.insert(executionHostEnrollments).values({
    hostId,
    instanceId: input.instanceId,
    ownerUserId: input.ownerUserId,
    storeId: input.storeId,
    ...(previous ? { drainRequestedAt: input.now, slotCeiling: previous.slotCeiling } : {}),
  });
  await tx.insert(executionHostCredentials).values({
    id: credentialId,
    hostId,
    generation: 1n,
    publicKey: input.publicKey,
    keyFingerprint: input.keyFingerprint,
    state: "active",
  });
  return { instanceId: input.instanceId, hostId, credentialId, credentialGeneration: "1" };
}

export async function recoverCommittedEnrollment(db: Db, input: RecoveryProof) {
  const instanceOrigin = configuredOrigin();
  const signing = decodeProofKey(input);
  const credential = await consumeEnrollmentProof(db, input, {
    action: "recoverEnrollment", instanceOrigin, invitationDigest: input.invitationDigest, signing,
  }, async (tx, expiresAt) => {
    const [invite] = await tx.select().from(executionHostInvitations).where(and(
      eq(executionHostInvitations.instanceId, input.instanceId),
      eq(executionHostInvitations.secretDigest, input.invitationDigest),
    )).for("update");
    const now = await databaseNow(tx);
    if (expiresAt <= now) throw invalidProof();
    if (!invite) throw identityConflict();
    if (!invite.consumedAt) {
      assertConversionIdentity(invite, input);
      throw unconsumedInvitationProblem(invite, now) ??
        new EnrollmentProblem(409, "enrollment_pending_redemption", "Continue with the original invitation");
    }
    const receipt = committedReceipt(invite, input.attemptId);
    return readActiveEnrollmentReceipt(tx, input, receipt.hostId, receipt.credentialId, invite.ownerUserId);
  });
  log.info({ hostId: credential.hostId, credentialId: credential.credentialId },
    "execution host recovered committed enrollment receipt");
  return credential;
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
  const signing = decodeProofKey(input);

  const result = await consumeEnrollmentProof(db, input,
    { action: "enroll", instanceOrigin, invitationDigest: token.digest, signing },
    async (tx, expiresAt) => {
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
        throw new EnrollmentProblem(403, "invitation_invalid", "Paste the complete invitation for this instance");
      await lockInvitationPrincipals(
        tx,
        invite.issuedByUserId,
        invite.ownerUserId,
      );
      const now = await databaseNow(tx);
      if (expiresAt <= now) throw invalidProof();
      const unused = !invite.consumedAt && unconsumedInvitationProblem(invite, now);
      if (unused) throw unused;

      if (invite.consumedAt) {
        const receipt = committedReceipt(invite, input.attemptId);
        return {
          created: false,
          body: await readActiveEnrollmentReceipt(
            tx,
            input,
            receipt.hostId,
            receipt.credentialId,
          ),
        };
      }

      if (upgradeMaintenanceEngaged())
        throw new EnrollmentProblem(503, "upgrade_maintenance_fence", "Enrollment is paused during the Web upgrade");
      const conversion = assertConversionIdentity(invite, input);
      const previous = conversion ? await lockConvertibleDirectHost(tx, conversion).catch((error: unknown) => {
        if (isMaisterError(error) && error.code === "PRECONDITION" && typeof error.details?.reason === "string")
          throw new EnrollmentProblem(409, error.details.reason, error.message);
        throw error;
      }) : null;
      const credential = await writeOutboundEnrollment(tx, {
        ...input,
        displayName: invite.label,
        ownerUserId: invite.ownerUserId,
        keyFingerprint: signing.keyFingerprint,
        now,
      }, previous);
      await tx
        .update(executionHostInvitations)
        .set({
          consumedAt: now,
          attemptId: input.attemptId,
          redeemedHostId: credential.hostId,
          redeemedCredentialId: credential.credentialId,
          revision: invite.revision + 1,
        })
        .where(eq(executionHostInvitations.id, invite.id));
      return {
        created: true,
        body: credential,
      };
    },
  );

  log.info(
    {
      inviteId: token.inviteId,
      hostId: result.body.hostId,
      created: result.created,
    },
    "execution host enrollment proven",
  );
  return result;
}
