import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, asc, desc, eq, inArray, isNull, or } from "drizzle-orm";

import {
  companies,
  companyGrants,
  executionHostCompanyGrants,
  executionHostCompanyOffers,
  executionHostEnrollments,
  executionHosts,
  users,
} from "@/lib/db/schema";

export type AdminCompanyHostGrantRow = Readonly<{
  hostId: string;
  displayName: string;
  isPersonal: boolean;
  ownerOfferActive: boolean;
  grantState: "active" | "revoked" | "none";
  grantRevision: number;
}>;

export type AdminCompanyHostPreferencesSnapshot = Readonly<{
  defaultExecutionHostId: string | null;
  executionHostPreferenceRevision: number;
  executionHostAutoPlacement: boolean;
}>;

export type AdminCompanyHostGovernanceEntry = Readonly<{
  companyId: string;
  preferences: AdminCompanyHostPreferencesSnapshot;
  hosts: readonly AdminCompanyHostGrantRow[];
}>;

export type AdminCompanyHostGrantsSnapshot = Readonly<{
  companyId: string;
  companies: readonly AdminCompanyHostGovernanceEntry[];
  hosts: readonly AdminCompanyHostGrantRow[];
}>;

/**
 * Load company execution-host grant rows and preferences for the admin console
 * ONLY for companies where the signed-in user holds an active `hosts:manage`
 * company grant. Unauthorized callers receive `null` so company IDs, counts,
 * preferences, and foreign host bindings are never exposed.
 */
export async function listAdminCompanyHostGrants(
  db: Db,
  userId: string,
): Promise<AdminCompanyHostGrantsSnapshot | null> {
  const manageGrants = await db
    .select({
      companyId: companies.id,
      defaultExecutionHostId: companies.defaultExecutionHostId,
      executionHostPreferenceRevision:
        companies.executionHostPreferenceRevision,
      executionHostAutoPlacement: companies.executionHostAutoPlacement,
    })
    .from(companyGrants)
    .innerJoin(companies, eq(companies.id, companyGrants.companyId))
    .where(
      and(
        eq(companyGrants.principalType, "user"),
        eq(companyGrants.principalId, userId),
        eq(companyGrants.action, "hosts:manage"),
        isNull(companyGrants.revokedAt),
      ),
    )
    .orderBy(asc(companies.createdAt), asc(companies.id));

  const seenCompanies = new Set<string>();
  const managedCompanies = manageGrants.filter((row) => {
    if (seenCompanies.has(row.companyId)) return false;
    seenCompanies.add(row.companyId);
    return true;
  });

  if (managedCompanies.length === 0) return null;

  const enrolledHosts = await db
    .select({
      hostId: executionHosts.id,
      displayName: executionHosts.displayName,
      ownerUserId: executionHostEnrollments.ownerUserId,
    })
    .from(executionHosts)
    .innerJoin(
      executionHostEnrollments,
      eq(executionHostEnrollments.hostId, executionHosts.id),
    )
    .leftJoin(users, eq(users.id, executionHostEnrollments.ownerUserId))
    .where(
      and(
        eq(executionHosts.kind, "outbound"),
        isNull(executionHosts.retiredAt),
        isNull(executionHostEnrollments.credentialRevokedAt),
        or(
          isNull(executionHostEnrollments.ownerUserId),
          eq(users.accountStatus, "active"),
        ),
      ),
    )
    .orderBy(asc(executionHosts.displayName), asc(executionHosts.id));

  const companyIds = managedCompanies.map((c) => c.companyId);
  const [grants, offers] =
    enrolledHosts.length === 0
      ? [[], []]
      : await Promise.all([
          db
            .select({
              companyId: executionHostCompanyGrants.companyId,
              hostId: executionHostCompanyGrants.hostId,
              revision: executionHostCompanyGrants.revision,
              offerRevision: executionHostCompanyGrants.offerRevision,
              revokedAt: executionHostCompanyGrants.revokedAt,
            })
            .from(executionHostCompanyGrants)
            .where(inArray(executionHostCompanyGrants.companyId, companyIds))
            .orderBy(desc(executionHostCompanyGrants.revision)),
          db
            .select({
              companyId: executionHostCompanyOffers.companyId,
              hostId: executionHostCompanyOffers.hostId,
              revision: executionHostCompanyOffers.revision,
            })
            .from(executionHostCompanyOffers)
            .where(
              and(
                inArray(executionHostCompanyOffers.companyId, companyIds),
                isNull(executionHostCompanyOffers.withdrawnAt),
              ),
            )
            .orderBy(desc(executionHostCompanyOffers.revision)),
        ]);

  const latestGrantByCompanyAndHost = new Map<
    string,
    { revision: number; offerRevision: bigint | null; revokedAt: Date | null }
  >();
  for (const grant of grants) {
    const key = `${grant.companyId}\0${grant.hostId}`;
    if (!latestGrantByCompanyAndHost.has(key)) {
      latestGrantByCompanyAndHost.set(key, {
        revision: Number(grant.revision),
        offerRevision: grant.offerRevision,
        revokedAt: grant.revokedAt,
      });
    }
  }
  const activeOfferRevByCompanyAndHost = new Map<string, bigint>();
  for (const offer of offers) {
    const key = `${offer.companyId}\0${offer.hostId}`;
    if (!activeOfferRevByCompanyAndHost.has(key)) {
      activeOfferRevByCompanyAndHost.set(key, offer.revision);
    }
  }

  const entries: AdminCompanyHostGovernanceEntry[] = managedCompanies.map(
    (company) => ({
      companyId: company.companyId,
      preferences: {
        defaultExecutionHostId: company.defaultExecutionHostId,
        executionHostPreferenceRevision:
          company.executionHostPreferenceRevision,
        executionHostAutoPlacement: company.executionHostAutoPlacement,
      },
      hosts: enrolledHosts.map((host) => {
        const key = `${company.companyId}\0${host.hostId}`;
        const latest = latestGrantByCompanyAndHost.get(key);
        const activeOfferRev = activeOfferRevByCompanyAndHost.get(key) ?? null;
        const isPersonal = host.ownerUserId !== null;
        const offerMatchesGrant =
          !isPersonal ||
          (activeOfferRev !== null &&
            latest?.offerRevision !== null &&
            latest?.offerRevision === activeOfferRev);
        const grantState: AdminCompanyHostGrantRow["grantState"] = !latest
          ? "none"
          : latest.revokedAt || !offerMatchesGrant
            ? "revoked"
            : "active";

        return {
          hostId: host.hostId,
          displayName: host.displayName,
          isPersonal,
          ownerOfferActive: activeOfferRev !== null,
          grantState,
          grantRevision: latest?.revision ?? 0,
        };
      }),
    }),
  );

  const primary = entries[0]!;
  return {
    companyId: primary.companyId,
    companies: entries,
    hosts: primary.hosts,
  };
}
