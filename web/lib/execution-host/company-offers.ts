import "server-only";

import type { Db } from "./db";

import { and, desc, eq, isNull } from "drizzle-orm";
import pino from "pino";

import {
  companies,
  companyGrants,
  executionHostCompanyGrants,
  executionHostCompanyOffers,
  executionHostEnrollments,
  users,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError } from "@/lib/errors";
import { databaseNow } from "./enrollment/invitations";

const log = pino({
  name: "company.host-grants",
  level: process.env.LOG_LEVEL ?? "info",
});
const maxRevision = 2_147_483_647n;

type OfferRow = typeof executionHostCompanyOffers.$inferSelect;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type CompanyHostOfferInput = Readonly<{
  hostId: string;
  companyId: string;
  actorId: string;
  expectedRevision: bigint;
}>;

export type CompanyHostOfferDto = Readonly<{
  hostId: string;
  companyId: string;
  revision: number;
  offeredAt: string;
  withdrawnAt: string | null;
}>;

function offerRevisionConflict(currentRevision?: bigint): MaisterError {
  return new MaisterError(
    "CONFLICT",
    "Refresh the current company host offer revision before changing it",
    {
      details: {
        reason: "offer_revision_mismatch",
        ...(currentRevision !== undefined
          ? { currentRevision: Number(currentRevision) }
          : {}),
      },
    },
  );
}

export function parseCompanyHostOfferRevision(value: string | null): bigint {
  if (!value || !/^"(0|[1-9][0-9]{0,9})"$/u.test(value))
    throw offerRevisionConflict();
  const revision = BigInt(value.slice(1, -1));
  if (revision > maxRevision) throw offerRevisionConflict();
  return revision;
}

function ownedHostRequired(): MaisterError {
  return new MaisterError(
    "UNAUTHORIZED",
    "The personal execution host owner must authorize this company offer",
    {
      details: { reason: "host_owner_required" },
    },
  );
}

function toDto(row: OfferRow): CompanyHostOfferDto {
  return {
    hostId: row.hostId,
    companyId: row.companyId,
    revision: Number(row.revision),
    offeredAt: row.offeredAt.toISOString(),
    withdrawnAt: row.withdrawnAt ? row.withdrawnAt.toISOString() : null,
  };
}

async function withOwnedCompanyOffer(
  db: Db,
  input: CompanyHostOfferInput,
  update: (
    tx: Transaction,
    actor: Readonly<{ id: string; role: string }>,
    host: Readonly<{
      ownerUserId: string | null;
      credentialRevokedAt: Date | null;
    }>,
    current: OfferRow | undefined,
  ) => Promise<CompanyHostOfferDto>,
): Promise<CompanyHostOfferDto> {
  const { hostId, companyId, actorId } = input;
  return db.transaction(async (tx) => {
    const { takeSchedulerLock } = await import("@/lib/scheduler");
    await takeSchedulerLock(tx);
    const [actor] = await tx
      .select({ id: users.id, role: users.role })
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
    if (host?.ownerUserId !== actorId) {
      log.warn(
        { actorId, hostId, companyId, reason: "host_owner_required" },
        "company host offer refused: actor is not personal host owner",
      );
      throw ownedHostRequired();
    }

    const [company] = await tx
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.id, companyId))
      .for("share");
    if (!company) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "An active host and company membership are required to share this host",
        { details: { reason: "host_offer_authority_required" } },
      );
    }

    const [current] = await tx
      .select()
      .from(executionHostCompanyOffers)
      .where(
        and(
          eq(executionHostCompanyOffers.hostId, hostId),
          eq(executionHostCompanyOffers.companyId, companyId),
        ),
      )
      .orderBy(desc(executionHostCompanyOffers.revision))
      .limit(1)
      .for("update");

    return update(tx, actor, host, current);
  });
}

function nextOfferRevision(expected: bigint, current: bigint): bigint {
  if (expected !== current || current >= maxRevision) {
    throw offerRevisionConflict(current);
  }
  return current + 1n;
}

