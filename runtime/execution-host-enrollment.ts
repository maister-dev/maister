import { createHash, createPublicKey } from "node:crypto";

import { canonicalCommandJson } from "./command-json";
import { invitationIds } from "./enrollment-invitation.mjs";

export const machineProofActions = [
  "authenticate",
  "beginRotation",
  "confirmRotation",
  "recoverRotation",
  "unpair",
] as const;
export type MachineProofAction = (typeof machineProofActions)[number];

export const browserAuthorizationActions = [
  "browserBegin", "browserBind", "browserStatus", "browserComplete", "browserCancel",
] as const;

export type BrowserAuthorizationAction = (typeof browserAuthorizationActions)[number];

const browserAuthorizationProofPaths: Readonly<Record<BrowserAuthorizationAction, string>> = {
  browserBegin: "/api/execution-host/v1/browser/begin",
  browserBind: "/api/execution-host/v1/browser/bind",
  browserStatus: "/api/execution-host/v1/browser/status",
  browserComplete: "/api/execution-host/v1/browser/complete",
  browserCancel: "/api/execution-host/v1/browser/cancel",
};

export type BrowserAuthorizationProofScope = Readonly<{
  instanceId: string;
  instanceOrigin: string;
  challengeId: string;
  nonce: string;
  attemptId: string;
  hostKey: string;
  storeId: string;
  publicKey: string;
  displayDigest: string;
}>;

export function browserAuthorizationPayloadDigest(payload: Readonly<Record<string, unknown>>): string {
  return createHash("sha256").update(canonicalCommandJson(payload)).digest("hex");
}

export function browserAuthorizationProofBytes(
  input: BrowserAuthorizationProofScope & Readonly<{
    action: BrowserAuthorizationAction;
    actionPayloadDigest: string;
  }>,
): Buffer {
  return Buffer.from(JSON.stringify([
    "maister-execution-host-browser-proof-v1",
    input.action,
    "POST",
    browserAuthorizationProofPaths[input.action],
    input.instanceId,
    input.instanceOrigin,
    input.challengeId,
    input.nonce,
    input.attemptId,
    input.hostKey,
    input.storeId,
    input.publicKey,
    input.displayDigest,
    input.actionPayloadDigest,
  ]), "utf8");
}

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
  const match = invitationIds(invitation);
  if (!match) return undefined;
  return {
    ...match,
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
