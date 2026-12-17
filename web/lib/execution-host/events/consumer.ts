import "server-only";

import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";
import type { Db } from "@/lib/execution-host/db";
import type { RuntimeEventWireEnvelope } from "@/lib/execution-host/runtime-events";
import type { ActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { and, eq, gt, is, isNull, lt, or, sql } from "drizzle-orm";
import { NodePgTransaction } from "drizzle-orm/node-postgres";
import pino, { type Logger } from "pino";

import { IngestBuffer, ingestBatchLimits } from "./batching";
import { ingestRuntimeEventBatch } from "./ingest";
import { lockEventDeliveryLease } from "./outbound-delivery";
import { runEventWakeBus } from "./run-wake";

import { MaisterError } from "@/lib/errors";
import { executionEventStreams } from "@/lib/db/schema";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { eventIngestBatchRows } from "@/lib/instance-config";
import { isApplicationStopping } from "@/lib/server-lifecycle";

const CLAIM_LEASE_MS = 30_000;
const RECONNECT_MIN_MS = 250;
const RECONNECT_MAX_MS = 15_000;

/** A claim is a lease, so a consumer whose owner died cannot be distinguished
 * from one that is merely slow: another consumer only takes over after this
 * window. Callers that deliberately kill a claim holder must budget for it. */
export const RUNTIME_EVENT_CLAIM_LEASE_MS = CLAIM_LEASE_MS;
export const RUNTIME_EVENT_RECONNECT_MIN_MS = RECONNECT_MIN_MS;
export const RUNTIME_EVENT_RECONNECT_MAX_MS = RECONNECT_MAX_MS;

/** A contested claim resolves at a KNOWN bound — the holder's lease — so it
 * backs off only far enough to stop hot-spinning the shared database, never
 * far enough to delay takeover once that lease expires. A transport failure
 * has no such bound and keeps the longer cap. */
const CONTESTED_CLAIM_MAX_MS = 2_000;

export function nextReconnectDelayMs(
  previous: number,
  outcome: "progress" | "reconnect" | "error",
): number {
  if (outcome === "progress") return RECONNECT_MIN_MS;

  return Math.min(
    previous * 2,
    outcome === "reconnect" ? CONTESTED_CLAIM_MAX_MS : RECONNECT_MAX_MS,
  );
}

export const RUNTIME_EVENT_CONTESTED_CLAIM_MAX_MS = CONTESTED_CLAIM_MAX_MS;

const defaultLog = pino({
  name: "execution-host-events",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "consumer" });

export type RuntimeEventStreamClaim = {
  streamRowId: string;
  streamId: string;
  afterSequence: string | undefined;
  acknowledgedThrough: string | undefined;
};

export type RuntimeEventConsumerTransport = Pick<
  ExecutionHostTransport,
  "streamRuntimeEvents"
> & {
  acknowledgeRuntimeEvents(
    watermark: Parameters<
      ExecutionHostTransport["acknowledgeRuntimeEvents"]
    >[0],
    claim: { owner: string },
  ): ReturnType<ExecutionHostTransport["acknowledgeRuntimeEvents"]>;
};

export type RuntimeEventConsumerSummary = {
  received: number;
  /** Committed ingest batches (ADR-167 amendment 2026-09-25). */
  batches: number;
  acknowledged: number;
  duplicates: number;
  staleEpochs: number;
  reconnectRequired: boolean;
  /** Why the pass asked for a reconnect. Null when it ended on progress. */
  reconnectReason: "ack_record_failed" | "claim_lost" | null;
};

function activeClaimPredicate(now: Date, owner: string) {
  return or(
    isNull(executionEventStreams.claimExpiresAt),
    lt(executionEventStreams.claimExpiresAt, now),
    eq(executionEventStreams.claimOwner, owner),
  );
}

// Claims serialize host ACK ownership. Delivery is still at-least-once (a
// claim can expire while a web process is paused), so ingest remains the sole
// exactly-once boundary.
export async function claimRuntimeEventStream(input: {
  db: Db;
  executionHostId: string;
  owner: string;
  now?: Date;
  leaseMs?: number;
}): Promise<RuntimeEventStreamClaim | null> {
  const now = input.now ?? new Date();
  const leaseMs = input.leaseMs ?? CLAIM_LEASE_MS;
  const expiresAt = new Date(now.getTime() + leaseMs);

  return input.db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: executionEventStreams.id,
        streamId: executionEventStreams.streamId,
        lastContiguousSequence: executionEventStreams.lastContiguousSequence,
        lastAckConfirmedSequence:
          executionEventStreams.lastAckConfirmedSequence,
      })
      .from(executionEventStreams)
      .where(
        and(
          eq(executionEventStreams.executionHostId, input.executionHostId),
          eq(executionEventStreams.state, "active"),
        ),
      )
      .for("update")
      .limit(1);
    const stream = rows[0];

    if (!stream) return null;
    const updated = await tx
      .update(executionEventStreams)
      .set({ claimOwner: input.owner, claimExpiresAt: expiresAt })
      .where(
        and(
          eq(executionEventStreams.id, stream.id),
          activeClaimPredicate(now, input.owner),
        ),
      )
      .returning({ id: executionEventStreams.id });

    if (!updated[0]) return null;

    return {
      streamRowId: stream.id,
      streamId: stream.streamId,
      afterSequence: stream.lastContiguousSequence?.toString(),
      acknowledgedThrough: stream.lastAckConfirmedSequence?.toString(),
    };
  });
}

