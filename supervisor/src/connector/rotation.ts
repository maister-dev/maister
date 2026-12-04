import type { MachineCredentialScope } from "../../../runtime/execution-host-enrollment";
import type { ConnectorState, Enrollment } from "./state";

import {
  createPrivateKey,
  generateKeyPairSync,
  randomUUID,
  sign,
} from "node:crypto";

import { z } from "zod";

import {
  machineCredentialProofBytes,
  machineProofAuthorization,
} from "../../../runtime/execution-host-enrollment";

import {
  challengeShape,
  ConnectorRequestError,
  post,
  retryCredentialExchange,
  workloadIdentity,
} from "./enrollment";
import {
  credentialShape,
  pendingRotationShape,
  readConnectorState,
  saveConnectorState,
} from "./state";

type LocalRotation = NonNullable<ConnectorState["rotation"]>;
const activeShape = z.strictObject({
  kind: z.literal("active"),
  credential: credentialShape,
});
const rotationResponse = z.discriminatedUnion("kind", [
  pendingRotationShape,
  activeShape,
]);

function generateSuccessor(): LocalRotation {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    attemptId: randomUUID(),
    privateKey: privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64url"),
    publicKey: publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64url"),
  };
}

async function submitRotation(
  origin: string,
  scope: MachineCredentialScope,
  rotation: LocalRotation,
  proof: Readonly<{
    kind: "begin" | "confirm";
    privateKey: string;
  }>,
) {
  const { kind, privateKey } = proof;
  const { attemptId, publicKey } = rotation;
  const action = kind === "begin" ? "beginRotation" : "confirmRotation";
  const key = createPrivateKey({
    key: Buffer.from(privateKey, "base64url"),
    format: "der",
    type: "pkcs8",
  });
  return retryCredentialExchange(scope.instanceId, async () => {
    const challenge = challengeShape.parse(
      await post(origin, "challenge", {
        instanceId: scope.instanceId,
        attemptId,
        action,
      }),
    );
    if (challenge.instanceId !== scope.instanceId)
      throw new Error("Rotation challenge changed the instance identity");
    const witness = kind === "begin" ? publicKey : "";
    const bytes = machineCredentialProofBytes(scope, {
      action,
      instanceOrigin: origin,
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      attemptId,
      payloadWitness: witness,
    });
    const result = await post(
      origin,
      "credentials/rotate",
      {
        kind,
        attemptId,
        challengeId: challenge.challengeId,
        signature: sign(null, bytes, key).toString("base64url"),
        ...(kind === "begin" ? { successorPublicKey: publicKey } : {}),
      },
      machineProofAuthorization(scope),
    );
    const parsed = rotationResponse.safeParse(result);
    if (!parsed.success)
      throw new Error("Rotation returned an invalid credential receipt");
    return parsed.data;
  });
}

async function completeRotation(
  directory: string,
  state: ConnectorState,
  enrollment: Enrollment,
  predecessor: MachineCredentialScope,
  rotation: LocalRotation,
): Promise<MachineCredentialScope> {
  let pending = rotation.pending;
  if (!pending) {
    const prepared = await submitRotation(
      enrollment.origin,
      predecessor,
      rotation,
      {
        kind: "begin",
        privateKey: enrollment.privateKey,
      },
    );
    if (
      prepared.kind !== "pending" ||
      prepared.attemptId !== rotation.attemptId ||
      BigInt(prepared.credentialGeneration) <=
        BigInt(predecessor.credentialGeneration)
    )
      throw new Error("Rotation reply does not identify a pending successor");
    pending = prepared;
    await saveConnectorState(directory, {
      ...state,
      rotation: { ...rotation, pending },
    });
  }
  const scope: MachineCredentialScope = {
    instanceId: predecessor.instanceId,
    hostId: predecessor.hostId,
    credentialId: pending.credentialId,
    credentialGeneration: pending.credentialGeneration,
  };
  const finished = await submitRotation(enrollment.origin, scope, rotation, {
    kind: "confirm",
    privateKey: rotation.privateKey,
  });
  if (
    finished.kind !== "active" ||
    machineProofAuthorization(finished.credential) !==
      machineProofAuthorization(scope)
  )
    throw new Error("Rotation did not activate the original pending successor");
  const { rotation: _rotation, ...retained } = state;
  await saveConnectorState(directory, {
    ...retained,
    enrollment: {
      ...enrollment,
      privateKey: rotation.privateKey,
      publicKey: rotation.publicKey,
      credential: finished.credential,
    },
  });
  return finished.credential;
}

export async function rotateConnectorCredential(
  directory: string,
): Promise<MachineCredentialScope> {
  const state = await readConnectorState(directory);
  if (state.unpaired) throw new Error("This connector is unpaired");
  const enrollment = state.enrollment;
  const predecessor = enrollment?.credential;
  if (!enrollment || !predecessor)
    throw new Error("Enroll the connector before rotating its credential");
  const identity = await workloadIdentity();
  if (
    identity.hostKey !== enrollment.hostKey ||
    identity.storeId !== enrollment.storeId
  )
    throw new Error(
      "The installed workload store differs from the enrolled store",
    );
  const rotation = state.rotation ?? generateSuccessor();
  if (!state.rotation)
    await saveConnectorState(directory, { ...state, rotation });
  try {
    return await completeRotation(
      directory,
      state,
      enrollment,
      predecessor,
      rotation,
    );
  } catch (error) {
    if (
      !(error instanceof ConnectorRequestError) ||
      error.reason !== "rotation_expired"
    )
      throw error;
    // Web confirmed that the persisted successor never became active.
    const successor = generateSuccessor();
    await saveConnectorState(directory, { ...state, rotation: successor });
    return completeRotation(
      directory,
      state,
      enrollment,
      predecessor,
      successor,
    );
  }
}
