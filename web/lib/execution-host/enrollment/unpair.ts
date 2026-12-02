import "server-only";

import type { MachineCredentialScope } from "../../../../runtime/execution-host-enrollment";
import type { Db } from "@/lib/execution-host/db";

import pino from "pino";
import { z } from "zod";

import {
  machineChallengeProofFields,
  proveMachineCredential,
  VerifiedHostRevocation,
} from "./proof";
import { EnrollmentProblem } from "./redemption";
import { recordHostRevocation } from "./revoke";

export const unpairInput = z.strictObject(machineChallengeProofFields);
const log = pino({ name: "execution-host-unpair" });

export async function unpairHost(
  db: Db,
  scope: MachineCredentialScope,
  input: z.infer<typeof unpairInput>,
): Promise<{ kind: "unpaired" }> {
  const changed = await db.transaction(async (tx) => {
    try {
      const { host, credential, now } = await proveMachineCredential(
        tx,
        scope,
        {
          ...input,
          action: "unpair",
          payloadWitness: "",
        },
      );
      if (credential.state !== "active")
        throw new EnrollmentProblem(
          403,
          "credential_not_active",
          "Use the active credential to unpair",
        );
      await recordHostRevocation(tx, scope.hostId, host.revision, now);
      return true;
    } catch (error) {
      if (error instanceof VerifiedHostRevocation) return false;
      throw error;
    }
  });
  if (changed)
    log.info(
      { instanceId: scope.instanceId, hostId: scope.hostId },
      "execution host unpaired",
    );
  return { kind: "unpaired" };
}