// `lost` is not an ownership state. Ingest re-activates the row once it walks a
// fresh event, so a pass replaying such a stream keeps reading until it gets
// there. Only another manager's claim on an `active` row ends the pass.
async function replayingLostStream(input: {
  db: Db;
  executionHostId: string;
  streamId: string;
}): Promise<boolean> {
  const rows = await input.db
    .select({
      streamId: executionEventStreams.streamId,
      state: executionEventStreams.state,
    })
    .from(executionEventStreams)
    .where(eq(executionEventStreams.executionHostId, input.executionHostId));

  return (
    rows.some(
      (row) => row.streamId === input.streamId && row.state === "lost",
    ) && !rows.some((row) => row.state === "active")
  );
}

// A stopped consumer must not keep its lease: the successor (another process
// after a restart) would otherwise replay from the floor for CLAIM_LEASE_MS.
async function releaseRuntimeEventStreamClaim(input: {
  db: Db;
  executionHostId: string;
  owner: string;
  now: Date;
}): Promise<void> {
  await input.db
    .update(executionEventStreams)
    .set({ claimExpiresAt: input.now })
    .where(
      and(
        eq(executionEventStreams.executionHostId, input.executionHostId),
        eq(executionEventStreams.claimOwner, input.owner),
        gt(executionEventStreams.claimExpiresAt, input.now),
      ),
    );
}

export async function recordConfirmedRuntimeEventAck(input: {
  db: Db;
  claim: RuntimeEventStreamClaim;
  owner: string;
  throughSequence: string;
  now?: Date;
  delivery?: ActiveDeliveryLease;
}): Promise<boolean> {
  const now = input.now ?? new Date();
  const through = BigInt(input.throughSequence);

  return input.db.transaction(async (tx) => {
    if (input.delivery) await lockEventDeliveryLease(tx, input.delivery);
    const rows = await tx
      .select({
        claimOwner: executionEventStreams.claimOwner,
        claimExpiresAt: executionEventStreams.claimExpiresAt,
        state: executionEventStreams.state,
        lastContiguousSequence: executionEventStreams.lastContiguousSequence,
        lastAckConfirmedSequence:
          executionEventStreams.lastAckConfirmedSequence,
      })
      .from(executionEventStreams)
      .where(eq(executionEventStreams.id, input.claim.streamRowId))
      .for("update")
      .limit(1);
    const stream = rows[0];

    if (
      !stream ||
      stream.state !== "active" ||
      stream.claimOwner !== input.owner ||
      !stream.claimExpiresAt ||
      stream.claimExpiresAt <= now ||
      stream.lastContiguousSequence === null ||
      through > stream.lastContiguousSequence
    ) {
      return false;
    }
    const current = stream.lastAckConfirmedSequence ?? -1n;

    if (through <= current) return true;
    await tx
      .update(executionEventStreams)
      .set({
        lastAckConfirmedSequence: through,
        lastSeenAt: now,
        nextRetryAt: null,
        lastError: null,
      })
      .where(eq(executionEventStreams.id, input.claim.streamRowId));

    return true;
  });
}

