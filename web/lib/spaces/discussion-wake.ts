import "server-only";

import type { Client, Notification } from "pg";

import pino from "pino";
import { z } from "zod";

import {
  createDbNotificationClient,
  registerDbShutdown,
} from "@/lib/db/client";

const log = pino({ name: "spaces.discussion-wake" });
const channel = "maister_space_discussion_wake";
const identifier = z.string().min(1);
const wakeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("discussion"), discussionId: identifier }),
  z.object({ kind: z.literal("viewer"), userId: identifier }),
  z.object({
    kind: z.literal("space_grant"),
    spaceId: identifier,
    userId: identifier,
  }),
  z.object({
    kind: z.literal("project_grant"),
    projectId: identifier,
    userId: identifier.nullable(),
  }),
]);

export type SpaceDiscussionWake = z.infer<typeof wakeSchema>;

type Subscriber = {
  wake: (hint: SpaceDiscussionWake) => void;
  lost: () => void;
};
type Listener = {
  client: Client;
  close: () => Promise<void>;
};
type Hub = {
  listener: Listener | null;
  starting: Promise<Listener> | null;
  subscribers: Set<Subscriber>;
};
const runtime = globalThis as typeof globalThis & {
  maisterSpaceDiscussionWake?: Hub;
};
const hub = (runtime.maisterSpaceDiscussionWake ??= {
  listener: null,
  starting: null,
  subscribers: new Set(),
});

function receive(notification: Notification): void {
  if (notification.channel !== channel || !notification.payload) return;
  try {
    const hint = wakeSchema.parse(JSON.parse(notification.payload));

    for (const subscriber of hub.subscribers) subscriber.wake(hint);
  } catch (err) {
    // A malformed hint cannot safely invalidate a projection. Reconnect and replay.
    log.warn({ err }, "invalid Space discussion notification");
    for (const subscriber of hub.subscribers) subscriber.lost();
  }
}

async function startListener(): Promise<Listener> {
  const client = createDbNotificationClient("maister-space-discussion");
  let unregister: (() => void) | undefined;
  const close = async (): Promise<void> => {
    if (hub.listener?.client !== client) return;
    hub.listener = null;
    unregister?.();
    await client.end();
  };
  const interrupt = (err?: Error): void => {
    if (hub.listener?.client !== client) return;
    log.warn({ err }, "Space discussion notification listener disconnected");
    for (const subscriber of hub.subscribers) subscriber.lost();
    void close().catch((closeError: unknown) =>
      log.warn({ err: closeError }, "Space discussion listener close failed"),
    );
  };

  client.on("notification", receive);
  client.on("error", interrupt);
  client.on("end", interrupt);
  try {
    await client.connect();
    await client.query("LISTEN maister_space_discussion_wake");
    const listener = { client, close };

    hub.listener = listener;
    unregister = registerDbShutdown(async () => {
      for (const subscriber of hub.subscribers) subscriber.lost();
      await close();
    });

    return listener;
  } catch (err) {
    await client.end();
    throw err;
  }
}

/** LISTEN is active before a subscriber loads its authoritative replay snapshot. */
export async function subscribeSpaceDiscussionWake(
  wake: Subscriber["wake"],
  lost: Subscriber["lost"],
): Promise<() => Promise<void>> {
  const subscriber = { wake, lost };

  hub.subscribers.add(subscriber);
  try {
    if (!hub.listener) {
      hub.starting ??= startListener().finally(() => {
        hub.starting = null;
      });
      await hub.starting;
    }
  } catch (err) {
    hub.subscribers.delete(subscriber);
    throw err;
  }

  return async () => {
    hub.subscribers.delete(subscriber);
    if (hub.subscribers.size === 0) await hub.listener?.close();
  };
}
