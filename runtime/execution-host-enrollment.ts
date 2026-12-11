import { createHash, createPublicKey } from "node:crypto";

const inviteTokenPattern =
  /^eh1\.([0-9a-f-]{36})\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/u;

export const machineProofActions = [
  "authenticate",
  "beginRotation",
  "confirmRotation",
  "recoverRotation",
  "unpair",
] as const;
export type MachineProofAction = (typeof machineProofActions)[number];
const proofPaths: Readonly<Record<MachineProofAction, string>> = {
  authenticate: "/api/execution-host/v1/sessions",
  beginRotation: "/api/execution-host/v1/credentials/rotate",
  confirmRotation: "/api/execution-host/v1/credentials/rotate",
  recoverRotation: "/api/execution-host/v1/credentials/rotate",
  unpair: "/api/execution-host/v1/credentials/unpair",
};
export type MachineCredentialScope = Readonly<{
  instanceId: string;
  hostId: string;
  credentialId: string;
  credentialGeneration: string;
}>;

export function machineProofAuthorization(
  scope: MachineCredentialScope,
): string {
  return `Bearer ehp1.${scope.instanceId}.${scope.hostId}.${scope.credentialId}.${scope.credentialGeneration}`;
}

export function machineCredentialProofBytes(
  scope: MachineCredentialScope,
  proof: Readonly<{
    action: MachineProofAction;
    instanceOrigin: string;
    challengeId: string;
    nonce: string;
    attemptId: string;
    payloadWitness: string;
  }>,
): Buffer {
  return Buffer.from(
    JSON.stringify([
      "maister-execution-host-proof-v1",
      proof.action,
      "POST",
      proofPaths[proof.action],
      scope.instanceId,
      proof.instanceOrigin,
      proof.challengeId,
      proof.nonce,
      proof.attemptId,
      scope.hostId,
      scope.credentialId,
      scope.credentialGeneration,
      proof.payloadWitness,
    ]),
    "utf8",
  );
}

const ed25519SpkiPrefix = Buffer.from("302a300506032b6570032100", "hex");

export function decodeMachinePublicKey(publicKey: string) {
  const der = Buffer.from(publicKey, "base64url");
  if (
    der.length !== ed25519SpkiPrefix.length + 32 ||
    !der.subarray(0, ed25519SpkiPrefix.length).equals(ed25519SpkiPrefix) ||
    der.toString("base64url") !== publicKey
  )
    return undefined;
  return {
    key: createPublicKey({ key: der, format: "der", type: "spki" }),
    keyFingerprint: createHash("sha256").update(der).digest("hex"),
  };
}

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

const enrollmentProofPaths = {
  enroll: "/api/execution-host/v1/enroll",
  recoverEnrollment: "/api/execution-host/v1/enroll/recover",
} as const;
type EnrollmentAction = keyof typeof enrollmentProofPaths;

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
    action?: EnrollmentAction;
  }>,
): Buffer {
  const action = input.action ?? "enroll";
  return Buffer.from(
    JSON.stringify([
      "maister-execution-host-proof-v1",
      action,
      "POST",
      enrollmentProofPaths[action],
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
