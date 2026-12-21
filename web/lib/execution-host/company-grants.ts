import "server-only";

import type { Db } from "./db";
import type { SqlTransaction } from "@/lib/db/sql-types";

import { and, desc, eq, isNull } from "drizzle-orm";
import pino from "pino";

import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import { authorizeCompanyAdministrator } from "@/lib/company/grants";
import {
  companies,
  executionHostCompanyGrants,
  executionHostCompanyOffers,
  executionHostEnrollments,
  executionHosts,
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

type GrantRow = typeof executionHostCompanyGrants.$inferSelect;

export type CompanyHostGrantInput = Readonly<{
  hostId: string;
  companyId: string;
  actorId: string;
  expectedRevision: bigint;
}>;

export type CompanyHostGrantDto = Readonly<{
  hostId: string;
  companyId: string;
  revision: number;
  bindingDigest: string;
  appliedAt: string | null;
  revokedAt: string | null;
}>;

export function companyBindingDigest(args: Readonly<{
  hostId: string;
  companyId: string;
  offerRevision: string | null;
}>): string {
  return workspaceEvidenceDigest({
    kind: "company_binding.v1",
    hostId: args.hostId,
    companyId: args.companyId,
    offerRevision: args.offerRevision,
  });
}

function grantRevisionConflict(currentRevision?: bigint): MaisterError {
  return new MaisterError(
    "CONFLICT",
    "Refresh the current company host grant revision before changing it",
    {
      details: {
        reason: "grant_revision_mismatch",
        ...(currentRevision !== undefined
          ? { currentRevision: Number(currentRevision) }
          : {}),
      },
    },
  );
}

function toDto(row: GrantRow): CompanyHostGrantDto {
  return {
    hostId: row.hostId,
    companyId: row.companyId,
    revision: Number(row.revision),
    bindingDigest: row.bindingDigest,
    appliedAt: row.appliedAt ? row.appliedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
  };
}

async function assertDualCompanyHostAdminAuthority(
  tx: SqlTransaction,
  actorId: string,
  companyId: string,
): Promise<void> {
  await authorizeCompanyAdministrator(tx, actorId);
  await authorizeCompanyUserAction(tx, actorId, companyId, "hosts:manage");
}

export async function upsertCompanyHostGrant(
  db: Db,
  input: CompanyHostGrantInput,
): Promise<CompanyHostGrantDto> {
  const { hostId, companyId, actorId, expectedRevision } = input;
  const result = await db.transaction(async (tx) => {
    const { takeSchedulerLock } = await import("@/lib/scheduler");
    await takeSchedulerLock(tx);
    await assertDualCompanyHostAdminAuthority(
      tx as unknown as SqlTransaction,
      actorId,
      companyId,
    );

    const [company] = await tx
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.id, companyId))
      .for("share");
    if (!company) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Company identity is unavailable",
        { details: { reason: "company_host_grant_required" } },
      );
    }

    const [enrolled] = await tx
      .select({
        hostId: executionHostEnrollments.hostId,
        ownerUserId: executionHostEnrollments.ownerUserId,
        credentialRevokedAt: executionHostEnrollments.credentialRevokedAt,
        retiredAt: executionHosts.retiredAt,
        kind: executionHosts.kind,
      })
      .from(executionHostEnrollments)
      .innerJoin(
        executionHosts,
        eq(executionHosts.id, executionHostEnrollments.hostId),
      )
      .where(eq(executionHostEnrollments.hostId, hostId))
      .for("update");
    if (
      !enrolled ||
      enrolled.credentialRevokedAt !== null ||
      enrolled.retiredAt !== null
    ) {
      log.warn(
        { actorId, hostId, companyId, reason: "execution_host_not_authorized" },
        "company host grant refused: host is not an active enrolled host",
      );
      throw new MaisterError(
        "UNAUTHORIZED",
        "The selected execution host is not enrolled or active",
        { details: { reason: "execution_host_not_authorized" } },
      );
    }

    let activeOfferRevision: bigint | null = null;
    if (enrolled.ownerUserId !== null) {
      const [owner] = await tx
        .select({ accountStatus: users.accountStatus })
        .from(users)
        .where(eq(users.id, enrolled.ownerUserId))
        .for("share");
      const [offer] = await tx
        .select({ revision: executionHostCompanyOffers.revision })
        .from(executionHostCompanyOffers)
        .where(
          and(
            eq(executionHostCompanyOffers.hostId, hostId),
            eq(executionHostCompanyOffers.companyId, companyId),
            isNull(executionHostCompanyOffers.withdrawnAt),
          ),
        )
        .limit(1)
        .for("share");
      if (!offer || owner?.accountStatus !== "active") {
        log.warn(
          {
            actorId,
            hostId,
            companyId,
            reason: "company_host_offer_required",
          },
          "company host grant refused: personal host lacks active owner offer",
        );
        throw new MaisterError(
          "UNAUTHORIZED",
          "A personal execution host requires an active company offer from its owner",
          { details: { reason: "company_host_offer_required" } },
        );
      }
      activeOfferRevision = offer.revision;
    }

    const [current] = await tx
      .select()
      .from(executionHostCompanyGrants)
      .where(
        and(
          eq(executionHostCompanyGrants.hostId, hostId),
          eq(executionHostCompanyGrants.companyId, companyId),
        ),
      )
      .orderBy(desc(executionHostCompanyGrants.revision))
      .limit(1)
      .for("update");

    const digest = companyBindingDigest({
      hostId,
      companyId,
      offerRevision: activeOfferRevision?.toString() ?? null,
    });

    if (
      current &&
      current.revokedAt === null &&
      current.bindingDigest === digest &&
      (expectedRevision === current.revision ||
        expectedRevision === current.revision - 1n)
    ) {
      return toDto(current);
    }

    const currentRevision = current?.revision ?? 0n;
    if (expectedRevision !== currentRevision || currentRevision >= maxRevision) {
      log.warn(
        {
          actorId,
          hostId,
          companyId,
          expectedRevision: Number(expectedRevision),
          currentRevision: Number(currentRevision),
          reason: "grant_revision_mismatch",
        },
        "company host grant CAS conflict",
      );
      throw grantRevisionConflict(currentRevision);
    }

    const now = await databaseNow(tx);
    await declareStageDHostRegistryWriter(tx);
    if (current && current.revokedAt === null) {
      await tx
        .update(executionHostCompanyGrants)
        .set({ revokedAt: now, revokedByUserId: actorId })
        .where(
          and(
            eq(executionHostCompanyGrants.hostId, hostId),
            eq(executionHostCompanyGrants.companyId, companyId),
            eq(executionHostCompanyGrants.revision, current.revision),
            isNull(executionHostCompanyGrants.revokedAt),
          ),
        );
    }

    const nextRevision = currentRevision + 1n;
    const [inserted] = await tx
      .insert(executionHostCompanyGrants)
      .values({
        hostId,
        companyId,
        revision: nextRevision,
        offerRevision: activeOfferRevision,
        approvedByUserId: actorId,
        approvedAt: now,
        bindingDigest: digest,
      })
      .returning();

    return toDto(inserted!);
  });

  log.info(
    {
      companyId,
      hostId,
      revision: result.revision,
      actorId,
      action: "grant_upserted",
    },
    "company execution host grant confirmed",
  );
  return result;
}

