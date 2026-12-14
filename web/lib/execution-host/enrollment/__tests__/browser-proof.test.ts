import { verify } from "node:crypto";

import { expect, it } from "vitest";

import * as proofs from "../../../../../runtime/execution-host-enrollment";

it("UT-HBA-03 verifies the browser proof vector and preserves the existing proof domains", () => {
  const fields = {
    action: "browserStatus",
    instanceId: "00000000-0000-4000-8000-000000000002",
    instanceOrigin: "https://example.test",
    challengeId: "00000000-0000-4000-8000-000000000003",
    nonce: "synthetic-challenge-nonce",
    attemptId: "00000000-0000-4000-8000-000000000004",
    hostKey: "fixture-host",
    storeId: "fixture-store",
    publicKey: "MCowBQYDK2VwAyEAEfLngHVHG0wiA-Kr92Xm559aRukmmUgtmWKJaZRBl8c",
    displayDigest:
      "d508596a7f26f204a772d06b49058ddffe942b090b3ba76918c327e4d4c2436b",
    actionPayloadDigest:
      "80da7a059ce6173d6b884aa2c71b35152dd14ad064a95d06f84a116ebe677d74",
  } as const;
  const signature = Buffer.from(
    "QemVCpY6XIrzX8tle1l_YnGR1fB1H-Auf3nYZEthxYVgv-vQewV0k88zrVKDyYc_SZm1geahe1Q9tggFyfugAA",
    "base64url",
  );
  const key = proofs.decodeMachinePublicKey(fields.publicKey)?.key;

  if (!key) throw new Error("The documented proof has an invalid public key");
  expect(
    verify(null, proofs.browserAuthorizationProofBytes(fields), key, signature),
  ).toBe(true);

  const changed: (keyof typeof fields)[] = [
    "instanceId",
    "instanceOrigin",
    "challengeId",
    "nonce",
    "attemptId",
    "hostKey",
    "storeId",
    "publicKey",
    "displayDigest",
    "actionPayloadDigest",
  ];

  for (const property of changed) {
    expect(
      verify(
        null,
        proofs.browserAuthorizationProofBytes({
          ...fields,
          [property]: "different",
        }),
        key,
        signature,
      ),
    ).toBe(false);
  }
  expect(
    verify(
      null,
      proofs.browserAuthorizationProofBytes({
        ...fields,
        action: "browserCancel",
      }),
      key,
      signature,
    ),
  ).toBe(false);
  const { action: _, ...common } = fields;
  const legacy = proofs.enrollmentProofBytes({
    ...common,
    invitationDigest: "invitation-digest",
  });

  expect(JSON.parse(legacy.toString())).toEqual([
    "maister-execution-host-proof-v1",
    "enroll",
    "POST",
    "/api/execution-host/v1/enroll",
    fields.instanceId,
    fields.instanceOrigin,
    fields.challengeId,
    fields.nonce,
    fields.attemptId,
    fields.hostKey,
    fields.storeId,
    "invitation-digest",
    fields.publicKey,
  ]);
  const machine = proofs.machineCredentialProofBytes(
    {
      instanceId: fields.instanceId,
      hostId: "host",
      credentialId: "credential",
      credentialGeneration: "2",
    },
    { ...common, action: "authenticate", payloadWitness: "machine-payload" },
  );

  expect(JSON.parse(machine.toString())).toEqual([
    "maister-execution-host-proof-v1",
    "authenticate",
    "POST",
    "/api/execution-host/v1/sessions",
    fields.instanceId,
    fields.instanceOrigin,
    fields.challengeId,
    fields.nonce,
    fields.attemptId,
    "host",
    "credential",
    "2",
    "machine-payload",
  ]);
});
