import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { createHash, randomBytes, randomUUID } from "node:crypto";

import { asc, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { readDirectHostConversion } from "../../../../runtime/execution-host-conversion";
import { parseConfiguredAuthOrigin } from "@/lib/auth/safe-redirect";
import { hasActiveGlobalRole } from "@/lib/authz";
import {
  executionHostInstances,
  executionHostInvitations,
  users,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import { lockConvertibleDirectHost } from "./direct-conversion";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

const log = pino({ name: "execution-host-invitations" });

export const inviteInput = z.strictObject({
  label: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[^\u0000-\u001f\u007f]+$/u),
  owner: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("instance") }),
    z.strictObject({
      kind: z.literal("personal"),
      userId: z.string().min(1).max(128),
    }),
  ]),
  ttlSeconds: z.number().int().min(60).max(900).default(300),
  directConversion: z.unknown().optional(),
}).refine(
  (input) => input.directConversion === undefined ||
    (input.owner.kind === "instance" && readDirectHostConversion(input.directConversion) !== null),
);

export function configuredOrigin(): string {
  const origin = parseConfiguredAuthOrigin();
  if (!origin || !origin.startsWith("https://") || new URL(origin).port) {
    throw new MaisterError(
      "CONFIG",
      "Set AUTH_URL to the public HTTPS origin on port 443 before enrolling execution hosts",
    );
  }
  return origin;
}

export async function lockInvitationPrincipals(
  tx: Transaction,
  actorId: string,
  ownerId: string | null,
): Promise<void> {
  // Lock the principal rows so a concurrent account change orders before or
  // after this write. Always acquire both locks in the same order.
  const principals = await tx
    .select({
      id: users.id,
      role: users.role,
      accountStatus: users.accountStatus,
      mustChangePassword: users.mustChangePassword,
      hasLocalPassword: sql<boolean>`${users.passwordHash} IS NOT NULL`,
    })
    .from(users)
    .where(
      inArray(
        users.id,
        ownerId && ownerId !== actorId ? [actorId, ownerId] : [actorId],
      ),
    )
    .orderBy(asc(users.id))
    .for("share");
  const actor = principals.find((row) => row.id === actorId);
  if (!actor || !hasActiveGlobalRole(actor, "admin"))
    throw new MaisterError(
      "UNAUTHORIZED",
      "Current instance administrator authority is required",
    );
  if (
    ownerId !== null &&
    !principals.some(
      (row) => row.id === ownerId && row.accountStatus === "active",
    )
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "The personal host owner must have an active account",
    );
}

export async function databaseNow(tx: Transaction): Promise<Date> {
  const {
    rows: [clock],
  } = await tx.execute<{ milliseconds: string }>(
    sql`SELECT floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint AS milliseconds`,
  );
  if (!clock)
    throw new Error("Postgres did not return an invitation timestamp");
  return new Date(Number(clock.milliseconds));
}

export async function issueInvitation(
  db: Db,
  actorId: string,
  input: z.infer<typeof inviteInput>,
) {
  assertUpgradeMaintenanceAllows("host_enrollment");
  const instanceOrigin = configuredOrigin();
  const ownerUserId =
    input.owner.kind === "personal" ? input.owner.userId : null;
  const issued = await db.transaction(async (tx) => {
    await lockInvitationPrincipals(tx, actorId, ownerUserId);
    await tx
      .insert(executionHostInstances)
      .values({
        id: "singleton",
        instanceId: randomUUID(),
        origin: instanceOrigin,
      })
      .onConflictDoNothing({ target: executionHostInstances.id });
    const [instance] = await tx
      .select()
      .from(executionHostInstances)
      .where(eq(executionHostInstances.id, "singleton"))
      .for("share");
    if (!instance || instance.origin !== instanceOrigin)
      throw new MaisterError(
        "CONFIG",
        "AUTH_URL differs from the execution host enrollment origin",
      );

    const conversion = readDirectHostConversion(input.directConversion);
    if (conversion) await lockConvertibleDirectHost(tx, conversion);
    const inviteId = randomUUID();
    const invitation = `eh1.${instance.instanceId}.${inviteId}.${randomBytes(32).toString("base64url")}`;
    const issuedAt = await databaseNow(tx);
    const expiresAt = new Date(issuedAt.getTime() + input.ttlSeconds * 1_000);
    const [stored] = await tx
      .insert(executionHostInvitations)
      .values({
        id: inviteId,
        instanceId: instance.instanceId,
        issuedByUserId: actorId,
        ownerUserId,
        label: input.label,
        secretDigest: createHash("sha256").update(invitation).digest("hex"),
        issuedAt,
        expiresAt,
        directConversion: conversion,
      })
      .returning({ revision: executionHostInvitations.revision });
    if (!stored)
      throw new Error("Postgres did not return the issued invitation revision");
    return {
      revision: stored.revision,
      body: { inviteId, invitation, instanceOrigin, expiresAt },
    };
  });
  log.info(
    {
      inviteId: issued.body.inviteId,
      actorId,
      ownerUserId,
      expiresAt: issued.body.expiresAt,
    },
    "execution host invitation issued",
  );
  return issued;
}

export async function cancelInvitation(
  db: Db,
  actorId: string,
  inviteId: string,
  expectedRevision: number,
): Promise<string> {
  const instanceOrigin = configuredOrigin();
  const { revision, changed } = await db.transaction(async (tx) => {
    await lockInvitationPrincipals(tx, actorId, null);
    const [invite] = await tx
      .select({
        revision: executionHostInvitations.revision,
        revokedAt: executionHostInvitations.revokedAt,
        consumedAt: executionHostInvitations.consumedAt,
        expiresAt: executionHostInvitations.expiresAt,
      })
      .from(executionHostInvitations)
      .innerJoin(
        executionHostInstances,
        eq(
          executionHostInvitations.instanceId,
          executionHostInstances.instanceId,
        ),
      )
      .where(
        sql`${executionHostInvitations.id} = ${inviteId} AND ${executionHostInstances.origin} = ${instanceOrigin}`,
      )
      .for("update", { of: executionHostInvitations });

    if (invite?.revokedAt && invite.revision === expectedRevision + 1)
      return { revision: invite.revision, changed: false };

    const now = await databaseNow(tx);
    if (
      !invite ||
      invite.revokedAt ||
      invite.consumedAt ||
      invite.expiresAt <= now ||
      invite.revision !== expectedRevision
    )
      throw new MaisterError(
        "CONFLICT",
        "The invitation changed or can no longer be cancelled",
        {
          details: {
            reason: "execution_host_invitation_unavailable",
            currentRevision: invite?.revision,
          },
        },
      );
    const revision = invite.revision + 1;
    await tx
      .update(executionHostInvitations)
      .set({ revokedAt: now, revision })
      .where(eq(executionHostInvitations.id, inviteId));
    return { revision, changed: true };
  });
  if (changed)
    log.info(
      { inviteId, actorId, revision },
      "execution host invitation cancelled",
    );
  return String(revision);
}
