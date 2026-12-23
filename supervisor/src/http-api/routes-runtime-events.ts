import type { RuntimeEventSpan } from "../runtime-events";
import type { HttpApiContext } from "./context";

import { z } from "zod";

import {
  RuntimeEventAckSchema,
  RuntimeEventSequenceSchema,
  RuntimeEventSpanQuerySchema,
} from "../runtime-events";
import { SupervisorError } from "../types";

import {
  parseRuntimeEventCursor,
  runtimeEventSupervisorError,
  waitForRuntimeEventAppend,
} from "./context";

export function registerRuntimeEventRoutes(ctx: HttpApiContext): void {
  const { app, hostState, logger, runtimeEventSubscribers } = ctx;

  // Stage B host-global outbox transport. `Last-Event-ID` is an exclusive
  // decimal sequence cursor. One connection pages durable SQLite rows until an
  // empty page, then receives committed appends live; a socket that stops
  // draining pauses the subscriber instead of closing it (ADR-167 amendment
  // 2026-09-25), so the outbox — not host memory — is the buffer.
  app.get("/runtime-events", (req, reply) => {
    const afterSequence = parseRuntimeEventCursor(req.headers["last-event-id"]);
    const streamId = hostState.getRuntimeEventStreamId();
    let firstPage: ReturnType<typeof hostState.runtimeEventsAfter>;

    // Read before the headers so a lost floor or a replaced stream still
    // answers 409 instead of an empty 200 stream.
    try {
      firstPage = hostState.runtimeEventsAfter(streamId, afterSequence, 500);
    } catch (error) {
      throw runtimeEventSupervisorError(error);
    }

    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.flushHeaders();
    const subscriber = runtimeEventSubscribers.open({
      streamId,
      afterSequence,
      firstPage,
      source: {
        page: (cursor) => hostState.runtimeEventsAfter(streamId, cursor, 500),
        subscribe: (listener) => hostState.subscribeRuntimeEvents(listener),
      },
      sink: reply.raw,
    });

    req.raw.once("close", () => subscriber.close("disconnect"));
    logger.info(
      { streamId, afterSequence, replayCount: firstPage.length },
      "runtime-event-stream-opened",
    );
  });

  app.get("/runtime-events/page", async (req, reply) => {
    if (req.raw.socket.remoteAddress !== undefined) {
      reply.status(404).send();

      return;
    }
    const cursor = z
      .strictObject({
        streamId: z.guid().optional(),
        afterSequence: RuntimeEventSequenceSchema.optional(),
      })
      .safeParse(req.query);

    if (!cursor.success)
      throw new SupervisorError(
        "PRECONDITION",
        "Invalid runtime event page cursor",
        {
          details: { reason: "invalid_event_sequence" },
        },
      );
    const streamId = hostState.getRuntimeEventStreamId();

    if (cursor.data.streamId && cursor.data.streamId !== streamId)
      throw new SupervisorError(
        "PRECONDITION",
        "Runtime event page names a different stream",
        {
          details: { reason: "stream_identity_conflict" },
        },
      );
    const afterSequence = cursor.data.afterSequence ?? null;

    try {
      let page = hostState.runtimeEventsAfter(streamId, afterSequence);

      // Both the empty read and subscription run synchronously on the store's
      // writer process. After wake, read the authoritative SQLite page again.
      if (page.length === 0) {
        await waitForRuntimeEventAppend(hostState, streamId, reply.raw);
        if (reply.raw.destroyed) return reply;
        page = hostState.runtimeEventsAfter(streamId, afterSequence);
      }

      return { streamId, events: page.map((row) => row.envelope) };
    } catch (error) {
      throw runtimeEventSupervisorError(error);
    }
  });

  // ADR-167 D5 amendment: the same retained envelopes the SSE replay serves,
  // as one bounded JSON page. No command filter — contiguity and source
  // binding are only provable over the whole range — and no ACK or prune.
  app.get("/runtime-events/span", async (req, reply) => {
    const query = RuntimeEventSpanQuerySchema.safeParse(req.query);

    if (!query.success)
      throw new SupervisorError(
        "PRECONDITION",
        "runtime event span must name a stream and satisfy after < through",
        { details: { reason: "invalid_event_span" } },
      );
    const { streamId, after, through } = query.data;
    let page: ReturnType<typeof hostState.runtimeEventsInRange>;

    try {
      page = hostState.runtimeEventsInRange(streamId, after, through, 500);
    } catch (error) {
      const failure = runtimeEventSupervisorError(error);

      // A range the host promises to retain but cannot read is a storage
      // fault, never a protocol one: the manager falls back to canonical
      // ingest. The cause rides along so the error handler still marks a
      // failed SQLite store unavailable.
      if (failure.code !== "ACP_PROTOCOL") throw failure;
      throw new SupervisorError("EXECUTOR_UNAVAILABLE", failure.message, {
        cause: error,
        details: { reason: "runtime_storage_unavailable" },
      });
    }
    const body: RuntimeEventSpan =
      page.state === "unavailable"
        ? {
            streamId,
            after,
            through,
            state: "unavailable",
            reason: page.reason,
            nextAfter: null,
            events: [],
          }
        : page.nextAfter === null
          ? {
              streamId,
              after,
              through,
              state: "complete",
              nextAfter: null,
              events: page.events.map(
                (event) => event.envelope as RuntimeEventSpan["events"][number],
              ),
            }
          : {
              streamId,
              after,
              through,
              state: "partial",
              nextAfter: page.nextAfter,
              events: page.events.map(
                (event) => event.envelope as RuntimeEventSpan["events"][number],
              ),
            };

    if (page.state === "unavailable")
      logger.warn(
        { reason: page.reason, after, through },
        "runtime-event-span-unavailable",
      );
    reply.status(200).send(body);
  });

  app.post("/runtime-events/ack", async (req, reply) => {
    const parsed = RuntimeEventAckSchema.safeParse(req.body);

    if (!parsed.success) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime event acknowledgement has an invalid stream or sequence",
        { details: { reason: "invalid_event_sequence" } },
      );
    }
    const currentStreamId = hostState.getRuntimeEventStreamId();

    if (parsed.data.streamId !== currentStreamId) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime event acknowledgement names a different host stream",
        { details: { reason: "stream_identity_conflict" } },
      );
    }

    try {
      const acknowledgedThrough = hostState.ackRuntimeEvents(
        parsed.data.streamId,
        parsed.data.throughSequence,
      );

      logger.info(
        {
          streamId: parsed.data.streamId,
          throughSequence: parsed.data.throughSequence,
          acknowledgedThrough,
          queueDepth: hostState.runtimeEventOutboxStats().unacknowledgedCount,
        },
        "runtime-event-acknowledged",
      );
      reply.status(200).send({
        streamId: parsed.data.streamId,
        acknowledgedThrough,
      });
    } catch (error) {
      throw runtimeEventSupervisorError(error);
    }
  });
}
