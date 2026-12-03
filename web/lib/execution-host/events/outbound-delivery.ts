import "server-only";

import type { Db } from "../db";
import type { ActiveDeliveryLease } from "../enrollment/session-lease";
import type { ExecutionHostEventControl } from "../../../../runtime/execution-host-control";
import type { ExecutionHostReadResult } from "../../../../runtime/execution-host-reads";
import type { RuntimeEventConsumerTransport } from "./consumer";

import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { executionEventStreams, executionHostDelivery } from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError } from "@/lib/errors";
import { supervisorErrorToMaister } from "@/lib/supervisor-client";

import { isRuntimeEventWatermark } from "../../../../runtime/execution-host-reads";
import { readActiveDeliveryLease } from "../enrollment/session-lease";
import { RuntimeEventWireEnvelopeSchema } from "../runtime-events";

const eventPage = z.strictObject({
  streamId: z.guid(),
  events: z.array(RuntimeEventWireEnvelopeSchema).max(500),
});
const acknowledgement = z.strictObject({
  streamId: z.guid(),
  acknowledgedThrough: z.string().refine(isRuntimeEventWatermark),
});

export const executionHostEventAckRelaySchema = z.strictObject({
  operation: z.literal("acknowledgeRuntimeEvents"),
  arguments: z.tuple([
    z.strictObject({
      streamId: z.guid(),
      throughSequence: z.string().refine(isRuntimeEventWatermark),
    }),
  ]),
  claimOwner: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._:-]+$/u),
});

export async function requireEventDeliveryLease(
  db: Db,
  lease: ActiveDeliveryLease,
): Promise<void> {
  const current = await readActiveDeliveryLease(db, lease.hostId);
  if (
    current?.sessionId !== lease.sessionId ||
    current.generation !== lease.generation ||
    current.gatewayId !== lease.gatewayId
  )
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The runtime event delivery lease changed",
      {
        details: { reason: "stale_generation" },
      },
    );
}

export async function lockEventDeliveryLease(
  db: Db,
  lease: ActiveDeliveryLease,
): Promise<void> {
  await db
    .select({ hostId: executionHostDelivery.hostId })
    .from(executionHostDelivery)
    .where(eq(executionHostDelivery.hostId, lease.hostId))
    .for("share");
  await requireEventDeliveryLease(db, lease);
  await declareStageDHostRegistryWriter(db);
}

function requireSuccess(result: ExecutionHostReadResult): unknown {
  if (result.status !== 200)
    throw supervisorErrorToMaister(result.status, result.body, "ACP_PROTOCOL");
  return result.body;
}

export async function requireEventAcknowledgementAuthority(
  db: Db,
  hostId: string,
  watermark: { streamId: string; throughSequence: string },
  claimOwner: string,
): Promise<void> {
  const [owned] = await db
    .select({ id: executionEventStreams.id })
    .from(executionEventStreams)
    .where(
      and(
        eq(executionEventStreams.executionHostId, hostId),
        eq(executionEventStreams.streamId, watermark.streamId),
        eq(executionEventStreams.state, "active"),
        eq(executionEventStreams.claimOwner, claimOwner),
        sql`${executionEventStreams.claimExpiresAt} > statement_timestamp()`,
        eq(
          executionEventStreams.lastContiguousSequence,
          BigInt(watermark.throughSequence),
        ),
      ),
    );
  if (!owned)
    throw new MaisterError(
      "CONFLICT",
      "The current consumer must commit the contiguous watermark before acknowledging it",
      { details: { reason: "event_ack_authority" } },
    );
}

export function createOutboundEventTransport(input: {
  db: Db;
  lease: ActiveDeliveryLease;
  hostKey: string;
  request: (
    operation: ExecutionHostEventControl,
    claimOwner?: string,
  ) => Promise<ExecutionHostReadResult>;
}): RuntimeEventConsumerTransport {
  const { db, lease } = input;

  return {
    async *streamRuntimeEvents(options) {
      let afterSequence = options?.afterSequence ?? null;
      let streamId: string | null = null;
      while (!options?.signal?.aborted) {
        await requireEventDeliveryLease(db, lease);
        const page = eventPage.parse(
          requireSuccess(
            await input.request({
              operation: "streamRuntimeEvents",
              arguments: [{ streamId, afterSequence }],
            }),
          ),
        );
        if (options?.signal?.aborted) return;
        if (streamId !== null && page.streamId !== streamId)
          throw new MaisterError(
            "CONFLICT",
            "The runtime event stream changed during delivery",
          );
        streamId = page.streamId;
        for (const event of page.events) {
          if (options?.signal?.aborted) return;
          if (
            event.streamId !== streamId ||
            event.hostKey !== input.hostKey ||
            (afterSequence !== null &&
              BigInt(event.sequence) <= BigInt(afterSequence))
          )
            throw new MaisterError(
              "ACP_PROTOCOL",
              "The runtime event page contains an invalid identity or cursor",
            );
          afterSequence = event.sequence;
          yield event;
        }
      }
    },
    async acknowledgeRuntimeEvents(watermark, claim) {
      await requireEventDeliveryLease(db, lease);
      await requireEventAcknowledgementAuthority(
        db,
        lease.hostId,
        watermark,
        claim.owner,
      );
      return acknowledgement.parse(
        requireSuccess(
          await input.request(
            {
              operation: "acknowledgeRuntimeEvents",
              arguments: [watermark],
            },
            claim.owner,
          ),
        ),
      );
    },
  };
}
