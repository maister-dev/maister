import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { NotificationSubscriptionRow } from "@/lib/db/schema";

import { randomBytes } from "node:crypto";

import { and, eq, lt } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

import { lockNotificationAuthority } from "./connection-authority";
import {
  insertPersonalTarget,
  cancelQueuedNotifications,
  deleteNotificationSubscription,
  updateNotificationSubscription,
  upsertNotificationSubscription,
  validateSubscriptionInput,
} from "./subscriptions";

import { getDb } from "@/lib/db/client";
import {
  ATTENTION_NOTIFICATION_TYPES,
  notificationDestinationReviews as reviews,
  notificationSubscriptions as intents,
  webhookSubscriptions as targets,
} from "@/lib/db/schema";
import { validatePersonalTarget } from "@/lib/webhooks/subscriptions";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";
import { contentDigest } from "@/lib/evaluations/digest";
import { privateJson, privateErrorResponse } from "@/lib/api/private-json";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { referenceEvents } from "@/lib/webhooks/taxonomy";
const previous = z
  .object({
    subscriptionId: z.string().uuid(),
    connectionId: z.string().uuid(),
    intentRevision: z.number().int().positive(),
    destinationRevision: z.number().int().positive(),
    purpose: z.enum(["attention", "reference"]),
    maskedDestination: z.string().max(256),
    enabled: z.boolean(),
    events: z.array(z.string()).optional(),
    projectIds: z.array(z.string().uuid()).optional(),
  })
  .strict();
const webhook = z
  .object({
    url: z.string().min(1).max(4096),
    signingSecretRef: z.string().max(256),
  })
  .strict();
const attention = {
  purpose: z.literal("attention"),
  webhook,
  eventTypes: z.array(z.enum(ATTENTION_NOTIFICATION_TYPES)).nonempty(),
};
const reference = {
  purpose: z.literal("reference"),
  webhook,
  eventTypes: z.array(z.enum(referenceEvents)).nonempty(),
  projectIds: z.array(z.string().uuid()).max(100).optional(),
};
const proposal = z.union([
  z.object({ action: z.literal("create"), ...attention }).strict(),
  z.object({ action: z.literal("create"), ...reference }).strict(),
  z.object({ action: z.literal("replace"), ...attention, previous }).strict(),
  z.object({ action: z.literal("replace"), ...reference, previous }).strict(),
  z.object({ action: z.enum(["disable", "delete"]), previous }).strict(),
]);

type Proposal = z.infer<typeof proposal>;
type Connection = z.infer<typeof previous>;
type Principal = { owner: string; issuer: string };
const conflict = (): never => {
  throw new MaisterError(
    "CONFLICT",
    "Review the current destination and confirm this change",
  );
};

function missing(): NextResponse {
  return privateJson(
    { code: "NOT_FOUND", message: "Subscription not found" },
    404,
  );
}
function denied(): never {
  throw new MaisterError("UNAUTHORIZED", "Subscription access unavailable");
}

async function connection(
  tx: Db,
  row: NotificationSubscriptionRow,
): Promise<Connection> {
  if (!row.webhookSubscriptionId || !row.connectionId) return conflict();
  const [target] = await tx
    .select()
    .from(targets)
    .where(
      and(
        eq(targets.id, row.webhookSubscriptionId),
        eq(targets.ownerUserId, row.ownerUserId),
        eq(targets.purpose, row.purpose),
      ),
    )
    .for("share");

  if (!target) return conflict();

  return {
    subscriptionId: row.id,
    connectionId: row.connectionId,
    purpose: row.purpose,
    enabled:
      row.enabled &&
      target.enabled &&
      row.intentRevision === target.destinationRevision,
    intentRevision: row.intentRevision,
    destinationRevision: target.destinationRevision,
    maskedDestination: new URL(target.url).hostname,
    events: row.filters?.events ?? row.eventTypes,
    ...(row.filters ? { projectIds: row.filters.projectIds } : {}),
  };
}
async function owned(tx: Db, owner: string, id: string) {
  const [intent] = await tx
    .select()
    .from(intents)
    .where(and(eq(intents.ownerUserId, owner), eq(intents.id, id)))
    .for("update");

  return intent;
}
async function list(tx: Db, owner: string, events: boolean) {
  const rows = await tx
    .select()
    .from(intents)
    .where(eq(intents.ownerUserId, owner))
    .orderBy(intents.id)
    .for("share");
  const items = [];

  for (const row of rows) {
    if (row.purpose === "reference" && !events) continue;
    if (row.transport === "webhook" && !row.heldReason)
      items.push(await connection(tx, row));
    else {
      const { id, eventTypes, transport, enabled, createdAt, updatedAt } = row;

      items.push({ id, eventTypes, transport, enabled, createdAt, updatedAt });
    }
  }

  return privateJson({ items, count: items.length });
}

