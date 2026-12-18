import "server-only";

/**
 * Per-user notification subscriptions and push endpoints (ADR-173 D9,
 * `NTF-06`, `NTF-07`).
 *
 * EVERY function here takes the owner as its FIRST argument, resolved by the
 * caller from `auth-context`. There is no function that accepts an owner from a
 * request body, because D9's rule is only enforceable if the unsafe shape does
 * not exist: an unknown id answers "not found" rather than "forbidden", so the
 * API never confirms that another user's row exists.
 */

import type { Db } from "@/lib/execution-host/db";
import type {
  AttentionNotificationType,
  NotificationSubscriptionRow,
  NotificationTransport,
} from "@/lib/db/schema";

import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import {
  ATTENTION_NOTIFICATION_TYPES,
  notificationSubscriptions,
  webhookSubscriptions,
  NOTIFICATION_TRANSPORTS,
  pushSubscriptions,
} from "@/lib/db/schema";
import { validatePersonalTarget } from "@/lib/webhooks/subscriptions";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "notifications-subscriptions",
  level: process.env.LOG_LEVEL ?? "info",
});

export interface NotificationSubscriptionDto {
  id: string;
  eventTypes: AttentionNotificationType[];
  transport: NotificationTransport;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationSubscriptionInput {
  eventTypes: AttentionNotificationType[];
  transport: NotificationTransport;
  enabled?: boolean;
  /**
   * Required when `transport` is `webhook` and meaningless otherwise: the
   * destination the four `attention.*` events are POSTed to, and the `env:NAME`
   * reference the body is signed with. A secret VALUE never appears here.
   */
  webhook?: WebhookTargetInput;
}

export interface WebhookTargetInput {
  url: string;
  signingSecretRef: string;
}

const PERSONAL_TARGET_NAME = "Personal notifications";

const TYPE_SET: ReadonlySet<string> = new Set(ATTENTION_NOTIFICATION_TYPES);
const TRANSPORT_SET: ReadonlySet<string> = new Set(NOTIFICATION_TRANSPORTS);

function toDto(row: NotificationSubscriptionRow): NotificationSubscriptionDto {
  return {
    id: row.id,
    eventTypes: row.eventTypes,
    transport: row.transport,
    enabled: row.enabled,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * `NTF-08` at the API edge. The four `attention.*` types are the only ones a
 * subscription may name; anything else — including a real webhook event type
 * like `run.done` — is refused `CONFIG`, because a per-event subscription is the
 * fatigue anti-pattern the decision forbids rather than a configuration the
 * product supports.
 */
export function validateSubscriptionInput(
  input: unknown,
): NotificationSubscriptionInput {
  const body = (input ?? {}) as Record<string, unknown>;

  if ("ownerUserId" in body || "owner" in body || "userId" in body) {
    // D9: refused, not ignored. Silently dropping it would let a caller believe
    // they had set an owner.
    throw new MaisterError(
      "CONFIG",
      "owner comes from the authenticated context; remove it from the body",
    );
  }

  const transport = body.transport;

  if (typeof transport !== "string" || !TRANSPORT_SET.has(transport)) {
    throw new MaisterError(
      "CONFIG",
      `transport must be one of ${NOTIFICATION_TRANSPORTS.join(" | ")}`,
    );
  }

  const types = body.eventTypes;

  if (!Array.isArray(types) || types.length === 0) {
    throw new MaisterError("CONFIG", "eventTypes must be a non-empty array");
  }

  const unknown = types.filter(
    (t) => typeof t !== "string" || !TYPE_SET.has(t),
  );

  if (unknown.length > 0) {
    throw new MaisterError(
      "CONFIG",
      `eventTypes may only name ${ATTENTION_NOTIFICATION_TYPES.join(" | ")}`,
    );
  }

  const enabled = body.enabled;

  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw new MaisterError("CONFIG", "enabled must be a boolean");
  }

  return {
    // De-duplicated and ordered by the canonical list, so two equivalent
    // requests store byte-identical rows.
    eventTypes: ATTENTION_NOTIFICATION_TYPES.filter((t) =>
      (types as string[]).includes(t),
    ) as AttentionNotificationType[],
    transport: transport as NotificationTransport,
    enabled,
    webhook: parseWebhookTarget(transport, body.webhook),
  };
}

/**
 * A `webhook` intent without a destination is an intent nothing can honour, so
 * the destination is REQUIRED at the edge rather than discovered to be missing
 * at fan-out. Only the shape is checked here: the URL's egress policy
 * (ADR-077) and the `env:NAME` rule belong to the webhook service, which
 * enforces them for every writer rather than for this one.
 */
function parseWebhookTarget(
  transport: string,
  raw: unknown,
): WebhookTargetInput | undefined {
  if (transport !== "webhook") {
    if (raw !== undefined) {
      throw new MaisterError(
        "CONFIG",
        "webhook is only meaningful for transport 'webhook'",
      );
    }

    return undefined;
  }

  const target = (raw ?? {}) as Record<string, unknown>;

  if (typeof target.url !== "string" || target.url.length === 0) {
    throw new MaisterError(
      "CONFIG",
      "transport 'webhook' requires webhook.url",
    );
  }
  if (
    typeof target.signingSecretRef !== "string" ||
    target.signingSecretRef.length === 0
  ) {
    throw new MaisterError(
      "CONFIG",
      "transport 'webhook' requires webhook.signingSecretRef",
    );
  }

  return { url: target.url, signingSecretRef: target.signingSecretRef };
}

export async function listNotificationSubscriptions(
  ownerUserId: string,
  db?: Db,
): Promise<NotificationSubscriptionDto[]> {
  const client: Db = db ?? getDb();
  const rows = (await client
    .select()
    .from(notificationSubscriptions)
    .where(eq(notificationSubscriptions.ownerUserId, ownerUserId))
    .orderBy(
      notificationSubscriptions.transport,
    )) as NotificationSubscriptionRow[];

  return rows.map(toDto);
}

/** Only Web Push has a single intent across all browsers. */
export async function upsertNotificationSubscription(
  ownerUserId: string,
  input: NotificationSubscriptionInput,
  db?: Db,
): Promise<NotificationSubscriptionDto> {
  const client: Db = db ?? getDb();

  if (input.transport !== "web_push")
    throw new MaisterError(
      "CONFLICT",
      "A reviewed personal destination is required",
    );
  const [row] = (await client
    .insert(notificationSubscriptions)
    .values({
      id: randomUUID(),
      ownerUserId,
      transport: input.transport,
      eventTypes: input.eventTypes,
      enabled: input.enabled ?? true,
    })
    .onConflictDoUpdate({
      target: [
        notificationSubscriptions.ownerUserId,
        notificationSubscriptions.transport,
      ],
      targetWhere: sql`transport='web_push'`,
      set: {
        eventTypes: input.eventTypes,
        enabled: input.enabled ?? true,
        updatedAt: new Date(),
      },
    })
    .returning()) as NotificationSubscriptionRow[];

  log.info(
    { ownerUserId, transport: input.transport, id: row.id },
    "notification subscription upserted",
  );

  return toDto(row);
}

/**
 * `NTF-07`: another owner's id is indistinguishable from a nonexistent one.
 */
export async function updateNotificationSubscription(
  ownerUserId: string,
  id: string,
  input: NotificationSubscriptionInput,
  db?: Db,
): Promise<NotificationSubscriptionDto | null> {
  const client: Db = db ?? getDb();

  return client.transaction(async (tx: Db) => {
    const owned = and(
      eq(notificationSubscriptions.id, id),
      eq(notificationSubscriptions.ownerUserId, ownerUserId),
    );
    const [row] = await tx
      .select()
      .from(notificationSubscriptions)
      .where(owned)
      .for("update");

    if (!row) return null;
    if (row.transport !== input.transport || row.transport !== "web_push")
      throw new MaisterError(
        "CONFLICT",
        "Transport changes require a separate reviewed destination",
      );
    const rows = await tx
      .update(notificationSubscriptions)
      .set({
        eventTypes: input.eventTypes,
        enabled: input.enabled ?? true,
        updatedAt: new Date(),
        intentRevision: row.intentRevision + 1,
      })
      .where(owned)
      .returning();

    return toDto(rows[0]);
  });
}

export async function deleteNotificationSubscription(
  ownerUserId: string,
  id: string,
  db?: Db,
): Promise<boolean> {
  const client: Db = db ?? getDb();

  return client.transaction(async (tx) => {
    const owned = and(
      eq(notificationSubscriptions.ownerUserId, ownerUserId),
      eq(notificationSubscriptions.id, id),
    );
    const [intent] = await tx
      .select()
      .from(notificationSubscriptions)
      .where(owned)
      .for("update");

    if (!intent) return false;
    if (intent.webhookSubscriptionId && intent.connectionId) {
      await tx
        .update(webhookSubscriptions)
        .set({ enabled: false, updatedAt: new Date() })
        .where(
          and(
            eq(webhookSubscriptions.ownerUserId, ownerUserId),
            eq(webhookSubscriptions.id, intent.webhookSubscriptionId),
            eq(webhookSubscriptions.purpose, intent.purpose),
          ),
        );
      await cancelQueuedNotifications(tx, intent.connectionId);
    }
    await tx.delete(notificationSubscriptions).where(owned);

    return true;
  });
}

export async function cancelQueuedNotifications(
  tx: Db,
  connectionId: string,
): Promise<void> {
  await tx.execute(sql`UPDATE notification_delivery_receipts SET state='cancelled',reason='destination_changed',updated_at=now()
    WHERE connection_id=${connectionId} AND state='queued'`);
}

export interface PushEndpointInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  expirationTime?: number | null;
}

/**
 * Registers a browser push endpoint. Idempotent on `(owner, endpoint)` — the
 * same browser re-subscribing after a service-worker update must not accumulate
 * rows, or one notification would arrive several times.
 *
 * `endpoint` and the keys are stored OPAQUE: never parsed for routing, never
 * used to derive a host, never logged.
 */
export async function registerPushEndpoint(
  ownerUserId: string,
  input: PushEndpointInput,
  db?: Db,
): Promise<{ id: string }> {
  const client: Db = db ?? getDb();
  const [row] = (await client
    .insert(pushSubscriptions)
    .values({
      id: randomUUID(),
      ownerUserId,
      endpoint: input.endpoint,
      p256dh: input.p256dh,
      auth: input.auth,
      expirationTime: input.expirationTime ?? null,
    })
    .onConflictDoUpdate({
      target: [pushSubscriptions.ownerUserId, pushSubscriptions.endpoint],
      set: {
        p256dh: input.p256dh,
        auth: input.auth,
        expirationTime: input.expirationTime ?? null,
        updatedAt: new Date(),
      },
    })
    .returning({ id: pushSubscriptions.id })) as Array<{ id: string }>;

  // The endpoint is a bearer capability for pushing to that browser; only the
  // row id is ever logged.
  log.info(
    { ownerUserId, pushSubscriptionId: row.id },
    "push endpoint registered",
  );

  return row;
}

/**
 * Register this browser AND record that its owner wants web push (`NTF-04`).
 *
 * Fan-out needs BOTH rows: `push_subscriptions` says where to send, and an
 * enabled `notification_subscriptions` row for `web_push` says whether to send
 * at all. The account panel has one "Enable" control, so creating only the
 * endpoint left every UI opt-in silently undeliverable — the endpoint existed,
 * the intent never did, and the `EXISTS` in the fanout query matched nothing.
 *
 * The intent names all four `attention.*` types, which is the ENTIRE permitted
 * surface: ADR-173 D6 already caps triggers at decision deltas plus the digest,
 * so this is not a broad default, it is the only one the decision allows.
 *
 * One transaction: a half-enabled opt-in is the state this function exists to
 * make unrepresentable. Re-enabling is idempotent — the endpoint upserts on
 * `(owner, endpoint)` and the intent on `(owner, transport)`.
 */
export async function enablePushForOwner(
  ownerUserId: string,
  input: PushEndpointInput,
  db?: Db,
): Promise<{ id: string }> {
  const client: Db = db ?? getDb();

  return client.transaction(async (tx: Db) => {
    const registered = await registerPushEndpoint(ownerUserId, input, tx);

    await upsertNotificationSubscription(
      ownerUserId,
      {
        eventTypes: [...ATTENTION_NOTIFICATION_TYPES],
        transport: "web_push",
        enabled: true,
      },
      tx,
    );

    return registered;
  });
}

export interface PersonalTarget {
  webhook: WebhookTargetInput;
  purpose: "attention" | "reference";
  eventTypes: AttentionNotificationType[];
  filters?: { events: string[]; projectIds: string[] };
  issuerTokenId?: string;
  enabled: boolean;
}

export async function insertPersonalTarget(
  tx: Db,
  ownerUserId: string,
  input: PersonalTarget,
): Promise<NotificationSubscriptionRow> {
  const { webhook, purpose, eventTypes, filters, enabled, issuerTokenId } =
    input;

  validatePersonalTarget(webhook);
  const targetId = randomUUID();

  await tx.insert(webhookSubscriptions).values({
    id: targetId,
    ownerUserId,
    name: PERSONAL_TARGET_NAME,
    ...webhook,
    purpose,
    eventTypes: filters?.events ?? eventTypes,
    enabled,
  });
  const [intent] = await tx
    .insert(notificationSubscriptions)
    .values({
      id: randomUUID(),
      ownerUserId,
      transport: "webhook",
      webhookSubscriptionId: targetId,
      connectionId: randomUUID(),
      purpose,
      eventTypes,
      filters,
      enabled,
      issuerTokenId,
    })
    .returning();

  log.info(
    {
      connectionId: intent.connectionId,
      revision: intent.intentRevision,
      purpose,
    },
    "personal destination paired",
  );

  return intent;
}

export async function enableWebhookForOwner(
  ownerUserId: string,
  input: NotificationSubscriptionInput,
  db: Db = getDb(),
): Promise<NotificationSubscriptionDto> {
  const { webhook } = input;

  if (!webhook || input.transport !== "webhook")
    throw new MaisterError("CONFIG", "Webhook destination required");

  return db.transaction(async (tx) =>
    toDto(
      await insertPersonalTarget(tx, ownerUserId, {
        webhook,
        purpose: "attention",
        eventTypes: input.eventTypes,
        enabled: input.enabled ?? true,
      }),
    ),
  );
}

export async function deletePushEndpoint(
  ownerUserId: string,
  endpoint: string,
  db?: Db,
): Promise<boolean> {
  const client: Db = db ?? getDb();
  const rows = (await client
    .delete(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.ownerUserId, ownerUserId),
        eq(pushSubscriptions.endpoint, endpoint),
      ),
    )
    .returning({ id: pushSubscriptions.id })) as Array<{ id: string }>;

  return rows.length > 0;
}

export async function countPushEndpoints(
  ownerUserId: string,
  db?: Db,
): Promise<number> {
  const client: Db = db ?? getDb();
  const rows = (await client
    .select({ id: pushSubscriptions.id })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.ownerUserId, ownerUserId))) as Array<{
    id: string;
  }>;

  return rows.length;
}
