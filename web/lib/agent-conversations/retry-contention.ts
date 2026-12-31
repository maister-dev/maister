import "server-only";

import { setTimeout as delay } from "node:timers/promises";

import pino from "pino";

import { pgErrorOf } from "@/lib/db/pg-error";

import { conversationRefusal, type ConversationRefusal } from "./http-errors";

const log = pino({
  name: "private-agent-contention",
  level: process.env.LOG_LEVEL ?? "info",
});

/** Retry transient PostgreSQL NOWAIT (`55P03`) lock contention and map exhaustion to a typed 409. */
export async function retrySourceContention<T>(
  operation: () => Promise<T>,
  exhaustedReason: ConversationRefusal = "version_conflict",
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (pgErrorOf(error)?.code !== "55P03") throw error;
      log.warn(
        { attempt, exhaustedReason },
        "Deferred private conversation read while source is locked",
      );
      if (attempt >= 3) throw conversationRefusal(exhaustedReason);
      await delay(25 * attempt);
    }
  }
}

export function hiddenConversation(): never {
  throw conversationRefusal("conversation_resource_not_found");
}