function digest(input: Proposal): string {
  if ("webhook" in input)
    return contentDigest({
      ...input,
      eventTypes: [...input.eventTypes].sort(),
      ...(input.purpose === "reference"
        ? { projectIds: [...(input.projectIds ?? [])].sort() }
        : {}),
    });
  const {
    subscriptionId,
    connectionId,
    intentRevision,
    destinationRevision,
    purpose,
  } = input.previous;

  return contentDigest({
    action: input.action,
    subscriptionId,
    connectionId,
    intentRevision,
    destinationRevision,
    purpose,
  });
}
async function preview(tx: Db, principal: Principal, input: Proposal) {
  const consentDigest = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + 300000);
  const maskedDestination =
    "webhook" in input
      ? new URL(input.webhook.url).hostname
      : input.previous.maskedDestination;

  await tx.delete(reviews).where(lt(reviews.expiresAt, new Date()));
  await tx.insert(reviews).values({
    consentDigest,
    ownerUserId: principal.owner,
    issuerTokenId: principal.issuer,
    inputDigest: digest(input),
    expiresAt,
  });

  return privateJson({
    consentDigest,
    maskedDestination,
    expiresAt,
    impacts: [
      input.action === "create"
        ? "new_connection"
        : "cancel_queued_and_preserve_dispatched",
      ...("webhook" in input ? input.eventTypes : []),
    ],
  });
}

async function persist(
  tx: Db,
  { owner, issuer }: Principal,
  input: Proposal,
  current: NotificationSubscriptionRow | undefined,
) {
  if (input.action === "delete") {
    await deleteNotificationSubscription(
      owner,
      input.previous.subscriptionId,
      tx,
    );

    return null;
  }
  const target =
    "webhook" in input
      ? {
          webhook: input.webhook,
          purpose: input.purpose,
          enabled: true,
          issuerTokenId: issuer,
          eventTypes: input.purpose === "attention" ? input.eventTypes : [],
          filters:
            input.purpose === "reference"
              ? { events: input.eventTypes, projectIds: input.projectIds ?? [] }
              : undefined,
        }
      : null;

  if (input.action === "create" && target)
    return insertPersonalTarget(tx, owner, target);
  if (!current?.webhookSubscriptionId || !current.connectionId)
    return conflict();
  const [destination] = await tx
    .update(targets)
    .set({
      enabled: !!target,
      destinationRevision: current.intentRevision + 1,
      updatedAt: new Date(),
      ...(target
        ? {
            ...target.webhook,
            eventTypes: target.filters?.events ?? target.eventTypes,
          }
        : {}),
    })
    .where(
      and(
        eq(targets.id, current.webhookSubscriptionId),
        eq(targets.ownerUserId, owner),
        eq(targets.purpose, current.purpose),
      ),
    )
    .returning({ revision: targets.destinationRevision });

  if (!destination) return conflict();
  const [updated] = await tx
    .update(intents)
    .set({
      enabled: !!target,
      intentRevision: destination.revision,
      updatedAt: new Date(),
      ...(target
        ? {
            eventTypes: target.eventTypes,
            filters: target.filters,
            issuerTokenId: issuer,
          }
        : {}),
    })
    .where(eq(intents.id, current.id))
    .returning();

  await cancelQueuedNotifications(tx, current.connectionId);

  return updated;
}

