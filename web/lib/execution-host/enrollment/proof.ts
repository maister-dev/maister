import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type {
  MachineCredentialScope,
  MachineProofAction,
} from "../../../../runtime/execution-host-enrollment";

import { verify } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import {
  decodeMachinePublicKey,
  machineCredentialProofBytes,
} from "../../../../runtime/execution-host-enrollment";
import {
  executionHostChallenges,
  executionHostCredentials,
  executionHostEnrollments,
  executionHostInstances,
  executionHosts,
  users,
} from "@/lib/db/schema";

import { configuredOrigin, databaseNow } from "./invitations";
import { EnrollmentProblem } from "./redemption";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
export const MAX_CREDENTIAL_GENERATION = 9_223_372_036_854_775_807n;
export const machineChallengeProofFields = {
  challengeId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  attemptId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
};

export class VerifiedHostRevocation extends EnrollmentProblem {
  constructor() {
    super(403, "credential_revoked", "This host has been revoked");
  }
}

export function invalidCredential(): EnrollmentProblem {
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
  if (!match || BigInt(match[4]) > MAX_CREDENTIAL_GENERATION)
    throw invalidCredential();
  const [, instanceId, hostId, credentialId, credentialGeneration] = match;
  return { instanceId, hostId, credentialId, credentialGeneration };
}

/** Keep authority and one-use challenge consumption in the caller's transaction. */
export async function proveMachineCredential(
  tx: Transaction,
  scope: MachineCredentialScope,
  proof: Readonly<{
    action: MachineProofAction;
    attemptId: string;
    challengeId: string;
    signature: string;
    payloadWitness: string;
  }>,
) {
  const instanceOrigin = configuredOrigin();
  const [host] = await tx
    .select({
      revision: executionHostEnrollments.revision,
      revokedAt: executionHostEnrollments.credentialRevokedAt,
      ownerId: executionHostEnrollments.ownerUserId,
      hostKey: executionHosts.hostKey,
      storeId: executionHostEnrollments.storeId,
    })
    .from(executionHostEnrollments)
    .innerJoin(
      executionHostInstances,
      eq(
        executionHostEnrollments.instanceId,
        executionHostInstances.instanceId,
      ),
    )
    .innerJoin(
      executionHosts,
      eq(executionHostEnrollments.hostId, executionHosts.id),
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
  const [challenge] = await tx
    .select()
    .from(executionHostChallenges)
    .where(
      and(
        eq(executionHostChallenges.id, proof.challengeId),
        eq(executionHostChallenges.instanceId, scope.instanceId),
        eq(executionHostChallenges.action, proof.action),
        eq(executionHostChallenges.attemptId, proof.attemptId),
      ),
    )
    .for("update");
  if (!challenge) throw invalidCredential();
  const key = decodeMachinePublicKey(credential.publicKey);
  const signature = Buffer.from(proof.signature, "base64url");
  const bytes = machineCredentialProofBytes(scope, {
    ...proof,
    instanceOrigin,
    nonce: challenge.nonce,
  });
  if (
    !key ||
    signature.length !== 64 ||
    signature.toString("base64url") !== proof.signature ||
    !verify(null, bytes, key.key, signature)
  )
    throw invalidCredential();
  const now = await databaseNow(tx);
  if (challenge.expiresAt <= now) throw invalidCredential();
  await tx
    .delete(executionHostChallenges)
    .where(eq(executionHostChallenges.id, challenge.id));
  if (host.revokedAt) throw new VerifiedHostRevocation();
  if (credential.state === "revoked")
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
  return { host, credential, now };
}
