import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import {
  lockNotificationAuthority,
  lockNotificationSource,
} from "./connection-authority";

import { privateJson, privateErrorResponse } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import {
  notificationDeliveryReceipts as receipts,
  notificationDeliveryAttempts as attempts,
  notificationSubscriptions as intents,
  webhookSubscriptions as destinations,
  webhookDeliveries,
  webhookEvents,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { encodeKeysetCursor, decodeKeysetCursor } from "@/lib/keyset-cursor";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";
import {
  operationKey,
  qualifiedNativeUUID,
} from "@/lib/tokens/external-operation-key";
import { idempotencyKey } from "@/lib/webhooks/signing";

type Operation = "list" | "detail" | "resolve" | "replay";
type Locator = { subscriptionId?: string; deliveryId?: string };
type Principal = { owner: string; issuer: string };
type Row = typeof receipts.$inferSelect;
const namespace = "notification-history/v1";
const expected = z.strictObject({
  connectionId: z.string().min(1).max(256),
  intentRevision: z.int().positive(),
  destinationRevision: z.int().positive(),
});
const query = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(40),
  cursor: z.string().min(1).max(2048).optional(),
});
const probe = z.strictObject({ reference: z.string().min(1).max(256) });

function missing() {
  return privateJson(
    { code: "NOT_FOUND", message: "Delivery unavailable" },
    404,
  );
}
function conflict() {
  return privateJson(
    {
      code: "CONFLICT",
      message: "Check the original destination, revisions and delivery state",
    },
    409,
  );
}

function visible({ owner, issuer }: Principal) {
  return sql`${receipts.ownerUserId}=${owner} AND (${receipts.purpose}='attention' OR (
   ${receipts.sourceReference}->>'issuer'=${issuer} AND
   notification_reference_target(${owner},${issuer},${receipts.eventType},${receipts.sourceReference}) IS NOT NULL))`;
}
const replayAllowed = sql<boolean>`notification_delivery_receipts.state='failed' AND EXISTS(
   SELECT FROM notification_delivery_attempts a JOIN notification_subscriptions n ON n.id=notification_delivery_receipts.subscription_id
     JOIN webhook_subscriptions w ON w.id=n.webhook_subscription_id
     JOIN webhook_events e ON e.id=notification_delivery_receipts.event_id AND e.payload IS NOT NULL
   WHERE a.delivery_id=notification_delivery_receipts.delivery_id AND a.attempt=notification_delivery_receipts.attempt_count AND a.replay_allowed
     AND n.enabled AND w.enabled AND n.connection_id=notification_delivery_receipts.connection_id AND w.id=notification_delivery_receipts.target_id
     AND n.intent_revision=notification_delivery_receipts.intent_revision AND w.destination_revision=notification_delivery_receipts.destination_revision
     AND n.purpose=notification_delivery_receipts.purpose AND w.purpose=n.purpose AND n.owner_user_id=notification_delivery_receipts.owner_user_id
     AND w.owner_user_id=n.owner_user_id)`;
const projection = {
  deliveryId: receipts.deliveryId,
  connectionId: receipts.connectionId,
  destinationRevision: receipts.destinationRevision,
  intentRevision: receipts.intentRevision,
  purpose: receipts.purpose,
  attemptCount: receipts.attemptCount,
  eventId: sql<string>`coalesce(${receipts.sourceReference}->>'eventId',${receipts.eventId})`,
  state: receipts.state,
  reason: receipts.reason,
  replayAllowed,
  replayOf: receipts.replayOf,
  occurredAt: receipts.occurredAt,
};

function compact<
  T extends { reason: string | null; replayOf: string | null; stamp?: string },
>(row: T) {
  const { stamp: _stamp, reason, replayOf, ...rest } = row;

  return {
    ...rest,
    ...(reason ? { reason } : {}),
    ...(replayOf ? { replayOf } : {}),
  };
}

