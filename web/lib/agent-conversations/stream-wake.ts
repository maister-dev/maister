import "server-only";

import type { ThreadOwner } from "./citations";

import pino from "pino";
import { z } from "zod";

import {
  createDbNotificationClient,
  registerDbShutdown,
} from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";

const log = pino({ name: "conversation-wake" });
const id = z.string().min(1);
const hint = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("thread"), conversationId: id }),
  z.strictObject({ kind: z.literal("viewer"), userId: id }),
  z.strictObject({ kind: z.literal("member"), userId: id, projectId: id }),
  z.strictObject({ kind: z.literal("project"), projectId: id }),
  z.strictObject({ kind: z.literal("agent"), agentId: id }),
  z.strictObject({ kind: z.literal("attachment"), projectId: id, agentId: id }),
]);

type Subscriber = {
  owner: ThreadOwner;
  wake: (kind: "revision" | "authority") => void;
  lost: () => void;
};

function listen() {
  const client = createDbNotificationClient(
    "maister-private-conversation",
    5000,
  );
  const subscribers = new Set<Subscriber>();
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closing) return closing;
    unregister();
    if (hub.current?.subscribers === subscribers) hub.current = undefined;
    closing = Promise.resolve().then(() => client.end());
    for (const subscriber of subscribers) subscriber.lost();
    subscribers.clear();
    return closing;
  };
  const interrupted = () => {
    void close().catch(() =>
      log.warn({ reason: "close_failed" }, "Private wake listener closed"),
    );
  };
  const unregister = registerDbShutdown(close);
  client.on("error", interrupted);
  client.on("end", interrupted);
  client.on("notification", (message) => {
    if (message.channel !== "maister_conversation_wake") return;
    try {
      const parsed = hint.parse(JSON.parse(message.payload ?? ""));
      for (const { owner, wake } of subscribers) {
        if ("userId" in parsed && parsed.userId !== owner.userId) continue;
        if ("agentId" in parsed && parsed.agentId !== owner.agentId) continue;
        if ("projectId" in parsed && parsed.projectId !== owner.projectId)
          continue;
        if (
          "conversationId" in parsed &&
          parsed.conversationId !== owner.conversationId
        )
          continue;
        wake(parsed.kind === "thread" ? "revision" : "authority");
      }
    } catch {
      log.warn(
        { reason: "malformed_hint" },
        "Private wake listener interrupted",
      );
      interrupted();
    }
  });
  const ready = client
    .connect()
    .then(() => client.query("LISTEN maister_conversation_wake"));
  return { subscribers, ready, close };
}

type Hub = { current?: ReturnType<typeof listen> };
const runtime = globalThis as typeof globalThis & {
  maisterConversationWake?: Hub;
};
const hub: Hub = (runtime.maisterConversationWake ??= {});

/** Share one autocommit LISTEN connection across all private readers in this process. */
export async function subscribeConversationWake(
  subscriber: Subscriber,
): Promise<() => Promise<void>> {
  const listener = (hub.current ??= listen());
  listener.subscribers.add(subscriber);
  try {
    await listener.ready;
    if (hub.current !== listener)
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Conversation wake interrupted during setup",
        { details: { reason: "execution_host_unavailable" } },
      );
  } catch (error) {
    try {
      await listener.close();
    } catch {
      log.warn({ reason: "close_failed" }, "Private wake listener closed");
    }
    throw error;
  }
  return async () => {
    listener.subscribers.delete(subscriber);
    if (listener.subscribers.size === 0) await listener.close();
  };
}
