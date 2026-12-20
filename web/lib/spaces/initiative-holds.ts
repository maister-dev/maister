import "server-only";

import type { SpaceDb } from "./access";

import { sql } from "drizzle-orm";

import { releaseObservationLifetimeMs } from "./release-review-proof";

export async function recordReviewReturn(
  tx: SpaceDb,
  initiativeId: string,
  basisId: string,
) {
  await tx.execute(sql`INSERT INTO initiative_hold_transitions
 (initiative_id,agreement_revision,review_basis_id,proof_version,reason,event_id)
 SELECT initiative_id,agreement_revision,id,'returned','returned',gen_random_uuid()::text
 FROM space_review_bases WHERE id=${basisId} AND initiative_id=${initiativeId}
 ON CONFLICT DO NOTHING`);
}

export async function recordWithdrawal(
  tx: SpaceDb,
  spaceId: string,
  projectId: string,
  generation: number,
) {
  await tx.execute(sql`INSERT INTO initiative_hold_transitions
 (initiative_id,agreement_revision,review_basis_id,proof_version,reason,event_id)
 SELECT i.id,a.agreement_revision,coalesce(b.id,a.id),${"withdrawal:" + generation},'project_withdrawn',gen_random_uuid()::text
 FROM space_initiatives i JOIN space_agreement_revisions a ON a.initiative_id=i.id AND a.agreement_revision=i.current_agreement_revision
 LEFT JOIN space_review_bases b ON b.initiative_id=i.id AND b.agreement_revision=a.agreement_revision AND b.review_generation=i.current_review_generation
 WHERE i.space_id=${spaceId} AND i.status<>'accepted' AND a.participating_project_ids ? ${projectId}
 ON CONFLICT DO NOTHING`);
}

// The release writer or the expiry pass holds the initiative lock. The same pin
// can fail at readback and at expiry, but can enter the outbox only once.
export async function recordReleaseHold(
  tx: SpaceDb,
  releaseId: string,
  basisId?: string,
  cutoff?: Date,
) {
  const inserted = await tx.execute(sql`INSERT INTO initiative_hold_transitions
 (initiative_id,agreement_revision,review_basis_id,proof_version,reason,event_id,expires_at)
 SELECT i.id,b.agreement_revision,b.id,b.release_set_digest,'release_unverified',gen_random_uuid()::text,
 (SELECT min(o.observed_at)+interval '120 seconds' FROM space_criterion_evidence e JOIN space_release_observations o ON o.id=e.source_id WHERE e.review_basis_id=b.id AND e.evidence_kind='release_observation')
 FROM space_initiatives i JOIN space_review_bases b ON b.initiative_id=i.id AND b.agreement_revision=i.current_agreement_revision AND b.review_generation=i.current_review_generation
 WHERE b.release_set_id=${releaseId} AND b.status='open' AND i.status<>'accepted'
 AND (${basisId ?? null}::text IS NULL OR b.id=${basisId ?? null})
 AND (${cutoff ?? null}::timestamptz IS NULL OR EXISTS(
 SELECT FROM space_criterion_evidence e JOIN space_release_observations o ON o.id=e.source_id
 WHERE e.review_basis_id=b.id AND e.evidence_kind='release_observation' AND o.verdict='verified' AND o.observed_at<${cutoff ?? null}
 AND NOT EXISTS(SELECT FROM space_release_observations n WHERE n.release_step_id=o.release_step_id AND (n.created_at,n.id)>(o.created_at,o.id))))
 ON CONFLICT DO NOTHING RETURNING event_id`);

  return inserted.rows.length;
}

export async function sweepExpiredReleaseHolds(db: SpaceDb) {
  const cutoff = new Date(Date.now() - releaseObservationLifetimeMs);

  return db.transaction(async (tx) => {
    const due = await tx.execute<{
      basis: string;
      release: string;
    }>(sql`SELECT b.id AS basis,b.release_set_id AS release
 FROM space_initiatives i JOIN space_review_bases b ON b.initiative_id=i.id AND b.agreement_revision=i.current_agreement_revision AND b.review_generation=i.current_review_generation
 WHERE b.release_set_id IS NOT NULL AND b.status='open' AND i.status<>'accepted'
 AND EXISTS(SELECT FROM space_criterion_evidence e JOIN space_release_observations o ON o.id=e.source_id
 WHERE e.review_basis_id=b.id AND e.evidence_kind='release_observation' AND o.verdict='verified' AND o.observed_at<${cutoff}
 AND NOT EXISTS(SELECT FROM space_release_observations n WHERE n.release_step_id=o.release_step_id AND (n.created_at,n.id)>(o.created_at,o.id)))
 AND NOT EXISTS(SELECT FROM initiative_hold_transitions h WHERE h.initiative_id=i.id AND h.agreement_revision=b.agreement_revision AND h.review_basis_id=b.id AND h.proof_version=b.release_set_digest)
 ORDER BY i.id LIMIT 50 FOR UPDATE OF i SKIP LOCKED`);
    let count = 0;

    for (const row of due.rows)
      count += await recordReleaseHold(tx, row.release, row.basis, cutoff);

    return count;
  });
}
