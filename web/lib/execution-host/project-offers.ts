import "server-only";

import type { Db } from "./db";

import { and, desc, eq, isNull } from "drizzle-orm";
import pino from "pino";

import {
  executionHostEnrollments,
  executionHostProjectGrants,
  executionHostProjectOffers,
  users,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError } from "@/lib/errors";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { databaseNow } from "./enrollment/invitations";

const log = pino({ name: "execution-host-project-offers" });
const maxRevision = 9_223_372_036_854_775_807n;
type Offer = typeof executionHostProjectOffers.$inferSelect;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type OwnedProjectHost = Readonly<{
  hostId: string;
  projectId: string;
  actorId: string;
  expectedRevision: bigint;
}>;
type OfferHost = Pick<
  typeof executionHostEnrollments.$inferSelect,
  "ownerUserId" | "credentialRevokedAt"
>;

function revisionConflict(): MaisterError {
  return new MaisterError(
    "CONFLICT",
    "Refresh the current host offer revision before changing it",
    {
      details: { reason: "offer_revision_mismatch" },
    },
  );
}

export function parseProjectHostOfferRevision(value: string | null): bigint {
  if (!value || !/^"(0|[1-9][0-9]{0,18})"$/u.test(value))
    throw revisionConflict();
  const revision = BigInt(value.slice(1, -1));
  if (revision > maxRevision) throw revisionConflict();
  return revision;
}

function ownedHostRequired(): MaisterError {
  return new MaisterError(
    "UNAUTHORIZED",
    "The personal execution host owner must authorize this offer",
    {
      details: { reason: "host_owner_required" },
    },
  );
}

async function withOwnedOffer(
  db: Db,
  input: OwnedProjectHost,
  update: (
    tx: Transaction,
    host: OfferHost,
    current: Offer | undefined,
  ) => Promise<bigint>,
): Promise<string> {
  const { hostId, projectId, actorId } = input;
  const revision = await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    const [actor] = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.id, actorId),
          eq(users.accountStatus, "active"),
          eq(users.mustChangePassword, false),
        ),
      )
      .for("share");
    if (!actor) throw ownedHostRequired();
    const [host] = await tx
      .select({
        ownerUserId: executionHostEnrollments.ownerUserId,
        credentialRevokedAt: executionHostEnrollments.credentialRevokedAt,
      })
      .from(executionHostEnrollments)
      .where(eq(executionHostEnrollments.hostId, hostId))
      .for("update");
    if (host?.ownerUserId !== actorId) throw ownedHostRequired();
    const [current] = await tx
      .select()
      .from(executionHostProjectOffers)
      .where(
        and(
          eq(executionHostProjectOffers.hostId, hostId),
          eq(executionHostProjectOffers.projectId, projectId),
        ),
      )
      .orderBy(desc(executionHostProjectOffers.revision))
      .limit(1);
    return update(tx, host, current);
  });
  return revision.toString();
}

function nextRevision(expected: bigint, current: bigint): bigint {
  if (expected !== current || current >= maxRevision) throw revisionConflict();
  return current + 1n;
}

export function offerPersonalHostToProject(
  db: Db,
  input: OwnedProjectHost,
): Promise<string> {
  const { hostId, projectId, actorId, expectedRevision } = input;
  return withOwnedOffer(db, input, async (tx, host, current) => {
    if (
      host.credentialRevokedAt ||
      !(await lockProjectWriteGrant(tx, projectId, actorId, ["readBoard"]))
    )
      throw new MaisterError(
        "UNAUTHORIZED",
        "An active host and project membership are required to share this host",
        {
          details: { reason: "host_offer_authority_required" },
        },
      );
    if (
      current &&
      current.withdrawnAt === null &&
      (expectedRevision === current.revision ||
        expectedRevision === current.revision - 1n)
    )
      return current.revision;
    const revision = nextRevision(expectedRevision, current?.revision ?? 0n);
    await declareStageDHostRegistryWriter(tx);
    await tx
      .insert(executionHostProjectOffers)
      .values({
        hostId,
        projectId,
        revision,
        offeredAt: await databaseNow(tx),
      });
    return revision;
  }).then((revision) => {
    log.info(
      { actorId, hostId, projectId, revision },
      "personal execution host offer confirmed",
    );
    return revision;
  });
}

export function withdrawPersonalHostOffer(
  db: Db,
  input: OwnedProjectHost,
): Promise<string> {
  const { hostId, projectId, actorId, expectedRevision } = input;
  return withOwnedOffer(db, input, async (tx, _host, current) => {
    if (!current && expectedRevision === 0n) return 0n;
    if (!current) throw revisionConflict();
    if (
      current.withdrawnAt !== null &&
      (expectedRevision === current.revision ||
        expectedRevision === current.revision - 1n)
    )
      return current.revision;
    const revision = nextRevision(expectedRevision, current.revision);
    const now = await databaseNow(tx);
    await declareStageDHostRegistryWriter(tx);
    await tx
      .update(executionHostProjectOffers)
      .set({ withdrawnAt: now })
      .where(
        and(
          eq(executionHostProjectOffers.hostId, hostId),
          eq(executionHostProjectOffers.projectId, projectId),
          eq(executionHostProjectOffers.revision, current.revision),
          isNull(executionHostProjectOffers.withdrawnAt),
        ),
      );
    await tx
      .insert(executionHostProjectOffers)
      .values({
        hostId,
        projectId,
        revision,
        offeredAt: now,
        withdrawnAt: now,
      });
    await tx
      .update(executionHostProjectGrants)
      .set({ revokedAt: now })
      .where(
        and(
          eq(executionHostProjectGrants.hostId, hostId),
          eq(executionHostProjectGrants.projectId, projectId),
          eq(executionHostProjectGrants.offerRevision, current.revision),
          isNull(executionHostProjectGrants.revokedAt),
        ),
      );
    return revision;
  }).then((revision) => {
    log.info(
      { actorId, hostId, projectId, revision },
      "personal execution host withdrawal confirmed",
    );
    return revision;
  });
}
