import "server-only";

import type { Db } from "./db";
import type { SessionUser } from "@/lib/authz";

import { and, eq, isNull, sql } from "drizzle-orm";

import { hasActiveDeliveryLease } from "./enrollment/session-lease";

import { executionHostEnrollments, executionHosts } from "@/lib/db/schema";
import { getVisibleProjects } from "@/lib/queries/visible-projects";

export type PersonalHostInventory = Readonly<{
  hosts: ReadonlyArray<{ id: string; label: string; connected: boolean }>;
  projects: ReadonlyArray<{ id: string; name: string }>;
  offers: ReadonlyArray<{
    hostId: string;
    projectId: string;
    revision: string;
    withdrawn: boolean;
    approval:
      "awaitingApproval" | "sourceChanged" | "pendingApply" | "approved";
  }>;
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

  if (!hosts.length) return { hosts, projects: [], offers: [] };
  const available = await getVisibleProjects(user.id, user.role, db);
  const { rows: offers } = await db.execute<
    PersonalHostInventory["offers"][number]
  >(sql`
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
  `);
  const visibleProjectIds = new Set(available.map(({ id }) => id));

  return {
    hosts,
    projects: available.map(({ id, name }) => ({ id, name })),
    offers: offers.map((offer) =>
      visibleProjectIds.has(offer.projectId)
        ? offer
        : { ...offer, approval: "awaitingApproval" },
    ),
  };
}
