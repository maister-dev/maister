import "server-only";

import { sql } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";

// FIXME(any): narrow this injected database seam to its operations.
type Db = any;

const log = pino({
  name: "webhooks-replay",
  level: process.env.LOG_LEVEL ?? "info",
});

// DQ8 replay: re-queue a terminal delivery for another delivery cycle. Single
// tx, row-locked. Allowed only from `delivered|dead` — a still-`pending` row is
// already queued, so replaying it is a CONFLICT. Resets the retry budget
// (attempt_count=0, next_attempt_at=now, lease cleared) and clears the prior
// cycle's outcome fields (delivered_at, last_http_status, last_error_*) — a
// re-queued pending row must not read as simultaneously delivered/failed —
// WITHOUT re-emitting the event or rotating the idempotency_key: the key is
// stable per (subscription, event), so the duplicate send is consumer-deduped.
// The webhook_delivery_attempts audit trail is left intact — its attempt_no
// sequence keeps climbing on the next drain (decoupled from attempt_count in
// the drain handler).
//
// Ownership (subscription/project) is resolved by the route layer (404 on
// mismatch) BEFORE this is called — replay assumes the row belongs to the caller.
export async function replayDelivery(
  deliveryId: string,
  db?: Db,
): Promise<void> {
  const handle: Db = db ?? getDb();

  await handle.transaction(async (tx: Db) => {
    const r = await tx.execute(sql`
      SELECT status FROM webhook_deliveries
      WHERE id = ${deliveryId} AND connection_id IS NULL
      FOR UPDATE
    `);
    const row = (r.rows ?? [])[0] as { status: string } | undefined;

    if (!row) {
      throw new MaisterError(
        "CONFLICT",
        `webhook delivery ${deliveryId} not found`,
      );
    }

    if (row.status !== "delivered" && row.status !== "dead") {
      throw new MaisterError(
        "CONFLICT",
        `webhook delivery ${deliveryId} is ${row.status}; only delivered or dead deliveries can be replayed`,
      );
    }

    await tx.execute(sql`
      UPDATE webhook_deliveries
      SET status = 'pending',
          attempt_count = 0,
          next_attempt_at = now(),
          lease_expires_at = NULL,
          delivered_at = NULL,
          last_http_status = NULL,
          last_error_kind = NULL,
          last_error_message = NULL,
          updated_at = now()
      WHERE id = ${deliveryId}
    `);
  });

  log.info({ deliveryId }, "[webhooks.replay]");
}
