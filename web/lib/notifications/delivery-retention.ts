import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";

const DEFAULT_RECEIPT_RETENTION_DAYS = 30;
const DEFAULT_BATCH_SIZE = 500;

export type NotificationDeliveryRetentionSummary = Readonly<{
  receiptsDeleted: number;
  reviewsDeleted: number;
}>;

/**
 * Bounded retention cleanup for personal notification delivery receipts
 * (terminal states only; `queued` and `unknown` are retained for reconciliation)
 * and expired destination consent reviews.
 *
 * `notification_delivery_attempts` cascades via FK `ON DELETE CASCADE`.
 */
export async function sweepNotificationDeliveryRetention(
  db: Db,
  options: {
    receiptRetentionDays?: number;
    batchSize?: number;
    now?: Date;
  } = {},
): Promise<NotificationDeliveryRetentionSummary> {
  const now = options.now ?? new Date();
  const batchSize = Math.max(
    1,
    Math.min(options.batchSize ?? DEFAULT_BATCH_SIZE, 2000),
  );
  const retentionDays = Math.max(
    1,
    options.receiptRetentionDays ?? DEFAULT_RECEIPT_RETENTION_DAYS,
  );
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000);

  const receiptsResult = await db.execute<{ delivery_id: string }>(sql`
    WITH doomed AS (
      SELECT delivery_id
      FROM notification_delivery_receipts
      WHERE updated_at < ${cutoff}
        AND state IN ('sent', 'failed', 'cancelled')
      ORDER BY updated_at ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM notification_delivery_receipts r
    USING doomed d
    WHERE r.delivery_id = d.delivery_id
    RETURNING r.delivery_id
  `);

  const reviewsResult = await db.execute<{ consent_digest: string }>(sql`
    WITH doomed AS (
      SELECT consent_digest
      FROM notification_destination_reviews
      WHERE expires_at < ${now}
      ORDER BY expires_at ASC
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM notification_destination_reviews rev
    USING doomed d
    WHERE rev.consent_digest = d.consent_digest
    RETURNING rev.consent_digest
  `);

  return {
    receiptsDeleted: receiptsResult.rows.length,
    reviewsDeleted: reviewsResult.rows.length,
  };
}
