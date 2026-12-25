import "server-only";

import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { ActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import type { ExecutionHostReadResult } from "../../../../../runtime/execution-host-reads";
import type {
  HttpsMultiWindowUploadRelay,
  ObjectWindowOfferPayload,
} from "../../../../../runtime/execution-host-object-transfer";
import type { RuntimeObjectContentStream } from "../../contracts";
import type {
  ClaimedRelayWindow,
  MultiWindowRelayConsumerHelpers,
  MultiWindowUploadRelayRow,
  MultiWindowUploadSource,
  RangeWitness,
  RelayWindowAckLease,
  UploadCommand,
} from "./lease-and-ack";

import { createHash, randomBytes, randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";

import { executionHostControlTimeoutMs } from "../../../../../runtime/execution-host-control";
import {
  MULTI_WINDOW_WINDOW_DEADLINE_MS,
  computeWindowTicketExpiry,
  planObjectUploadWindows,
} from "../../../../../runtime/execution-host-object-transfer";
import { parseObjectDigest } from "../../../../../runtime/object-integrity";

import {
  acknowledgeRelayWindow,
  matches,
  refusal,
  wakeChannel,
} from "./lease-and-ack";

import { executionHostReadRelays } from "@/lib/db/schema";
import { databaseNow } from "@/lib/execution-host/enrollment/invitations";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { runtimeObjectResponseIntegrityError } from "@/lib/execution-host/runtime-object-response";

export async function captureObjectWindow(
  body: ReadableStream<Uint8Array>,
  headers: Omit<RuntimeObjectContentStream, "body">,
  witness: Pick<RangeWitness, "length" | "sha256">,
): Promise<Buffer> {
  if (
    headers.contentLength !== witness.length ||
    parseObjectDigest(headers.reprDigest) !== witness.sha256
  ) {
    await body.cancel();
    throw runtimeObjectResponseIntegrityError();
  }
  const bytes = Buffer.alloc(witness.length);
  const hash = createHash("sha256");
  let offset = 0;
  const reader = body.getReader();

  try {
    for (;;) {
      const { value, done } = await reader.read();

      if (done) break;
      if (offset + value.byteLength > witness.length) {
        await reader.cancel();
        throw runtimeObjectResponseIntegrityError();
      }
      bytes.set(value, offset);
      hash.update(value);
      offset += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (
    offset !== witness.length ||
    hash.digest("hex") !== parseObjectDigest(headers.contentDigest)
  )
    throw runtimeObjectResponseIntegrityError();

  return bytes;
}

export function makeMultiWindowConsumerHelpers(
  ctx: Readonly<{
    db: Db;
    gatewayId: string;
    isStopping: () => boolean;
    getWakeVersion: () => number;
    waitForWake: (observedVersion: number) => Promise<void>;
    expireStaleWindowRelays: () => Promise<number>;
  }>,
  row: MultiWindowUploadRelayRow,
  lease: ActiveDeliveryLease,
): MultiWindowRelayConsumerHelpers {
  const { db, gatewayId } = ctx;
  const attemptId = row.request.multiWindow.attemptId;
  const totalLength = row.request.multiWindow.totalLength;
  const boundLease: RelayWindowAckLease | null =
    lease.mode === "wss"
      ? {
          mode: "wss",
          sessionId: lease.sessionId,
          generation: lease.generation,
          gatewayId: lease.gatewayId,
          attachmentId: lease.attachmentId,
        }
      : null;

  async function tryClaimWindow(
    windowIndex: number,
  ): Promise<ClaimedRelayWindow | null> {
    const [claimed] = await db
      .update(executionHostReadRelays)
      .set({
        windowState: "window_claimed",
        transferClaimed: true,
      })
      .where(
        and(
          eq(executionHostReadRelays.id, row.id),
          eq(executionHostReadRelays.ownerGatewayId, gatewayId),
          eq(executionHostReadRelays.attemptId, attemptId),
          eq(executionHostReadRelays.state, "running"),
          eq(executionHostReadRelays.windowState, "window_ready"),
          eq(executionHostReadRelays.windowIndex, windowIndex),
          sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
          sql`(${executionHostReadRelays.windowExpiresAt} IS NULL OR ${executionHostReadRelays.windowExpiresAt} > statement_timestamp())`,
        ),
      )
      .returning({
        windowIndex: executionHostReadRelays.windowIndex,
        windowOffset: executionHostReadRelays.windowOffset,
        transferBytes: executionHostReadRelays.transferBytes,
        windowSha256: executionHostReadRelays.windowSha256,
        request: executionHostReadRelays.request,
        windowExpiresAt: executionHostReadRelays.windowExpiresAt,
        expiresAt: executionHostReadRelays.expiresAt,
        windowRemainingMs: sql<number | string | null>`CASE WHEN ${executionHostReadRelays.windowExpiresAt} IS NULL THEN NULL ELSE (EXTRACT(EPOCH FROM (${executionHostReadRelays.windowExpiresAt} - statement_timestamp())) * 1000)::double precision END`,
        attemptRemainingMs: sql<number | string>`(EXTRACT(EPOCH FROM (${executionHostReadRelays.expiresAt} - statement_timestamp())) * 1000)::double precision`,
        dbNowMs: sql<string>`floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint`,
      });

    if (!claimed || !claimed.transferBytes || !claimed.windowSha256)
      return null;
    const req = claimed.request;

    if (
      req.operation !== "uploadRuntimeObject" ||
      !("multiWindow" in req) ||
      !req.multiWindow.windowOffer
    ) {
      throw runtimeObjectResponseIntegrityError();
    }
    const offset = Number(claimed.windowOffset);
    const isFinal =
      totalLength === 0
        ? windowIndex === 0 && claimed.transferBytes.byteLength === 0
        : offset + claimed.transferBytes.byteLength === totalLength;
    const rawAttemptRemaining = Number(claimed.attemptRemainingMs);
    const rawWindowRemaining =
      claimed.windowRemainingMs === null
        ? null
        : Number(claimed.windowRemainingMs);
    const dbNowMs = Number(claimed.dbNowMs);

    return {
      windowIndex: claimed.windowIndex,
      offset,
      bytes: claimed.transferBytes,
      windowSha256: claimed.windowSha256,
      windowOffer: req.multiWindow.windowOffer,
      isFinal,
      windowExpiresAt: claimed.windowExpiresAt,
      expiresAt: claimed.expiresAt,
      windowRemainingMs:
        rawWindowRemaining === null
          ? null
          : Number.isFinite(rawWindowRemaining)
            ? rawWindowRemaining
            : 0,
      attemptRemainingMs: Number.isFinite(rawAttemptRemaining)
        ? rawAttemptRemaining
        : 0,
      dbNowMs: Number.isFinite(dbNowMs) ? dbNowMs : 0,
    };
  }

  async function claimWindow(windowIndex: number): Promise<ClaimedRelayWindow> {
    const claimed = await tryClaimWindow(windowIndex);

    if (!claimed) {
      throw refusal(
        "execution_host_relay_unavailable",
        "The multi-window upload relay window is not ready to claim",
      );
    }

    return claimed;
  }

  async function waitAndClaimWindow(
    windowIndex: number,
    signal?: AbortSignal,
  ): Promise<ClaimedRelayWindow> {
    while (!ctx.isStopping()) {
      signal?.throwIfAborted();
      const observedVersion = ctx.getWakeVersion();
      const claimed = await tryClaimWindow(windowIndex);

      if (claimed) return claimed;

      const [stateRow] = await db
        .select({
          state: executionHostReadRelays.state,
          attemptRemainingMs: sql<number | string>`(EXTRACT(EPOCH FROM (${executionHostReadRelays.expiresAt} - statement_timestamp())) * 1000)::double precision`,
          windowRemainingMs: sql<number | string | null>`CASE WHEN ${executionHostReadRelays.windowExpiresAt} IS NULL THEN NULL ELSE (EXTRACT(EPOCH FROM (${executionHostReadRelays.windowExpiresAt} - statement_timestamp())) * 1000)::double precision END`,
        })
        .from(executionHostReadRelays)
        .where(eq(executionHostReadRelays.id, row.id));
      const attemptRemainingMs = stateRow
        ? Number(stateRow.attemptRemainingMs)
        : 0;
      const windowRemainingMs =
        stateRow && stateRow.windowRemainingMs !== null
          ? Number(stateRow.windowRemainingMs)
          : null;

      if (
        !stateRow ||
        stateRow.state !== "running" ||
        !Number.isFinite(attemptRemainingMs) ||
        attemptRemainingMs <= 0 ||
        (windowRemainingMs !== null &&
          (!Number.isFinite(windowRemainingMs) || windowRemainingMs <= 0))
      ) {
        await ctx.expireStaleWindowRelays();
        throw refusal(
          "execution_host_relay_timeout",
          "The multi-window upload producer expired before supplying the next window",
        );
      }
      await ctx.waitForWake(observedVersion);
    }
    throw refusal(
      "execution_host_gateway_draining",
      "Execution host gateway is shutting down",
    );
  }

  async function acknowledgeWindow(inputAck: {
    windowIndex: number;
    nextOffset: number;
    isFinal: boolean;
    lease?: RelayWindowAckLease;
  }): Promise<boolean> {
    const ackLease = inputAck.lease ?? boundLease;

    if (!ackLease) return false;

    return db.transaction(async (tx) => {
      return acknowledgeRelayWindow(tx, row, inputAck, ackLease);
    });
  }

  return { claimWindow, waitAndClaimWindow, acknowledgeWindow };
}

export function createMultiWindowUploadRequester(
  ctx: Readonly<{
    db: Db;
    gatewayId: string;
    isStopping: () => boolean;
    getWakeVersion: () => number;
    waitForWake: (observedVersion: number) => Promise<void>;
    expireStaleWindowRelays: () => Promise<number>;
    admitRelay: (
      tx: ExecutionDbTransaction,
      hostId: string,
      scope: ActiveDeliveryLease,
      lane: "control" | "transfer",
      signal?: AbortSignal,
    ) => Promise<Date>;
  }>,
) {
  const { db, gatewayId } = ctx;

  return async function requestMultiWindowUpload(
    hostId: string,
    scope: ActiveDeliveryLease,
    read: UploadCommand,
    source: MultiWindowUploadSource,
    signal?: AbortSignal,
  ): Promise<ExecutionHostReadResult> {
    if (ctx.isStopping())
      throw refusal(
        "execution_host_gateway_draining",
        "Execution host gateway is shutting down",
      );
    const plan = planObjectUploadWindows(source.totalLength);
    const id = randomUUID();
    const attemptId = randomUUID();
    const duration = executionHostControlTimeoutMs("uploadRuntimeObject", {
      multiWindowV2: true,
    });
    const end = performance.now() + duration;
    const request: HttpsMultiWindowUploadRelay = {
      operation: "uploadRuntimeObject",
      arguments: read.arguments,
      multiWindow: {
        attemptId,
        totalLength: source.totalLength,
        objectSha256: source.objectSha256,
        generation: source.generation,
        assignmentId: source.assignmentId,
        commandAttempts: source.commandAttempts,
      },
    };

    const buildOfferPayload = (
      windowIndex: number,
      offset: number,
      length: number,
      windowSha256: string,
      nowMs: number,
      windowDeadlineMs: number,
      attemptDeadlineMs: number,
    ): ObjectWindowOfferPayload => ({
      attemptId,
      transferId: randomUUID(),
      operation: "uploadRuntimeObject",
      direction: "toHost",
      windowIndex,
      offset: String(offset),
      length,
      windowSha256,
      totalLength: source.totalLength,
      objectSha256: source.objectSha256,
      expiresAt: new Date(
        computeWindowTicketExpiry(nowMs, windowDeadlineMs, attemptDeadlineMs),
      ).toISOString(),
      nonce: randomBytes(18).toString("base64url"),
    });

    // Reserve the slot before touching the byte source. The first offer is
    // queued only when its bytes are ready, using the same producer as later windows.
    const attemptExpiry = await db.transaction(async (tx) => {
      const now = await ctx.admitRelay(tx, hostId, scope, "transfer", signal);
      const remainingMs = Math.floor(end - performance.now());

      if (!Number.isFinite(remainingMs) || remainingMs <= 0)
        throw refusal(
          "execution_host_relay_timeout",
          "The execution host multi-window upload timed out before admission",
        );
      const expiresAt = new Date(now.getTime() + remainingMs);

      await tx.insert(executionHostReadRelays).values({
        id,
        hostId,
        sessionId: scope.sessionId,
        generation: scope.generation,
        ownerGatewayId: scope.gatewayId,
        requesterGatewayId: gatewayId,
        request,
        state: "running",
        attemptId,
        windowState: "awaiting_producer",
        windowExpiresAt: new Date(
          Math.min(
            now.getTime() + MULTI_WINDOW_WINDOW_DEADLINE_MS,
            expiresAt.getTime(),
          ),
        ),
        createdAt: now,
        expiresAt,
      });

      return expiresAt;
    });

    const cumulativeHash = createHash("sha256");
    let hashedWindows = 0;

    const produceNextWindow = async (
      windowIndex: number,
      windowExpiry: Date,
      windowRemainingMs: number,
    ): Promise<void> => {
      const planned = plan[windowIndex];

      if (!planned) throw runtimeObjectResponseIntegrityError();
      const remaining = Math.floor(windowRemainingMs);

      if (!Number.isFinite(remaining) || remaining <= 0)
        throw refusal(
          "execution_host_relay_timeout",
          "Upload producer window expired",
        );
      const timeout = AbortSignal.timeout(remaining);
      const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const expired = Promise.withResolvers<never>();
      const onAbort = () =>
        expired.reject(
          signal?.aborted
            ? signal.reason
            : refusal(
                "execution_host_relay_timeout",
                "Upload producer window expired",
              ),
        );

      deadline.throwIfAborted();
      deadline.addEventListener("abort", onAbort, { once: true });
      const bytes = await Promise.race([
        source.readWindow(planned.offset, planned.length),
        expired.promise,
      ]).finally(() => deadline.removeEventListener("abort", onAbort));

      if (bytes.byteLength !== planned.length)
        throw runtimeObjectResponseIntegrityError();
      const windowSha256 = createHash("sha256").update(bytes).digest("hex");

      if (hashedWindows === windowIndex) {
        cumulativeHash.update(bytes);
        hashedWindows += 1;
        if (
          windowIndex === plan.length - 1 &&
          cumulativeHash.digest("hex") !== source.objectSha256
        )
          throw runtimeObjectResponseIntegrityError();
      }

      await db.transaction(async (tx) => {
        const now = await databaseNow(tx);

        if (now >= windowExpiry || now >= attemptExpiry)
          throw refusal(
            "execution_host_relay_timeout",
            "Upload producer window expired",
          );
        const nextOffer = buildOfferPayload(
          windowIndex,
          planned.offset,
          planned.length,
          windowSha256,
          now.getTime(),
          windowExpiry.getTime(),
          attemptExpiry.getTime(),
        );
        const updated = await tx
          .update(executionHostReadRelays)
          .set({
            request: {
              ...request,
              multiWindow: { ...request.multiWindow, windowOffer: nextOffer },
            },
            state: windowIndex === 0 ? "queued" : "running",
            transferBytes: Buffer.isBuffer(bytes)
              ? bytes
              : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
            transferClaimed: false,
            windowLength: planned.length,
            windowSha256,
            windowState: "window_ready",
          })
          .where(
            and(
              eq(executionHostReadRelays.id, id),
              eq(executionHostReadRelays.requesterGatewayId, gatewayId),
              eq(executionHostReadRelays.attemptId, attemptId),
              eq(executionHostReadRelays.state, "running"),
              eq(executionHostReadRelays.windowState, "awaiting_producer"),
              eq(executionHostReadRelays.windowIndex, windowIndex),
              sql`${executionHostReadRelays.windowExpiresAt} > statement_timestamp()`,
              sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
            ),
          )
          .returning({ id: executionHostReadRelays.id });

        if (updated.length === 0)
          throw refusal(
            "execution_host_relay_timeout",
            "Upload producer window expired before publishing",
          );
        await tx.execute(
          sql`SELECT pg_notify(${wakeChannel}, ${scope.gatewayId})`,
        );
      });
    };

    try {
      while (!ctx.isStopping() && performance.now() < end) {
        signal?.throwIfAborted();
        const observedVersion = ctx.getWakeVersion();
        const [row] = await db
          .select({
            state: executionHostReadRelays.state,
            result: executionHostReadRelays.result,
            windowState: executionHostReadRelays.windowState,
            windowIndex: executionHostReadRelays.windowIndex,
            windowExpiresAt: executionHostReadRelays.windowExpiresAt,
            attemptRemainingMs: sql<number | string>`(EXTRACT(EPOCH FROM (${executionHostReadRelays.expiresAt} - statement_timestamp())) * 1000)::double precision`,
            windowRemainingMs: sql<number | string | null>`CASE WHEN ${executionHostReadRelays.windowExpiresAt} IS NULL THEN NULL ELSE (EXTRACT(EPOCH FROM (${executionHostReadRelays.windowExpiresAt} - statement_timestamp())) * 1000)::double precision END`,
          })
          .from(executionHostReadRelays)
          .where(
            and(
              eq(executionHostReadRelays.id, id),
              eq(executionHostReadRelays.requesterGatewayId, gatewayId),
            ),
          );

        if (!row || row.state === "failed")
          throw refusal(
            "execution_host_relay_unavailable",
            "The socket owner could not complete the multi-window upload",
          );
        if (row.state === "done" && row.result) {
          const current = await readActiveDeliveryLease(db, hostId);

          if (matches(current, scope) && current.gatewayId === scope.gatewayId)
            return row.result;
          throw refusal(
            "execution_host_lease_changed",
            "Execution host authority changed before returning the upload reply",
          );
        }
        const liveLease = await readActiveDeliveryLease(db, hostId);

        if (
          !matches(liveLease, scope) ||
          liveLease.gatewayId !== scope.gatewayId
        )
          throw refusal(
            "execution_host_lease_changed",
            "Execution host authority changed during multi-window upload",
          );
        const attemptRemainingMs = Number(row.attemptRemainingMs);
        const windowRemainingMs =
          row.windowRemainingMs === null ? null : Number(row.windowRemainingMs);

        if (
          !Number.isFinite(attemptRemainingMs) ||
          attemptRemainingMs <= 0 ||
          (windowRemainingMs !== null &&
            (!Number.isFinite(windowRemainingMs) || windowRemainingMs <= 0))
        ) {
          await ctx.expireStaleWindowRelays();
          throw refusal(
            "execution_host_relay_timeout",
            "The multi-window upload window expired before completion",
          );
        }
        if (
          row.state === "running" &&
          row.windowState === "awaiting_producer"
        ) {
          if (!row.windowExpiresAt || windowRemainingMs === null)
            throw runtimeObjectResponseIntegrityError();
          await produceNextWindow(
            row.windowIndex,
            row.windowExpiresAt,
            Math.min(windowRemainingMs, attemptRemainingMs),
          );
          continue;
        }
        await ctx.waitForWake(observedVersion);
      }
      if (ctx.isStopping())
        throw refusal(
          "execution_host_gateway_draining",
          "The execution host gateway is shutting down",
        );
      throw refusal(
        "execution_host_relay_timeout",
        "The execution host multi-window upload did not reply before its deadline",
      );
    } finally {
      await db
        .delete(executionHostReadRelays)
        .where(
          and(
            eq(executionHostReadRelays.id, id),
            eq(executionHostReadRelays.requesterGatewayId, gatewayId),
          ),
        );
    }
  };
}