async function recordConsumerFailure(input: {
  db: Db;
  executionHostId: string;
  streamRowId?: string;
  owner: string;
  error: unknown;
  now: Date;
  retryAt: Date;
  logger?: Logger;
}): Promise<void> {
  const reason =
    input.error instanceof MaisterError
      ? input.error.code
      : input.error instanceof Error
        ? input.error.name
        : "unknown";
  const details = {
    reason,
    message:
      input.error instanceof Error
        ? input.error.message.slice(0, 512)
        : "unknown event consumer failure",
  };
  // Without a claim there is no owner to match, and keying on claim_owner
  // matched NO rows exactly when the claim was held by someone else — the case
  // that most needs a recorded failure. Fall back to this host's active stream.
  const where = input.streamRowId
    ? eq(executionEventStreams.id, input.streamRowId)
    : and(
        eq(executionEventStreams.executionHostId, input.executionHostId),
        eq(executionEventStreams.state, "active"),
      );

  const updated = await input.db
    .update(executionEventStreams)
    .set({
      nextRetryAt: input.retryAt,
      lastError: details,
      claimExpiresAt: sql`CASE WHEN ${executionEventStreams.claimOwner} = ${input.owner}
        THEN ${input.now} ELSE ${executionEventStreams.claimExpiresAt} END`,
    })
    .where(where)
    .returning({ id: executionEventStreams.id });

  if (!updated[0])
    input.logger?.warn(
      { hostId: input.executionHostId, reason: details.reason },
      "runtime-event-consumer-failure-unrecorded",
    );
}

type BufferedEnvelope = {
  envelope: RuntimeEventWireEnvelope;
  streamId: string;
  bytes: number;
};

