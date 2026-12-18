import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { eq, sql } from "drizzle-orm";

import {
  lockNotificationAuthority,
  lockNotificationSource,
} from "./connection-authority";

import {
  notificationSubscriptions as intents,
  notificationDeliveryReceipts as receipts,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

interface PersonalClaim {
  id: string;
  connection_id: string | null;
  leaseExpiresAt: Date;
  event_id: string;
  attempt_count: number;
}

function refused(): never {
  throw new MaisterError(
    "PRECONDITION",
    "Personal destination is unavailable",
    { details: { reason: "destination_changed" } },
  );
}

// The committed unknown attempt is the last reversible boundary before HTTP.
// Never reclaim an uncertain send just because its worker lease expired.
export async function claimPersonalSend(
  db: Db,
  job: PersonalClaim,
  owner: string | null,
  url: string,
  secretRef: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    if (!job.connection_id || !owner) refused();
    const [hint] = await tx
      .select()
      .from(intents)
      .where(eq(intents.connectionId, job.connection_id));

    if (
      !hint ||
      hint.ownerUserId !== owner ||
      !(await lockNotificationAuthority(
        tx,
        owner,
        hint.issuerTokenId,
        hint.purpose,
      ))
    )
      refused();
    const [intent] = await tx
      .select()
      .from(intents)
      .where(eq(intents.connectionId, job.connection_id))
      .for("share");

    if (
      !intent?.enabled ||
      intent.issuerTokenId !== hint.issuerTokenId ||
      intent.heldReason
    )
      refused();
    const binding =
      await tx.execute(sql`SELECT r.delivery_id FROM webhook_subscriptions w
    JOIN notification_delivery_receipts r ON r.target_id=w.id
    JOIN webhook_deliveries d ON d.id=r.delivery_id AND d.subscription_id=w.id AND d.event_id=r.event_id
    JOIN webhook_events e ON e.id=d.event_id AND e.type=r.event_type AND e.project_id IS NULL AND e.run_id IS NULL
    WHERE r.delivery_id=${job.id} AND r.owner_user_id=${owner} AND r.connection_id=${job.connection_id}
      AND r.subscription_id=${intent.id} AND r.event_id=${job.event_id} AND e.data->>'ownerUserId'=${owner}
      AND r.intent_revision=${intent.intentRevision} AND r.intent_revision=r.destination_revision AND r.destination_revision=w.destination_revision
      AND w.id=${intent.webhookSubscriptionId} AND w.owner_user_id=r.owner_user_id AND w.enabled
      AND w.signing_secret_ref=${secretRef} AND w.url=${url} AND w.purpose=r.purpose AND r.purpose=${intent.purpose}
      AND w.event_types ? r.event_type AND ${JSON.stringify(intent.filters?.events ?? intent.eventTypes)}::jsonb ? r.event_type
      AND (r.purpose='attention' OR (r.purpose='reference' AND r.source_reference->>'issuer'=${intent.issuerTokenId}
        AND (${JSON.stringify(intent.filters?.projectIds ?? [])}::jsonb='[]'::jsonb OR
          ${JSON.stringify(intent.filters?.projectIds ?? [])}::jsonb ? (r.source_reference->>'projectId'))
        AND notification_reference_target(r.owner_user_id,${intent.issuerTokenId},r.event_type,r.source_reference) IS NOT NULL))
      AND d.target_destination_revision=r.destination_revision AND d.target_intent_revision=r.intent_revision
      AND d.connection_id=r.connection_id AND r.state='queued' AND d.status='pending'
      AND d.lease_expires_at=${job.leaseExpiresAt} AND d.lease_expires_at>clock_timestamp()
      AND d.attempt_count=r.attempt_count AND r.attempt_count=${job.attempt_count}
    FOR SHARE OF w FOR UPDATE OF r,d`);

    if (
      !binding.rows.length ||
      !(await lockNotificationSource(tx, job.id, owner, hint.issuerTokenId))
    )
      refused();
    await tx.execute(sql`UPDATE notification_delivery_receipts SET state='unknown',attempt_count=attempt_count+1,updated_at=now()
    WHERE delivery_id=${job.id}`);
    await tx.execute(
      sql`INSERT INTO notification_delivery_attempts(delivery_id,attempt) VALUES(${job.id},${job.attempt_count + 1})`,
    );
  });
}

export async function finishPersonalSend(
  tx: Db,
  job: PersonalClaim,
  result: { outcome: string; code: string; dispatched: boolean },
): Promise<boolean> {
  const [receipt] = await tx
    .select()
    .from(receipts)
    .where(eq(receipts.deliveryId, job.id))
    .for("update");
  const attempt = job.attempt_count + 1;

  if (!receipt || receipt.state === "sent" || receipt.state === "failed")
    return false;
  if (result.dispatched) {
    if (receipt.state !== "unknown" || receipt.attemptCount !== attempt)
      return false;
  } else {
    const held =
      await tx.execute(sql`SELECT id FROM webhook_deliveries WHERE id=${job.id} AND status='pending'
     AND lease_expires_at=${job.leaseExpiresAt} FOR UPDATE`);

    if (!held.rows.length) return false;
    if (receipt.state === "unknown") {
      await tx.execute(sql`UPDATE webhook_deliveries SET status='dead',lease_expires_at=NULL,last_error_kind='config',
       last_error_message='dispatch_unknown' WHERE id=${job.id}`);

      return false;
    }
  }
  const cancelled =
    result.code === "destination_changed" || receipt.state === "cancelled";
  const state = cancelled
    ? "cancelled"
    : result.outcome === "delivered"
      ? "sent"
      : result.outcome === "dead"
        ? "failed"
        : "queued";

  await tx
    .update(receipts)
    .set({
      state,
      attemptCount: attempt,
      reason: cancelled ? "destination_changed" : result.code,
      updatedAt: new Date(),
    })
    .where(eq(receipts.deliveryId, job.id));
  await tx.execute(sql`INSERT INTO notification_delivery_attempts(delivery_id,attempt,finished_at,result_code,replay_allowed)
   VALUES(${job.id},${attempt},now(),${result.code},${state === "failed"})
   ON CONFLICT(delivery_id,attempt) DO UPDATE SET finished_at=now(),result_code=excluded.result_code,replay_allowed=excluded.replay_allowed`);

  return true;
}