async function page(
  tx: Db,
  principal: Principal,
  request: Request,
  id: string,
) {
  const params = new URL(request.url).searchParams;
  const q = query.safeParse(Object.fromEntries(params));

  if (!q.success || new Set(params.keys()).size !== params.size)
    return privateJson(
      { code: "CONFIG", message: "Invalid history query" },
      400,
    );
  const { limit, cursor } = q.data;
  const scope = contentDigest({ principal, id });
  const after = cursor ? decodeKeysetCursor(namespace, cursor, scope) : null;
  const rows = await tx
    .select({
      ...projection,
      stamp: sql<string>`to_char(${receipts.createdAt} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(receipts)
    .where(
      and(
        visible(principal),
        eq(receipts.subscriptionId, id),
        after
          ? sql`(${receipts.createdAt},${receipts.deliveryId})<(${after.at}::timestamptz,${after.id})`
          : undefined,
      ),
    )
    .orderBy(sql`${receipts.createdAt} DESC,${receipts.deliveryId} DESC`)
    .limit(limit + 1);

  if (rows.length === 0 && !after) {
    const [owned] = await tx
      .select({ id: intents.id })
      .from(intents)
      .where(
        and(
          eq(intents.ownerUserId, principal.owner),
          eq(intents.id, id),
          sql`(${intents.purpose}='attention' OR ${intents.issuerTokenId}=${principal.issuer})`,
        ),
      );

    if (!owned) return missing();
  }
  const last = rows[limit - 1];

  return privateJson({
    items: rows.slice(0, limit).map(compact),
    ...(rows.length > limit
      ? {
          nextCursor: encodeKeysetCursor(namespace, {
            version: 1,
            scope,
            at: last.stamp,
            upper: after?.upper ?? rows[0].stamp,
            id: last.deliveryId,
          }),
        }
      : {}),
  });
}

async function detail(
  tx: Db,
  principal: Principal,
  subscription: string,
  delivery: string,
) {
  const [item] = await tx
    .select(projection)
    .from(receipts)
    .where(
      and(
        visible(principal),
        eq(receipts.deliveryId, delivery),
        eq(receipts.subscriptionId, subscription),
      ),
    );

  return item ? privateJson(compact(item)) : missing();
}

// The transport has one job per target/outbox row. Allocate a new internal row,
// keeping the original public event ID, signature input and frozen payload.
async function queueReplay(tx: Db, prior: Row, deliveryId: string) {
  const [event] = await tx
    .select()
    .from(webhookEvents)
    .where(eq(webhookEvents.id, prior.eventId))
    .for("share");

  if (
    !event?.payload ||
    event.projectId ||
    event.runId ||
    event.data.ownerUserId !== prior.ownerUserId ||
    event.type !== prior.eventType
  )
    throw new MaisterError("CONFLICT", "Original delivery is unavailable");
  const publicId = prior.sourceReference.eventId ?? prior.eventId;
  const eventId = randomUUID();
  const now = new Date();

  // Already fanned out to the reviewed target. Never snapshot other recipients.
  await tx.insert(webhookEvents).values({
    id: eventId,
    type: event.type,
    data: {},
    payload: event.payload,
    occurredAt: event.occurredAt,
    fanoutAt: now,
  });
  await tx
    .update(webhookEvents)
    .set({ data: event.data })
    .where(eq(webhookEvents.id, eventId));
  await tx.insert(receipts).values({
    ...prior,
    deliveryId,
    eventId,
    sourceReference: { ...prior.sourceReference, eventId: publicId },
    state: "queued",
    replayOf: prior.deliveryId,
    attemptCount: 0,
    reason: null,
    createdAt: now,
    updatedAt: now,
  });
  await tx.insert(webhookDeliveries).values({
    id: deliveryId,
    eventId,
    subscriptionId: prior.targetId,
    connectionId: prior.connectionId,
    targetIntentRevision: prior.intentRevision,
    targetDestinationRevision: prior.destinationRevision,
    nextAttemptAt: now,
    idempotencyKey: idempotencyKey(prior.targetId, publicId),
  });
  await tx
    .update(attempts)
    .set({ replayAllowed: false })
    .where(eq(attempts.deliveryId, prior.deliveryId));
}

async function replay(
  tx: Db,
  p: Principal,
  id: string,
  delivery: string,
  body: z.infer<typeof expected>,
  key: string,
) {
  const [intent] = await tx
    .select()
    .from(intents)
    .where(and(eq(intents.id, id), eq(intents.ownerUserId, p.owner)))
    .for("share");

  if (!intent?.webhookSubscriptionId) return missing();
  if (
    !intent.enabled ||
    intent.connectionId !== body.connectionId ||
    intent.intentRevision !== body.intentRevision
  )
    return conflict();
  if (
    intent.issuerTokenId &&
    !(await lockNotificationAuthority(
      tx,
      p.owner,
      intent.issuerTokenId,
      intent.purpose,
    ))
  )
    return missing();
  const [target] = await tx
    .select()
    .from(destinations)
    .where(eq(destinations.id, intent.webhookSubscriptionId))
    .for("share");

  if (
    !target?.enabled ||
    target.destinationRevision !== body.destinationRevision
  )
    return conflict();
  const [prior] = await tx
    .select()
    .from(receipts)
    .where(
      and(
        visible(p),
        eq(receipts.subscriptionId, id),
        eq(receipts.deliveryId, delivery),
      ),
    )
    .for("update");

  if (
    !prior ||
    !(await lockNotificationSource(tx, delivery, p.owner, p.issuer))
  )
    return missing();
  if (
    prior.targetId !== target.id ||
    prior.connectionId !== body.connectionId ||
    prior.destinationRevision !== body.destinationRevision ||
    prior.intentRevision !== body.intentRevision ||
    prior.state !== "failed" ||
    prior.purpose !== intent.purpose
  )
    return conflict();
  const next = qualifiedNativeUUID(p.issuer, {
    kind: "externalNotificationDeliveryReplay",
    version: 1,
    destination: id + "/" + delivery,
    key,
  });
  const [duplicate] = await tx
    .select({ id: receipts.deliveryId })
    .from(receipts)
    .where(and(eq(receipts.deliveryId, next), eq(receipts.replayOf, delivery)));

  if (!duplicate) {
    const [guard] = await tx
      .select({ allowed: replayAllowed })
      .from(receipts)
      .where(eq(receipts.deliveryId, delivery));

    if (!guard?.allowed) return conflict();
    await queueReplay(tx, prior, next);
  }

  return detail(tx, p, id, next);
}

export function deliveryResponse(
  request: Request,
  locator: Locator,
  action: Operation,
) {
  const path =
    action === "resolve"
      ? "event-references/resolve"
      : "notification-subscriptions/[subscriptionId]/deliveries" +
        (locator.deliveryId ? "/[deliveryId]" : "") +
        (action === "replay" ? "/replay" : "");
  const endpoint = request.method + " /api/v1/ext/" + path;

  return handleOwnedExt(
    request,
    {
      scopeLabel:
        action === "resolve"
          ? "notifications:events"
          : "notifications:subscriptions",
      endpoint,
      method: request.method,
      publicCredentials: ["P"],
    },
    async ({ actor }) => {
      if (!actor.ownerUserId) return missing();
      const p = { owner: actor.ownerUserId, issuer: actor.tokenId };
      const body =
        action === "resolve" || action === "replay"
          ? await readBoundedJson(request, 4096)
          : null;

      return getDb().transaction(async (tx) => {
        if (
          !(await lockNotificationAuthority(
            tx,
            p.owner,
            p.issuer,
            action === "resolve" ? "reference" : "attention",
          ))
        )
          return missing();
        if (action === "resolve") {
          const input = probe.safeParse(body);

          if (!input.success)
            return privateJson(
              { code: "CONFIG", message: "Invalid event reference" },
              422,
            );
          const [row] = await tx
            .select({
              target: sql<unknown>`notification_reference_target(${p.owner},${p.issuer},${receipts.eventType},${receipts.sourceReference})`,
            })
            .from(receipts)
            .where(
              and(
                visible(p),
                eq(receipts.purpose, "reference"),
                eq(receipts.deliveryId, input.data.reference),
              ),
            );

          return row?.target ? privateJson(row.target) : missing();
        }
        const { subscriptionId: id, deliveryId: delivery } = locator;

        if (!id) return missing();
        if (action === "list") return page(tx, p, request, id);
        if (!delivery) return missing();
        if (action === "detail") return detail(tx, p, id, delivery);
        const input = expected.safeParse(body),
          key = operationKey.safeParse(request.headers.get("Idempotency-Key"));

        if (!input.success || !key.success)
          return privateJson(
            {
              code: "CONFIG",
              message:
                "Supply the original connection, revisions and Idempotency-Key",
            },
            422,
          );

        return replay(tx, p, id, delivery, input.data, key.data);
      });
    },
    (error) => privateErrorResponse(error, endpoint),
  );
}