export async function offerPersonalHostToCompany(
  db: Db,
  input: CompanyHostOfferInput,
): Promise<CompanyHostOfferDto> {
  const { hostId, companyId, actorId, expectedRevision } = input;
  const result = await withOwnedCompanyOffer(
    db,
    input,
    async (tx, actor, host, current) => {
      if (host.credentialRevokedAt) {
        throw new MaisterError(
          "UNAUTHORIZED",
          "An active personal host is required to offer it to a company",
          { details: { reason: "host_offer_authority_required" } },
        );
      }

      if (actor.role !== "admin") {
        const [grant] = await tx
          .select({ id: companyGrants.id })
          .from(companyGrants)
          .where(
            and(
              eq(companyGrants.companyId, companyId),
              eq(companyGrants.principalType, "user"),
              eq(companyGrants.principalId, actorId),
              isNull(companyGrants.revokedAt),
            ),
          )
          .limit(1)
          .for("share");
        if (!grant) {
          log.warn(
            {
              actorId,
              hostId,
              companyId,
              reason: "host_offer_authority_required",
            },
            "company host offer refused: actor lacks company membership",
          );
          throw new MaisterError(
            "UNAUTHORIZED",
            "An active host and company membership are required to share this host",
            { details: { reason: "host_offer_authority_required" } },
          );
        }
      }

      if (
        current &&
        current.withdrawnAt === null &&
        (expectedRevision === current.revision ||
          expectedRevision === current.revision - 1n)
      ) {
        return toDto(current);
      }

      const revision = nextOfferRevision(
        expectedRevision,
        current?.revision ?? 0n,
      );
      const now = await databaseNow(tx);
      await declareStageDHostRegistryWriter(tx);
      const [inserted] = await tx
        .insert(executionHostCompanyOffers)
        .values({
          hostId,
          companyId,
          revision,
          offeredByUserId: actorId,
          offeredAt: now,
        })
        .returning();
      return toDto(inserted!);
    },
  );
  log.info(
    {
      companyId,
      hostId,
      revision: result.revision,
      actorId,
      action: "offer_upserted",
    },
    "company host offer confirmed",
  );
  return result;
}

export async function withdrawPersonalHostCompanyOffer(
  db: Db,
  input: CompanyHostOfferInput,
): Promise<CompanyHostOfferDto> {
  const { hostId, companyId, actorId, expectedRevision } = input;
  const result = await withOwnedCompanyOffer(
    db,
    input,
    async (tx, _actor, _host, current) => {
      if (!current) {
        throw offerRevisionConflict(0n);
      }
      if (
        current.withdrawnAt !== null &&
        (expectedRevision === current.revision ||
          expectedRevision === current.revision - 1n)
      ) {
        return toDto(current);
      }
      const revision = nextOfferRevision(expectedRevision, current.revision);
      const now = await databaseNow(tx);
      await declareStageDHostRegistryWriter(tx);
      await tx
        .update(executionHostCompanyOffers)
        .set({ withdrawnAt: now })
        .where(
          and(
            eq(executionHostCompanyOffers.hostId, hostId),
            eq(executionHostCompanyOffers.companyId, companyId),
            eq(executionHostCompanyOffers.revision, current.revision),
            isNull(executionHostCompanyOffers.withdrawnAt),
          ),
        );
      const [withdrawn] = await tx
        .insert(executionHostCompanyOffers)
        .values({
          hostId,
          companyId,
          revision,
          offeredByUserId: actorId,
          offeredAt: now,
          withdrawnAt: now,
        })
        .returning();
      await tx
        .update(executionHostCompanyGrants)
        .set({ revokedAt: now, revokedByUserId: actorId })
        .where(
          and(
            eq(executionHostCompanyGrants.hostId, hostId),
            eq(executionHostCompanyGrants.companyId, companyId),
            eq(executionHostCompanyGrants.offerRevision, current.revision),
            isNull(executionHostCompanyGrants.revokedAt),
          ),
        );
      return toDto(withdrawn!);
    },
  );
  log.info(
    {
      companyId,
      hostId,
      revision: result.revision,
      actorId,
      action: "offer_withdrawn",
    },
    "company host offer withdrawal confirmed",
  );
  return result;
}
