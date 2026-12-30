import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ThreadOwner } from "./citations";

import { NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { readAuthorizedThread } from "./citations";
import { conversationRefusal } from "./http-errors";
import { readConversationQuery } from "./http-input";
import { attachmentState } from "./projection";
import { expectedVersion } from "./requests";
import { subscribeConversationWake } from "./stream-wake";

import { streamAbortSignal } from "@/lib/api/stream-abort-signal";

const log = pino({
  name: "conversation-stream",
  level: process.env.LOG_LEVEL ?? "info",
});
const encode = new TextEncoder();
const query = z.strictObject({ lastEventId: z.string().optional() });

function parseCursor(request: Request): bigint | null {
  const { lastEventId } = readConversationQuery(request, query);
  const value = request.headers.get("Last-Event-ID") ?? lastEventId;
  if (value === undefined) return null;
  if (!expectedVersion.safeParse(value).success)
    throw conversationRefusal("invalid_cursor");
  return BigInt(value);
}

function snapshot(db: Db, owner: ThreadOwner) {
  return db.transaction(async (tx) => {
    const { thread } = await readAuthorizedThread(tx, owner);
    return {
      version: thread.version,
      state: await attachmentState(tx, thread),
    };
  });
}

function dataFrame(cursor: bigint | null, current: bigint, resync: boolean) {
  const version = String(current);
  const reason = resync
    ? "authority_resync"
    : cursor === null
      ? "cursor_missing"
      : cursor > current
        ? "cursor_ahead"
        : cursor + 1n < current
          ? "cursor_stale"
          : null;
  if (reason) return { type: "conversation.reset", version, reason };
  if (cursor !== current) return { type: "conversation.changed", version };
  return null;
}

/** A wake is an invalidation only. Coalesce races and reauthorize the full
 * dependency closure before each pointer, even a heartbeat after a lost wake. */
export async function openConversationStream(
  db: Db,
  owner: ThreadOwner,
  request: Request,
): Promise<NextResponse> {
  const stop = new AbortController();
  const signal = streamAbortSignal(request, stop.signal);
  let output: ReadableStreamDefaultController<Uint8Array> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let cursor: bigint | null;
  let attachment: string;
  let changed = true;
  let authority = false;
  let beat = false;
  let running = false;
  let demanded = false;
  let closed = false;
  let dispose: (() => Promise<void>) | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(quiet);
    signal.removeEventListener("abort", close);
    output?.close();
    void dispose?.().catch(() =>
      log.warn({ reason: "unsubscribe_failed" }, "Private stream closed"),
    );
  };
  const restartQuietTimer = () => {
    clearTimeout(quiet);
    quiet = setTimeout(close, 300_000);
  };

  async function refresh(): Promise<void> {
    if (closed || !output || running) return;
    running = true;
    try {
      while (changed && !closed) {
        changed = false;
        const current = await snapshot(db, owner);
        if (closed || changed) continue;
        authority ||= attachment !== current.state;
        attachment = current.state;
        if (!demanded) continue;
        const data = dataFrame(cursor, current.version, authority);
        if (!data && !beat) continue;
        const payload = data ?? { type: "conversation.heartbeat" };
        const id = data ? "id: " + data.version + "\n" : "";
        if (data) {
          cursor = current.version;
          authority = false;
          restartQuietTimer();
          if (data.reason)
            log.info(
              { reason: data.reason },
              "Private conversation stream reset",
            );
        }
        beat = false;
        demanded = false;
        output.enqueue(
          encode.encode(
            id +
              "event: " +
              payload.type +
              "\ndata: " +
              JSON.stringify(payload) +
              "\n\n",
          ),
        );
      }
    } catch {
      log.warn(
        { reason: "authorization_or_read_failed" },
        "Private conversation stream closed",
      );
      close();
    } finally {
      running = false;
    }
  }
  const wake = () => {
    changed = true;
    void refresh();
  };
  dispose = await subscribeConversationWake({
    owner,
    wake(kind) {
      authority ||= kind === "authority";
      wake();
    },
    lost: () => stop.abort(),
  });
  try {
    // Subscribe first so commits racing the handshake schedule a second read.
    const initial = await snapshot(db, owner);
    cursor = parseCursor(request);
    attachment = initial.state;
    if (signal.aborted)
      throw conversationRefusal("conversation_resource_not_found");
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          output = controller;
          signal.addEventListener("abort", close, { once: true });
          restartQuietTimer();
          heartbeat = setInterval(() => {
            beat = true;
            wake();
          }, 15_000);
        },
        pull() {
          demanded = true;
          wake();
        },
        cancel() {
          output = undefined;
          stop.abort();
        },
      },
      { highWaterMark: 0 },
    );
    return new NextResponse(body, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "private, no-cache, no-store, no-transform",
        Vary: "Cookie, Authorization",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    close();
    throw error;
  }
}