// One pass holds one claim per host stream. A reader pulls the stream into a
// bounded buffer while a batcher commits it: one transaction and at most one
// ACK per batch (ADR-167 amendment 2026-09-25). A full buffer stops the reader,
// the socket fills, and the host pauses this subscriber — the durable outbox is
// the buffer, never manager memory.
export async function consumeRuntimeEventStreamOnce(input: {
  db: Db;
  executionHostId: string;
  transport: RuntimeEventConsumerTransport;
  delivery?: ActiveDeliveryLease;
  owner: string;
  maxEvents?: number;
  signal?: AbortSignal;
  now?: () => Date;
  logger?: Logger;
  /** Called after every committed batch and every confirmed ACK. */
  onProgress?: () => void;
}): Promise<RuntimeEventConsumerSummary> {
  const now = input.now ?? (() => new Date());
  const logger = input.logger ?? defaultLog;
  const summary: RuntimeEventConsumerSummary = {
    received: 0,
    batches: 0,
    acknowledged: 0,
    duplicates: 0,
    staleEpochs: 0,
    reconnectRequired: false,
    reconnectReason: null,
  };
  let claim = await claimRuntimeEventStream({
    db: input.db,
    executionHostId: input.executionHostId,
    owner: input.owner,
    now: now(),
  });
  const controller = new AbortController();
  const stop = (): void => controller.abort();

  input.signal?.addEventListener("abort", stop, { once: true });
  const maxEvents = input.maxEvents ?? Number.POSITIVE_INFINITY;
  const acknowledge = async (
    through: string,
  ): Promise<"confirmed" | "unrecorded"> => {
    const ack = await input.transport.acknowledgeRuntimeEvents(
      { streamId: claim!.streamId, throughSequence: through },
      { owner: input.owner },
    );

    if (
      ack.streamId !== claim!.streamId ||
      ack.acknowledgedThrough !== through
    ) {
      throw new MaisterError(
        "ACP_PROTOCOL",
        "execution host returned a mismatched runtime event acknowledgement",
      );
    }
    const recorded = await recordConfirmedRuntimeEventAck({
      db: input.db,
      claim: claim!,
      owner: input.owner,
      throughSequence: ack.acknowledgedThrough,
      now: now(),
      delivery: input.delivery,
    });

    if (!recorded) return "unrecorded";
    summary.acknowledged += 1;
    input.onProgress?.();

    return "confirmed";
  };

  try {
    // An abort received while the claim transaction waited is not replayed
    // when its listener is attached. Refuse before opening another stream.
    if (input.signal?.aborted) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "runtime event consumer was cancelled",
        { details: { reason: "aborted" } },
      );
    }
    // The last ACK this pass sent or found confirmed: a batch acknowledges only
    // when it moves the contiguous watermark above it.
    let lastAck =
      claim?.acknowledgedThrough === undefined
        ? null
        : BigInt(claim.acknowledgedThrough);

    if (
      claim?.afterSequence !== undefined &&
      claim.acknowledgedThrough !== claim.afterSequence
    ) {
      if ((await acknowledge(claim.afterSequence)) === "unrecorded") {
        summary.reconnectRequired = true;
        summary.reconnectReason = "ack_record_failed";

        return summary;
      }
      lastAck = BigInt(claim.afterSequence);
    }
    const buffer = new IngestBuffer<BufferedEnvelope>(
      ingestBatchLimits(eventIngestBatchRows()),
    );
    let readerFailure: { error: unknown } | null = null;
    const reader = (async (): Promise<void> => {
      let read = 0;

      try {
        for await (const envelope of input.transport.streamRuntimeEvents({
          afterSequence: claim?.afterSequence,
          signal: controller.signal,
        })) {
          if (buffer.isClosed) break;
          buffer.push({
            envelope,
            streamId: envelope.streamId,
            bytes: Buffer.byteLength(JSON.stringify(envelope.payload)),
          });
          read += 1;
          // Never read past the pass's budget: maxEvents stays exact.
          if (read >= maxEvents) break;
          await buffer.space();
        }
      } catch (error) {
        if (!controller.signal.aborted) readerFailure = { error };
      } finally {
        // Frames that arrived intact still commit before a failure surfaces.
        buffer.end();
      }
    })();

    try {
      for (;;) {
        const batch = await buffer.next(maxEvents - summary.received);

        if (!batch || input.signal?.aborted) break;
        const result = await ingestRuntimeEventBatch({
          db: input.db,
          executionHostId: input.executionHostId,
          envelopes: batch.map((frame) => frame.envelope),
          delivery: input.delivery,
          claim: claim
            ? {
                streamRowId: claim.streamRowId,
                owner: input.owner,
                leaseMs: CLAIM_LEASE_MS,
              }
            : undefined,
          now: now(),
          logger,
        });

        summary.batches += 1;
        summary.received += batch.length;
        summary.duplicates += result.results.filter(
          (row) => row.disposition === "duplicate",
        ).length;
        summary.staleEpochs += result.staleEpochCount;
        input.onProgress?.();

        // A bootstrap connection has no stream row to claim until its first
        // durable insert. Claim before ACK so only one manager owns the
        // durable acknowledgement watermark thereafter.
        claim ??= await claimRuntimeEventStream({
          db: input.db,
          executionHostId: input.executionHostId,
          owner: input.owner,
          now: now(),
        });
        if (
          !claim &&
          (await replayingLostStream({
            db: input.db,
            executionHostId: input.executionHostId,
            streamId: result.streamId,
          }))
        ) {
          // Nothing is ours to acknowledge yet: the host keeps its outbox.
          if (summary.received >= maxEvents) break;
          continue;
        }
        if (!claim || claim.streamId !== result.streamId) {
          summary.reconnectRequired = true;
          summary.reconnectReason = "claim_lost";
          break;
        }
        if (result.claimRenewed === false) {
          // The batch committed (ingest is idempotent under the stream lock);
          // the ACK is no longer this consumer's to send.
          logger.warn(
            {
              hostId: input.executionHostId,
              streamId: result.streamId,
              owner: input.owner,
            },
            "runtime-event-consumer-claim-renew-missed",
          );
          summary.reconnectRequired = true;
          summary.reconnectReason = "claim_lost";
          break;
        }
        if (
          result.contiguousThrough !== null &&
          (lastAck === null || BigInt(result.contiguousThrough) > lastAck)
        ) {
          if ((await acknowledge(result.contiguousThrough)) === "unrecorded") {
            summary.reconnectRequired = true;
            summary.reconnectReason = "ack_record_failed";
            break;
          }
          lastAck = BigInt(result.contiguousThrough);
        }
        // ACK is deliberately independent from every read-model reducer. The
        // durable ingest row is sufficient for replay; a projection failure is
        // retried through its own cursor and cannot trap the host outbox.
        if (result.acceptedCount > 0) runEventWakeBus.wakeProjection();
        if (summary.received >= maxEvents) break;
      }
    } finally {
      buffer.close();
      controller.abort();
      await reader;
    }
    const failed = readerFailure as { error: unknown } | null;

    if (failed) throw failed.error;
  } catch (error) {
    const retryAt = new Date(now().getTime() + RECONNECT_MIN_MS);

    await recordConsumerFailure({
      db: input.db,
      executionHostId: input.executionHostId,
      streamRowId: claim?.streamRowId,
      owner: input.owner,
      error,
      now: now(),
      retryAt,
      logger,
    });
    throw error;
  } finally {
    controller.abort();
    input.signal?.removeEventListener("abort", stop);
  }

  return summary;
}