export async function revokeCompanyHostGrant(
  db: Db,
  input: CompanyHostGrantInput,
): Promise<CompanyHostGrantDto> {
  const { hostId, companyId, actorId, expectedRevision } = input;
  const result = await db.transaction(async (tx) => {
    const { takeSchedulerLock } = await import("@/lib/scheduler");
    await takeSchedulerLock(tx);
    await assertDualCompanyHostAdminAuthority(
      tx as unknown as SqlTransaction,
      actorId,
      companyId,
    );

    const [current] = await tx
      .select()
      .from(executionHostCompanyGrants)
      .where(
        and(
          eq(executionHostCompanyGrants.hostId, hostId),
          eq(executionHostCompanyGrants.companyId, companyId),
        ),
      )
      .orderBy(desc(executionHostCompanyGrants.revision))
      .limit(1)
      .for("update");

    if (!current) {
      throw grantRevisionConflict(0n);
    }

    if (
      current.revokedAt !== null &&
      expectedRevision === current.revision
    ) {
      return toDto(current);
    }

    if (expectedRevision !== current.revision) {
      log.warn(
        {
          actorId,
          hostId,
          companyId,
          expectedRevision: Number(expectedRevision),
          currentRevision: Number(current.revision),
          reason: "grant_revision_mismatch",
        },
        "company host grant revoke CAS conflict",
      );
      throw grantRevisionConflict(current.revision);
    }

    const now = await databaseNow(tx);
    await declareStageDHostRegistryWriter(tx);
    const [updated] = await tx
      .update(executionHostCompanyGrants)
      .set({ revokedAt: now, revokedByUserId: actorId })
      .where(
        and(
          eq(executionHostCompanyGrants.hostId, hostId),
          eq(executionHostCompanyGrants.companyId, companyId),
          eq(executionHostCompanyGrants.revision, current.revision),
          isNull(executionHostCompanyGrants.revokedAt),
        ),
      )
      .returning();

    return toDto(updated!);
  });

  log.info(
    {
      companyId,
      hostId,
      revision: result.revision,
      actorId,
      action: "grant_revoked",
    },
    "company execution host grant revoked",
  );
  return result;
}

export async function isHostGrantedToCompany(
  db: Db,
  companyId: string,
  hostId: string,
): Promise<boolean> {
  const [row] = await db
    .select({
      revision: executionHostCompanyGrants.revision,
      ownerUserId: executionHostEnrollments.ownerUserId,
      credentialRevokedAt: executionHostEnrollments.credentialRevokedAt,
      retiredAt: executionHosts.retiredAt,
      ownerStatus: users.accountStatus,
      offerWithdrawnAt: executionHostCompanyOffers.withdrawnAt,
      offerRevision: executionHostCompanyOffers.revision,
    })
    .from(executionHostCompanyGrants)
    .innerJoin(
      executionHostEnrollments,
      eq(executionHostEnrollments.hostId, executionHostCompanyGrants.hostId),
    )
    .innerJoin(
      executionHosts,
      eq(executionHosts.id, executionHostCompanyGrants.hostId),
    )
    .leftJoin(users, eq(users.id, executionHostEnrollments.ownerUserId))
    .leftJoin(
      executionHostCompanyOffers,
      and(
        eq(
          executionHostCompanyOffers.hostId,
          executionHostCompanyGrants.hostId,
        ),
        eq(
          executionHostCompanyOffers.companyId,
          executionHostCompanyGrants.companyId,
        ),
        eq(
          executionHostCompanyOffers.revision,
          executionHostCompanyGrants.offerRevision,
        ),
      ),
    )
    .where(
      and(
        eq(executionHostCompanyGrants.companyId, companyId),
        eq(executionHostCompanyGrants.hostId, hostId),
        isNull(executionHostCompanyGrants.revokedAt),
      ),
    )
    .limit(1);

  if (!row) return false;
  if (row.credentialRevokedAt !== null || row.retiredAt !== null) return false;
  if (row.ownerUserId !== null) {
    return (
      row.ownerStatus === "active" &&
      row.offerRevision !== null &&
      row.offerWithdrawnAt === null
    );
  }
  return true;
}