type Action = "list" | "create" | "update" | "delete" | "preview";
async function change(
  tx: Db,
  principal: Principal,
  request: Request,
  action: Action,
  id: string | undefined,
  body: Record<string, unknown>,
) {
  const { owner, issuer } = principal;
  const current = id ? await owned(tx, owner, id) : undefined;

  if (id && !current) return missing();
  if (current?.transport === "web_push" && action === "delete") {
    await deleteNotificationSubscription(owner, current.id, tx);

    return new NextResponse(null, { status: 204 });
  }
  if (
    body.transport !== undefined &&
    action !== "preview" &&
    action !== "delete"
  ) {
    if (body.transport !== "web_push" || current?.transport === "webhook")
      return conflict();
    const push = validateSubscriptionInput(body);

    return current
      ? privateJson(
          await updateNotificationSubscription(owner, current.id, push, tx),
        )
      : privateJson(await upsertNotificationSubscription(owner, push, tx), 201);
  }
  const { consentDigest, ...raw } = body;

  if (action === "delete" && current) {
    const view = await connection(tx, current);

    if (
      request.headers.get("if-match") !== '"' + view.intentRevision + '"' ||
      request.headers.get("x-maister-destination-revision") !==
        String(view.destinationRevision)
    )
      return conflict();
    Object.assign(raw, { action: "delete", previous: view });
  }
  const parsed = proposal.safeParse(raw);

  if (!parsed.success || (action === "preview" && consentDigest !== undefined))
    throw new MaisterError("CONFIG", "Invalid subscription");
  const input = parsed.data;

  if (
    action !== "preview" &&
    (action === "update"
      ? !["replace", "disable"].includes(input.action)
      : input.action !== action)
  )
    return conflict();
  if ("webhook" in input) {
    validatePersonalTarget(input.webhook);
    if (new Set(input.eventTypes).size !== input.eventTypes.length)
      throw new MaisterError("CONFIG", "Duplicate event");
    if (
      input.purpose === "reference" &&
      input.projectIds?.length &&
      input.eventTypes.includes("initiative.hold_changed")
    )
      throw new MaisterError(
        "CONFIG",
        "initiative.hold_changed cannot be combined with projectIds",
      );
  }
  const purpose = "purpose" in input ? input.purpose : input.previous.purpose;

  if (
    purpose === "reference" &&
    !(await lockNotificationAuthority(tx, owner, issuer, purpose))
  )
    return denied();
  if (input.action !== "create") {
    const prior =
      current ?? (await owned(tx, owner, input.previous.subscriptionId));

    if (!prior) return missing();
    const actual = await connection(tx, prior);

    if (
      prior.purpose !== purpose ||
      contentDigest({ ...actual, ...input.previous }) !== contentDigest(actual)
    )
      return conflict();
  }
  if (action === "preview") return preview(tx, principal, input);
  const key =
    action === "delete"
      ? request.headers.get("x-maister-consent-digest")
      : consentDigest;

  if (typeof key !== "string" || !/^[a-f0-9]{64}$/u.test(key))
    return conflict();
  const [review] = await tx
    .select()
    .from(reviews)
    .where(
      and(
        eq(reviews.consentDigest, key),
        eq(reviews.ownerUserId, owner),
        eq(reviews.issuerTokenId, issuer),
      ),
    )
    .for("update");

  if (
    !review ||
    review.inputDigest !== digest(input) ||
    review.expiresAt.getTime() <= Date.now()
  )
    return conflict();
  if (review.consumedAt) {
    if (action !== "create" || !review.subscriptionId) return conflict();
    const prior = await owned(tx, owner, review.subscriptionId);

    if (!prior || prior.intentRevision !== 1) return conflict();

    const original = await connection(tx, prior);

    if (original.destinationRevision !== 1 || !original.enabled)
      return conflict();

    return privateJson(original, 201);
  }
  const result = await persist(tx, principal, input, current);

  await tx
    .update(reviews)
    .set({ consumedAt: new Date(), subscriptionId: result?.id ?? id })
    .where(eq(reviews.consentDigest, key));

  return result
    ? privateJson(await connection(tx, result), action === "create" ? 201 : 200)
    : new NextResponse(null, { status: 204 });
}

export function notificationResponse(
  request: Request,
  action: Action,
  id?: string,
) {
  const method = request.method;
  const endpoint =
    method +
    " /api/v1/ext/notification-subscriptions" +
    (id ? "/[subscriptionId]" : action === "preview" ? "/preview" : "");

  return handleOwnedExt(
    request,
    {
      publicCredentials: ["P"],
      scopeLabel: "notifications:subscriptions",
      method,
      endpoint,
    },
    async ({ actor }) => {
      if (!actor.ownerUserId) return denied();
      const owner = actor.ownerUserId,
        issuer = actor.tokenId;
      const raw: unknown =
        action === "list" || action === "delete"
          ? {}
          : await readBoundedJson(request, 32768);

      if (typeof raw !== "object" || !raw || Array.isArray(raw))
        throw new MaisterError("CONFIG", "Invalid subscription");

      return getDb().transaction(async (tx) => {
        if (!(await lockNotificationAuthority(tx, owner, issuer, "attention")))
          return denied();
        if (action === "list")
          return list(
            tx,
            owner,
            await lockNotificationAuthority(tx, owner, issuer, "reference"),
          );

        return change(
          tx,
          { owner, issuer },
          request,
          action,
          id,
          raw as Record<string, unknown>,
        );
      });
    },
    (error) =>
      isMaisterError(error) && error.code === "CONFIG"
        ? privateJson(
            {
              code: "CONFIG",
              message: "Invalid notification destination or request",
            },
            error.details?.reason === "json_body_too_large" ? 413 : 422,
          )
        : privateErrorResponse(error, endpoint),
  );
}