type ConsumerLoop = {
  controller: AbortController;
  promise: Promise<void>;
  sessionId?: string;
  /** Last time this loop ingested or acknowledged anything. A loop that is
   * reconnect-spinning never advances it, which is the only way a caller can
   * tell a wedged consumer from a healthy idle one. A pass now stays open under
   * load, so it advances per committed batch and per confirmed ACK — not only
   * when a pass returns. */
  lastProgressAt: number;
};

/** A consumer that has made no progress for longer than this is replaced on the
 * next activation rather than left spinning. Matches the stream stall window. */
const CONSUMER_STALL_MS = 300_000;

export const RUNTIME_EVENT_CONSUMER_STALL_MS = CONSUMER_STALL_MS;

export function runtimeEventConsumerStalled(
  loop: { lastProgressAt: number },
  now: number,
  stallMs: number = CONSUMER_STALL_MS,
): boolean {
  return now - loop.lastProgressAt > stallMs;
}

declare global {
  var __maisterRuntimeEventConsumers: Map<string, ConsumerLoop> | undefined;
}

const consumers =
  globalThis.__maisterRuntimeEventConsumers ?? new Map<string, ConsumerLoop>();

globalThis.__maisterRuntimeEventConsumers = consumers;

export function startRuntimeEventConsumer(input: {
  db: Db;
  executionHostId: string;
  transport: RuntimeEventConsumerTransport;
  delivery?: ActiveDeliveryLease;
  logger?: Logger;
}): () => void {
  if (is(input.db, NodePgTransaction))
    throw new MaisterError(
      "CONFIG",
      "Runtime event consumers require a pooled database outside the caller's transaction",
    );
  if (isApplicationStopping())
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "event consumer is shutting down",
    );
  const existing = consumers.get(input.executionHostId);

  if (existing) {
    // A live entry used to be proof enough, so a loop that could never make
    // progress again was never replaced and every re-activation was a no-op.
    if (
      existing.sessionId === input.delivery?.sessionId &&
      !runtimeEventConsumerStalled(existing, Date.now())
    )
      return () => existing.controller.abort();
    (input.logger ?? defaultLog).warn(
      {
        hostId: input.executionHostId,
        stalledForMs: Date.now() - existing.lastProgressAt,
      },
      "runtime-event-consumer-replaced-stalled",
    );
    existing.controller.abort();
    consumers.delete(input.executionHostId);
  }
  const controller = new AbortController();
  const owner = `web-event-consumer:${randomUUID()}`;
  const logger = input.logger ?? defaultLog;
  const loop: ConsumerLoop = {
    controller,
    promise: Promise.resolve(),
    lastProgressAt: Date.now(),
    sessionId: input.delivery?.sessionId,
  };
  const promise = (async (): Promise<void> => {
    let delayMs = RECONNECT_MIN_MS;

    while (!controller.signal.aborted) {
      try {
        const summary = await consumeRuntimeEventStreamOnce({
          ...input,
          owner,
          signal: controller.signal,
          logger,
          onProgress: () => {
            loop.lastProgressAt = Date.now();
          },
        });

        if (summary.received > 0 || summary.acknowledged > 0)
          loop.lastProgressAt = Date.now();
        if (summary.reconnectRequired)
          // This pass made no progress and asked to reconnect. It used to say
          // nothing at all — no log, no row — so a consumer could spin here
          // every 2 s indefinitely while every operator surface read healthy.
          logger.warn(
            {
              hostId: input.executionHostId,
              reason: summary.reconnectReason ?? "unknown",
              received: summary.received,
              delayMs,
            },
            "runtime-event-consumer-reconnect-required",
          );
        delayMs = nextReconnectDelayMs(
          delayMs,
          summary.reconnectRequired ? "reconnect" : "progress",
        );
      } catch (error) {
        if (
          input.delivery &&
          error instanceof MaisterError &&
          (error.details?.reason === "stale_generation" ||
            error.details?.reason === "execution_host_gateway_draining")
        )
          break;
        logger.warn(
          {
            hostId: input.executionHostId,
            delayMs,
            reason:
              error instanceof MaisterError ? error.code : "transport_failure",
            ...queryErrorDiagnostics(error),
          },
          "runtime-event-consumer-reconnect",
        );
        delayMs = nextReconnectDelayMs(delayMs, "error");
      }
      if (!controller.signal.aborted) {
        try {
          await delay(delayMs, undefined, {
            signal: controller.signal,
            ref: false,
          });
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        }
      }
    }
    // Only the failure path released the claim; a pass that ended without an
    // error (the host closed the stream) left the lease to its expiry.
    try {
      await releaseRuntimeEventStreamClaim({
        db: input.db,
        executionHostId: input.executionHostId,
        owner,
        now: new Date(),
      });
    } catch (error) {
      logger.warn(
        {
          hostId: input.executionHostId,
          reason:
            error instanceof MaisterError ? error.code : "release_failure",
        },
        "runtime-event-consumer-claim-release-failed",
      );
    }
  })().finally(() => {
    if (consumers.get(input.executionHostId)?.controller === controller) {
      consumers.delete(input.executionHostId);
    }
  });

  loop.promise = promise;
  consumers.set(input.executionHostId, loop);

  return () => controller.abort();
}

/** Drop a consumer loop so the next activation starts a fresh one. Used by the
 * stall repair path, which must be able to replace a loop that can no longer
 * make progress. */
export function abortRuntimeEventConsumer(executionHostId: string): boolean {
  const existing = consumers.get(executionHostId);

  if (!existing) return false;
  existing.controller.abort();
  consumers.delete(executionHostId);

  return true;
}

export function resetRuntimeEventConsumersForTests(): void {
  for (const consumer of consumers.values()) consumer.controller.abort();
  consumers.clear();
}

/** Abort stream/body and retry waits, then await every owned consumer loop. */
export async function stopRuntimeEventConsumers(): Promise<void> {
  const active = [...consumers.values()];

  for (const consumer of active) consumer.controller.abort();
  await Promise.all(active.map((consumer) => consumer.promise));
}
