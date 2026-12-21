import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";

const DEFAULT_BATCH_SIZE = 200;
const DEFAULT_RETENTION_HOURS = 24;

export type ScratchInputDraftSweepSummary = Readonly<{
  expired: number;
  pruned: number;
}>;

/**
 * Bounded GC for `external_scratch_input_drafts`:
 * 1. Expires overdue drafts (`expires_at <= now`) and clears their `bytea` TOAST
 *    payloads using the partial expiry index with `FOR UPDATE SKIP LOCKED`.
 * 2. Prunes old finalized (`expired` / `failed` / consumed) metadata rows after
 *    a bounded retention window once `bytes IS NULL`.
 */
export async function sweepExpiredScratchInputDrafts(
  db: Db,
  options: {
    batchSize?: number;
    retentionHours?: number;
    now?: Date;
  } = {},
): Promise<ScratchInputDraftSweepSummary> {
  const now = options.now ?? new Date();
  const batchSize = Math.max(
    1,
    Math.min(options.batchSize ?? DEFAULT_BATCH_SIZE, 1000),
  );
  const retentionHours = Math.max(
    1,
    options.retentionHours ?? DEFAULT_RETENTION_HOURS,
  );
  const pruneCutoff = new Date(now.getTime() - retentionHours * 3_600_000);

  const expiredResult = await db.execute<{ id: string }>(sql`
    WITH overdue AS (
      SELECT id
      FROM external_scratch_input_drafts
      WHERE expires_at <= ${now}
        AND (
          bytes IS NOT NULL
          OR status IN ('reserved', 'staged', 'sealed')
        )
        AND consumed_at IS NULL
      ORDER BY expires_at ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE external_scratch_input_drafts d
    SET status = 'expired',
        bytes = NULL,
        updated_at = ${now}
    FROM overdue o
    WHERE d.id = o.id
    RETURNING d.id
  `);

  const prunedResult = await db.execute<{ id: string }>(sql`
    WITH old_rows AS (
      SELECT id
      FROM external_scratch_input_drafts
      WHERE updated_at < ${pruneCutoff}
        AND bytes IS NULL
        AND (status IN ('expired', 'failed') OR consumed_at IS NOT NULL)
      ORDER BY updated_at ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM external_scratch_input_drafts d
    USING old_rows o
    WHERE d.id = o.id
    RETURNING d.id
  `);

  return {
    expired: expiredResult.rows.length,
    pruned: prunedResult.rows.length,
  };
}
