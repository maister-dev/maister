import type { ServerResponse } from "node:http";
import type { FastifyInstance } from "fastify";
import type { Logger } from "pino";
import type { HostState } from "./host-state";
import type { RuntimeEventSubscribers } from "./runtime-event-subscribers";

import { z } from "zod";

import { runtimeEventSupervisorError } from "./http-route-helpers";
import {
  RuntimeEventAckSchema,
  RuntimeEventSequenceSchema,
  RuntimeEventSpanQuerySchema,
  type RuntimeEventSpan,
} from "./runtime-events";
import { SupervisorError } from "./types";

function parseRuntimeEventCursor(
  header: string | string[] | undefined,
): string | null {
  if (header === undefined) return null;
  if (Array.isArray(header)) {
    throw new SupervisorError(
      "PRECONDITION",
      "Last-Event-ID must be one canonical decimal cursor",
      { details: { reason: "invalid_event_sequence" } },
    );
  }
  const parsed = RuntimeEventSequenceSchema.safeParse(header);

  if (!parsed.success) {
    throw new SupervisorError(
      "PRECONDITION",
      "Last-Event-ID must be a canonical signed-BIGINT decimal cursor",
      { details: { reason: "invalid_event_sequence" } },
    );
  }

  return parsed.data;
}

async function waitForRuntimeEventAppend(
  hostState: HostState,
  streamId: string,
  response: ServerResponse,
): Promise<void> {
  if (response.destroyed) return;
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      clearTimeout(deadline);
      unsubscribe();
      response.off("close", stop);
      resolve();
    };
    const unsubscribe = hostState.subscribeRuntimeEvents((event) => {
      if (event.streamId === streamId) stop();
    });
    const deadline = setTimeout(stop, 2_000);

    response.once("close", stop);
  });
}

export function registerRuntimeEventRoutes(deps: {
  app: FastifyInstance;
  hostState: HostState;
  runtimeEventSubscribers: RuntimeEventSubscribers;
  logger: Logger;
}): void {
  const { app, hostState, runtimeEventSubscribers, logger } = deps;

  // Stage B host-global outbox transport. `Last-Event-ID` is an exclusive
  // decimal sequence cursor.
  app.get("/runtime-events", (req, reply) => {
    const afterSequence = parseRuntimeEventCursor(req.headers["last-event-id"]);
    const streamId = hostState.getRuntimeEventStreamId();
    let firstPage: ReturnType<typeof hostState.runtimeEventsAfter>;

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
