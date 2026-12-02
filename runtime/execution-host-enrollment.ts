import { createHash } from "node:crypto";

const inviteTokenPattern =
  /^eh1\.([0-9a-f-]{36})\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/u;

export function parseEnrollmentInvitation(invitation: string):
  | {
      instanceId: string;
      inviteId: string;
      digest: string;
    }
  | undefined {
  const match = inviteTokenPattern.exec(invitation);
  if (!match) return undefined;
  return {
    instanceId: match[1],
    inviteId: match[2],
    digest: createHash("sha256").update(invitation).digest("hex"),
  };
}

export function enrollmentProofBytes(
  input: Readonly<{
    instanceId: string;
    instanceOrigin: string;
    challengeId: string;
    nonce: string;
    attemptId: string;
    hostKey: string;
    storeId: string;
    invitationDigest: string;
    publicKey: string;
  }>,
): Buffer {
  return Buffer.from(
    JSON.stringify([
      "maister-execution-host-proof-v1",
      "enroll",
      input.instanceId,
      input.instanceOrigin,
      input.challengeId,
      input.nonce,
      input.attemptId,
      input.hostKey,
      input.storeId,
      input.invitationDigest,
      input.publicKey,
    ]),
    "utf8",
  );
}
