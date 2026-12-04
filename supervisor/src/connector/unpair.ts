import type { MachineCredentialScope } from "../../../runtime/execution-host-enrollment";

import { createPrivateKey, randomUUID, sign } from "node:crypto";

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
} from "./enrollment";
import { readConnectorState, saveConnectorState } from "./state";

const acknowledgement = { kind: "unpaired" } as const;
const responseShape = z.strictObject({ kind: z.literal("unpaired") });

async function requestUnpair(
  origin: string,
  scope: MachineCredentialScope,
  privateKey: string,
) {
  const attemptId = randomUUID();
  const action = "unpair";
  const key = createPrivateKey({
    key: Buffer.from(privateKey, "base64url"),
    format: "der",
    type: "pkcs8",
  });
  await retryCredentialExchange(scope.instanceId, async () => {
    const challenge = challengeShape.safeParse(
      await post(origin, "challenge", {
        instanceId: scope.instanceId,
        attemptId,
        action,
      }),
    );
    if (!challenge.success || challenge.data.instanceId !== scope.instanceId)
      throw new Error(
        "Unpair challenge does not match the connected MAIster instance",
      );
    const { challengeId, nonce } = challenge.data;
    const signature = sign(
      null,
      machineCredentialProofBytes(scope, {
        action,
        instanceOrigin: origin,
        challengeId,
        nonce,
        attemptId,
        payloadWitness: "",
      }),
      key,
    ).toString("base64url");
    const response = responseShape.safeParse(
      await post(
        origin,
        "credentials/unpair",
        {
          attemptId,
          challengeId,
          signature,
        },
        machineProofAuthorization(scope),
      ),
    );
    if (!response.success)
      throw new Error("Unpair returned an invalid acknowledgement");
  });
}

export async function unpairConnector(
  directory: string,
): Promise<typeof acknowledgement> {
  const state = await readConnectorState(directory);
  if (state.unpaired) return acknowledgement;
  const enrollment = state.enrollment;
  const scope = enrollment?.credential;
  if (!scope || !enrollment)
    throw new Error("Enroll the connector before unpairing it");
  try {
    await requestUnpair(enrollment.origin, scope, enrollment.privateKey);
  } catch (error) {
    // A lost rotation confirmation can leave the successor active remotely.
    const successor = state.rotation?.pending;
    if (
      !successor ||
      !state.rotation ||
      !(error instanceof ConnectorRequestError) ||
      error.reason !== "credential_revoked"
    )
      throw error;
    await requestUnpair(
      enrollment.origin,
      {
        ...scope,
        credentialId: successor.credentialId,
        credentialGeneration: successor.credentialGeneration,
      },
      state.rotation.privateKey,
    );
  }
  const { enrollment: _enrollment, rotation: _rotation, ...retained } = state;
  await saveConnectorState(directory, {
    ...retained,
    unpaired: { origin: enrollment.origin, hostId: scope.hostId },
  });
  return acknowledgement;
}
