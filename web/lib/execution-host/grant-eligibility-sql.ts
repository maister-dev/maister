import "server-only";

import { sql, type SQL } from "drizzle-orm";

/**
 * Canonical SQL predicate proving that a host's personal-enrollment owner and
 * offer constraints are currently satisfied for an unrevoked grant row.
 *
 * Shared by company/project binding sync, runner readiness selection, and
 * assignment execution-summary masking so grant eligibility never diverges.
 */
export function personalHostGrantActiveSql(args: {
  ownerUserId: SQL;
  ownerAccountStatus: SQL;
  offerRevision: SQL;
  offerWithdrawnAt: SQL;
}): SQL {
  return sql`(
    ${args.ownerUserId} IS NULL
    OR (
      ${args.ownerAccountStatus} = 'active'
      AND ${args.offerRevision} IS NOT NULL
      AND ${args.offerWithdrawnAt} IS NULL
    )
  )`;
}

/**
 * Exact negation of `personalHostGrantActiveSql` for personal hosts whose
 * installed binding must be removed (inactive owner, missing offer, or
 * withdrawn offer).
 */
export function personalHostGrantInactiveSql(args: {
  ownerUserId: SQL;
  ownerAccountStatus: SQL;
  offerRevision: SQL;
  offerWithdrawnAt: SQL;
}): SQL {
  return sql`(
    ${args.ownerUserId} IS NOT NULL
    AND (
      ${args.ownerAccountStatus} IS DISTINCT FROM 'active'
      OR ${args.offerRevision} IS NULL
      OR ${args.offerWithdrawnAt} IS NOT NULL
    )
  )`;
}

/**
 * Canonical SQL `EXISTS` predicate proving a host currently holds an active
 * company grant backed by an active owner and un-withdrawn company offer when
 * personally enrolled.
 */
export function activeCompanyHostGrantExistsSql(args: {
  hostId: SQL;
  companyId: string | null;
  ownerUserId: SQL;
  ownerAccountStatus: SQL;
}): SQL {
  return sql`EXISTS (
    SELECT 1 FROM execution_host_company_grants cg
    WHERE cg.host_id = ${args.hostId}
      AND cg.company_id = ${args.companyId}
      AND cg.revoked_at IS NULL
      AND (
        ${args.ownerUserId} IS NULL
        OR (
          ${args.ownerAccountStatus} = 'active'
          AND cg.offer_revision IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM execution_host_company_offers co
            WHERE co.host_id = ${args.hostId}
              AND co.company_id = ${args.companyId}
              AND co.revision = cg.offer_revision
              AND co.withdrawn_at IS NULL
          )
        )
      )
  )`;
}

/**
 * Canonical SQL `EXISTS` predicate proving a host currently holds an active
 * project grant backed by an active owner and un-withdrawn project offer when
 * personally enrolled.
 */
export function activeProjectHostGrantExistsSql(args: {
  hostId: SQL;
  projectId: string | null;
  ownerUserId: SQL;
  ownerAccountStatus: SQL;
}): SQL {
  return sql`EXISTS (
    SELECT 1 FROM execution_host_project_grants pg
    WHERE pg.host_id = ${args.hostId}
      AND pg.project_id = ${args.projectId}
      AND pg.revoked_at IS NULL
      AND (
        ${args.ownerUserId} IS NULL
        OR (
          ${args.ownerAccountStatus} = 'active'
          AND pg.offer_revision IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM execution_host_project_offers po
            WHERE po.host_id = ${args.hostId}
              AND po.project_id = ${args.projectId}
              AND po.revision = pg.offer_revision
              AND po.withdrawn_at IS NULL
          )
        )
      )
  )`;
}
