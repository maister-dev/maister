import "server-only";

import type { Db } from "./db";
import type { SessionUser } from "@/lib/authz";

import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { hasActiveDeliveryLease } from "./enrollment/session-lease";

import {
  companies,
  companyGrants,
  executionHostEnrollments,
  executionHosts,
} from "@/lib/db/schema";
import { getVisibleProjects } from "@/lib/queries/visible-projects";

export type PersonalHostCompanyOffer = Readonly<{
  hostId: string;
  companyId: string;
  revision: string;
  withdrawn: boolean;
  granted: boolean;
}>;

export type PersonalHostInventory = Readonly<{
  hosts: ReadonlyArray<{ id: string; label: string; connected: boolean }>;
  projects: ReadonlyArray<{ id: string; name: string }>;
  offers: ReadonlyArray<{
    hostId: string;
    projectId: string;
    revision: string;
    withdrawn: boolean;
    approval:
      | "awaitingApproval"
      | "sourceChanged"
      | "pendingApply"
      | "approved";
  }>;
  companies?: ReadonlyArray<{ id: string }>;
  companyOffers?: ReadonlyArray<PersonalHostCompanyOffer>;
}>;

export async function readPersonalHostInventory(
  db: Db,
  user: Pick<SessionUser, "id" | "role">,
): Promise<PersonalHostInventory> {
  const hosts = await db
    .select({
      id: executionHosts.id,
      label: executionHosts.displayName,
      connected: sql<boolean>`${hasActiveDeliveryLease(db, executionHosts.id)}`,
    })
    .from(executionHostEnrollments)
    .innerJoin(
      executionHosts,
      eq(executionHosts.id, executionHostEnrollments.hostId),
    )
    .where(
      and(
        eq(executionHostEnrollments.ownerUserId, user.id),
        isNull(executionHosts.retiredAt),
        isNull(executionHostEnrollments.credentialRevokedAt),
      ),
    )
    .orderBy(executionHosts.displayName, executionHosts.id);

  if (!hosts.length) {
    return { hosts, projects: [], offers: [], companies: [], companyOffers: [] };
  }
  const available = await getVisibleProjects(user.id, user.role, db);
  const [{ rows: offers }, visibleCompanies, { rows: companyOffers }] =
    await Promise.all([
      db.execute<PersonalHostInventory["offers"][number]>(sql`
        SELECT DISTINCT ON (offer.host_id, offer.project_id) offer.host_id AS "hostId", offer.project_id AS "projectId",
          offer.revision::text AS revision, offer.withdrawn_at IS NOT NULL AS withdrawn,
          CASE WHEN offer.withdrawn_at IS NOT NULL OR grant_row.revision IS NULL THEN 'awaitingApproval'
            WHEN grant_row.source_revision <> project.execution_host_source_revision::text THEN 'sourceChanged'
            WHEN grant_row.applied_at IS NOT NULL AND grant_row.binding_ack_generation = delivery.generation
              AND grant_row.binding_ack_action = 'install' AND ${hasActiveDeliveryLease(db, sql`host.host_id`)}
              THEN 'approved'
            ELSE 'pendingApply' END AS approval
        FROM execution_host_project_offers offer
        JOIN execution_host_enrollments host ON host.host_id = offer.host_id
        JOIN execution_hosts registered ON registered.id = offer.host_id AND registered.retired_at IS NULL
        JOIN projects project ON project.id = offer.project_id
        LEFT JOIN execution_host_project_grants grant_row ON grant_row.host_id = offer.host_id
          AND grant_row.project_id = offer.project_id AND grant_row.offer_revision = offer.revision
          AND grant_row.revoked_at IS NULL
        LEFT JOIN execution_host_delivery delivery ON delivery.host_id = offer.host_id
        WHERE host.owner_user_id = ${user.id} AND host.credential_revoked_at IS NULL
        ORDER BY offer.host_id, offer.project_id, offer.revision DESC
      `),
      user.role === "admin"
        ? db
            .select({ id: companies.id })
            .from(companies)
            .orderBy(asc(companies.createdAt), asc(companies.id))
        : db
            .selectDistinct({ id: companies.id })
            .from(companyGrants)
            .innerJoin(companies, eq(companies.id, companyGrants.companyId))
            .where(
              and(
                eq(companyGrants.principalType, "user"),
                eq(companyGrants.principalId, user.id),
                isNull(companyGrants.revokedAt),
              ),
            )
            .orderBy(asc(companies.id)),
      db.execute<PersonalHostCompanyOffer>(sql`
        SELECT DISTINCT ON (offer.host_id, offer.company_id)
          offer.host_id AS "hostId",
          offer.company_id AS "companyId",
          offer.revision::text AS revision,
          offer.withdrawn_at IS NOT NULL AS withdrawn,
          (
            offer.withdrawn_at IS NULL AND EXISTS (
              SELECT 1 FROM execution_host_company_grants cg
              WHERE cg.host_id = offer.host_id
                AND cg.company_id = offer.company_id
                AND cg.offer_revision = offer.revision
                AND cg.revoked_at IS NULL
            )
          ) AS granted
        FROM execution_host_company_offers offer
        JOIN execution_host_enrollments host ON host.host_id = offer.host_id
        JOIN execution_hosts registered ON registered.id = offer.host_id AND registered.retired_at IS NULL
        WHERE host.owner_user_id = ${user.id} AND host.credential_revoked_at IS NULL
        ORDER BY offer.host_id, offer.company_id, offer.revision DESC
      `),
    ]);
  const visibleProjectIds = new Set(available.map(({ id }) => id));
  const visibleCompanyIds = new Set(visibleCompanies.map(({ id }) => id));

  return {
    hosts,
    projects: available.map(({ id, name }) => ({ id, name })),
    offers: offers.map((offer) =>
      visibleProjectIds.has(offer.projectId)
        ? offer
        : { ...offer, approval: "awaitingApproval" },
    ),
    companies: visibleCompanies,
    companyOffers: companyOffers.map((offer) =>
      visibleCompanyIds.has(offer.companyId)
        ? offer
        : { ...offer, granted: false },
    ),
  };
}
