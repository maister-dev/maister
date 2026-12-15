import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { configuredBrowserAuthorizationKeys } from "./browser-crypto";
import {
  assertEnrollmentInstanceOrigin,
  configuredOrigin,
  ensureExecutionHostInstance,
} from "./instance";
import { databaseNow, lockInvitationPrincipals } from "./invitations";

import { executionHostInstances } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";

const log = pino({
  name: "personal-host-registration",
  level: process.env.LOG_LEVEL ?? "info",
});

export const personalRegistrationPolicyInput = z.strictObject({
  enabled: z.boolean(),
});

type Instance = Pick<
  typeof executionHostInstances.$inferSelect,
  | "instanceId"
  | "origin"
  | "personalRegistrationEnabled"
  | "personalRegistrationPolicyRevision"
  | "personalRegistrationUpdatedAt"
>;
type PersonalRegistrationPolicy = {
  enabled: boolean;
  policyRevision: string;
  instanceId: string | null;
  instanceOrigin: string | null;
  updatedAt: string | null;
};

function policyResponse(
  instance: Instance | undefined,
): PersonalRegistrationPolicy {
  return {
    enabled: instance?.personalRegistrationEnabled ?? false,
    policyRevision:
      instance?.personalRegistrationPolicyRevision.toString() ?? "1",
    instanceId: instance?.instanceId ?? null,
    instanceOrigin: instance?.origin ?? null,
    updatedAt: instance?.personalRegistrationUpdatedAt?.toISOString() ?? null,
  };
}

export function parsePersonalRegistrationRevision(
  header: string | null,
): bigint {
  const match = /^"([1-9][0-9]{0,18})"$/u.exec(header ?? "");

  if (!match || BigInt(match[1]) > 9_223_372_036_854_775_807n) {
    throw new MaisterError(
      "CONFIG",
      "A strong registration policy If-Match is required",
      { details: { reason: "invalid_request" } },
    );
  }

  return BigInt(match[1]);
}

export async function readPersonalRegistrationPolicy(
  db: Db,
): Promise<PersonalRegistrationPolicy> {
  const [instance] = await db
    .select()
    .from(executionHostInstances)
    .where(eq(executionHostInstances.id, "singleton"));

  return policyResponse(instance);
}

export async function setPersonalRegistrationPolicy(
  db: Db,
  input: { actorId: string; expectedRevision: bigint; enabled: boolean },
): Promise<PersonalRegistrationPolicy> {
  assertUpgradeMaintenanceAllows("host_enrollment");
  const origin = configuredOrigin();
  if (input.enabled) configuredBrowserAuthorizationKeys();

  const result = await db.transaction(async (tx) => {
    await ensureExecutionHostInstance(tx, origin);
    const [instance] = await tx
      .select()
      .from(executionHostInstances)
      .where(eq(executionHostInstances.id, "singleton"))
      .for("update");

    assertEnrollmentInstanceOrigin(instance, origin);
    await lockInvitationPrincipals(tx, input.actorId, null);

    if (
      instance.personalRegistrationPolicyRevision !== input.expectedRevision
    ) {
      throw new MaisterError(
        "CONFLICT",
        "Reload the registration policy before saving",
        {
          details: {
            reason: "policy_revision_mismatch",
            currentRevision:
              instance.personalRegistrationPolicyRevision.toString(),
          },
        },
      );
    }
    if (instance.personalRegistrationEnabled === input.enabled) {
      return { changed: false, policy: policyResponse(instance) };
    }
    const [updated] = await tx
      .update(executionHostInstances)
      .set({
        personalRegistrationEnabled: input.enabled,
        personalRegistrationPolicyRevision: input.expectedRevision + 1n,
        personalRegistrationUpdatedAt: await databaseNow(tx),
        personalRegistrationUpdatedByUserId: input.actorId,
      })
      .where(eq(executionHostInstances.id, "singleton"))
      .returning();

    if (!updated)
      throw new Error(
        "Postgres did not return the updated registration policy",
      );

    return { changed: true, policy: policyResponse(updated) };
  });

  if (result.changed) {
    log.info(
      {
        enabled: result.policy.enabled,
        policyRevision: result.policy.policyRevision,
      },
      "personal host registration policy updated",
    );
  }

  return result.policy;
}
