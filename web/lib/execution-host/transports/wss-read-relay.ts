import { isProjectRelay, type ProjectOperationRelay } from "../../../../runtime/execution-host-project-operation";
import "server-only";

import type { ProjectRunnerCheckRelay } from "../../../../runtime/execution-host-runner-check";
import type { Client } from "pg";
import type { Db } from "@/lib/execution-host/db";
import type { ActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import type {
  ExecutionHostBindingRelay,
  ExecutionHostRelayOperation,
  ExecutionHostLedgerRelay,
  WorkspaceCaptureRelay,
} from "../../../../runtime/execution-host-control";
import type { ImmutableObjectReference } from "../../../../runtime/command-evidence";
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "../../../../runtime/execution-host-reads";
import type {
  HttpsMultiWindowUploadRelay,
  ObjectDataCommand,
  ObjectWindowOfferPayload,
} from "../../../../runtime/execution-host-object-transfer";
import type { RuntimeObjectContentStream } from "../contracts";

import { createHash, randomBytes, randomUUID } from "node:crypto";

import { and, asc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import pino from "pino";

import { executionHostControlTimeoutMs } from "../../../../runtime/execution-host-control";
import {
  MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS,
  MULTI_WINDOW_WINDOW_DEADLINE_MS,
  computeWindowTicketExpiry,
  planObjectUploadWindows,
} from "../../../../runtime/execution-host-object-transfer";
import { readCommand } from "../../../../runtime/execution-host-reads";
import { parseObjectDigest } from "../../../../runtime/object-integrity";

import { executionHostLedgerRelaySchema } from "./ledger-control";

import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import {
  executionHostEnrollments,
  executionHostReadRelays,
} from "@/lib/db/schema";
import { databaseNow } from "@/lib/execution-host/enrollment/invitations";
import {
  EXECUTION_HOST_READ_WAKE_CHANNEL,
  readActiveDeliveryLease,
} from "@/lib/execution-host/enrollment/session-lease";
import { MaisterError } from "@/lib/errors";
import { runtimeObjectResponseIntegrityError } from "@/lib/execution-host/runtime-object-response";

const log = pino({ name: "execution-host-read-relay" });

const wakeChannel = EXECUTION_HOST_READ_WAKE_CHANNEL;
const relayPumpIntervalMs = 1000;
const maxInFlight = 16;

type ReadRelay = typeof executionHostReadRelays.$inferSelect;
type RangeWitness = Readonly<{ length: number; start: number; sha256: string }>;
type UploadCommand = Readonly<{
  operation: "uploadRuntimeObject";
  arguments: [commandId: string];
}>;
export type MultiWindowUploadSource = Readonly<{
  totalLength: number;
  objectSha256: string;
  generation: number;
  assignmentId?: string;
  commandAttempts?: number;
  readWindow: (offset: number, length: number) => Promise<Uint8Array>;
}>;
export type ClaimedRelayWindow = Readonly<{
  windowIndex: number;
  offset: number;
  bytes: Buffer;
  windowSha256: string;
  windowOffer: ObjectWindowOfferPayload;
  isFinal: boolean;
  windowExpiresAt: Date | null;
  expiresAt: Date;
}>;
export type MultiWindowRelayConsumerHelpers = Readonly<{
  claimWindow: (windowIndex: number) => Promise<ClaimedRelayWindow>;
  waitAndClaimWindow: (
    windowIndex: number,
    signal?: AbortSignal,
  ) => Promise<ClaimedRelayWindow>;
  acknowledgeWindow: (input: {
    windowIndex: number;
    nextOffset: number;
    isFinal: boolean;
  }) => Promise<boolean>;
}>;
type MultiWindowUploadRelayRow = Omit<ReadRelay, "request"> & {
  request: HttpsMultiWindowUploadRelay;
};
type TransferWindow = RangeWitness & Readonly<{
  bytes?: Uint8Array;
  expectedReference?: ImmutableObjectReference;
}>;
type RelayResult = {
  reply: ExecutionHostReadResult;
  transferBytes: Buffer | null;
};

async function captureObjectWindow(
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

function refusal(reason: string, message: string): MaisterError {
  return new MaisterError("EXECUTOR_UNAVAILABLE", message, {
    details: { reason },
  });
}

function matches(
  current: ActiveDeliveryLease | undefined,
  expected: { sessionId: string; generation: bigint },
): current is ActiveDeliveryLease {
  return (
    !!current &&
    current.sessionId === expected.sessionId &&
    current.generation === expected.generation
  );
}

export function createWssReadRelay(
  input: Readonly<{
    db: Db;
    gatewayId: string;
    readLocal: (
      lease: ActiveDeliveryLease,
      request: ExecutionHostRead,
    ) => Promise<ExecutionHostReadResult>;
    dispatchLedgerCommandLocal: (
      lease: ActiveDeliveryLease,
      request: ExecutionHostLedgerRelay,
    ) => Promise<ExecutionHostReadResult>;
    dispatchBindingLocal: (
      lease: ActiveDeliveryLease,
      request: ExecutionHostBindingRelay,
    ) => Promise<ExecutionHostReadResult>;
    dispatchCaptureLocal?: (
      lease: ActiveDeliveryLease, request: WorkspaceCaptureRelay,
    ) => Promise<ExecutionHostReadResult>;
    dispatchProjectLocal?: (
      lease: ActiveDeliveryLease, request: ProjectOperationRelay,
    ) => Promise<ExecutionHostReadResult>;
    dispatchRunnerCheckLocal?: (
      lease: ActiveDeliveryLease, request: ProjectRunnerCheckRelay,
    ) => Promise<ExecutionHostReadResult>;
    dispatchObjectReadLocal: (
      lease: ActiveDeliveryLease,
      request: ObjectDataCommand,
      expectedReference?: ImmutableObjectReference,
    ) => Promise<RuntimeObjectContentStream>;
    dispatchObjectUploadLocal: (
      lease: ActiveDeliveryLease,
      request: UploadCommand,
      bytes: Buffer,
    ) => Promise<ExecutionHostReadResult>;
    dispatchMultiWindowUploadLocal?: (
      lease: ActiveDeliveryLease,
      row: MultiWindowUploadRelayRow,
      helpers: MultiWindowRelayConsumerHelpers,
    ) => Promise<ExecutionHostReadResult>;
    createListener?: () => Client;
  }>,
) {
  const { db, gatewayId } = input;
  const pending = new Set<Promise<void>>();
  const requests = new Set<Promise<RelayResult>>();
  const waiters = new Set<() => void>();
  const receiveWaiters = new Map<string, Set<() => void>>();
  let wakeVersion = 0;
  let scan: Promise<void> | undefined;
  let scanRequested = false;
  let listener: Client | undefined;
  let startingListener: Promise<void> | undefined;
  let stopping = false;

  function wake(): void {
    wakeVersion++;
    for (const waiter of waiters) waiter();
  }

  async function waitForWake(observedVersion: number): Promise<void> {
    if (stopping || observedVersion !== wakeVersion) return;
    await new Promise<void>((resolve) => {
      const afterWake = (): void => {
        clearTimeout(deadline);
        waiters.delete(afterWake);
        resolve();
      };
      const deadline = setTimeout(afterWake, 500);

      waiters.add(afterWake);
    });
  }

  async function report(
    row: ReadRelay,
    result: ExecutionHostReadResult | null,
    transferBytes: Buffer | null = null,
  ): Promise<void> {
    const isMultiWindow = row.windowState !== "single";
    await db.transaction(async (tx) => {
      const recorded = await tx
        .update(executionHostReadRelays)
        .set({
          state: result ? "done" : "failed",
          result,
          transferBytes: isMultiWindow ? null : transferBytes,
          ...(isMultiWindow
            ? {
                transferClaimed: false,
                windowLength: null,
                windowSha256: null,
              }
            : {}),
        })
        .where(
          and(
            eq(executionHostReadRelays.id, row.id),
            eq(executionHostReadRelays.ownerGatewayId, gatewayId),
            eq(executionHostReadRelays.state, "running"),
            sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
          ),
        )
        .returning({ id: executionHostReadRelays.id });

      if (recorded.length > 0)
        await tx.execute(
          sql`SELECT pg_notify(${wakeChannel}, ${row.requesterGatewayId})`,
        );
    });
  }

  async function expireStaleWindowRelays(): Promise<number> {
    const expired = await db.transaction(async (tx) => {
      const rows = await tx
        .update(executionHostReadRelays)
        .set({
          state: "failed",
          transferBytes: null,
          transferClaimed: false,
          windowLength: null,
          windowSha256: null,
        })
        .where(
          and(
            inArray(executionHostReadRelays.state, ["queued", "running"]),
            ne(executionHostReadRelays.windowState, "single"),
            sql`${executionHostReadRelays.windowExpiresAt} IS NOT NULL AND ${executionHostReadRelays.windowExpiresAt} <= statement_timestamp()`,
          ),
        )
        .returning({
          id: executionHostReadRelays.id,
          ownerGatewayId: executionHostReadRelays.ownerGatewayId,
          requesterGatewayId: executionHostReadRelays.requesterGatewayId,
        });
      const notifyTargets = new Set<string>();
      for (const row of rows) {
        notifyTargets.add(row.ownerGatewayId);
        notifyTargets.add(row.requesterGatewayId);
      }
      for (const target of notifyTargets) {
        await tx.execute(sql`SELECT pg_notify(${wakeChannel}, ${target})`);
      }
      return rows.length;
    });
    return expired;
  }

  function makeMultiWindowConsumerHelpers(
    row: MultiWindowUploadRelayRow,
  ): MultiWindowRelayConsumerHelpers {
    const attemptId = row.request.multiWindow.attemptId;
    const totalLength = row.request.multiWindow.totalLength;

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
        .returning();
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
      return {
        windowIndex: claimed.windowIndex,
        offset,
        bytes: claimed.transferBytes,
        windowSha256: claimed.windowSha256,
        windowOffer: req.multiWindow.windowOffer,
        isFinal,
        windowExpiresAt: claimed.windowExpiresAt,
        expiresAt: claimed.expiresAt,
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
      while (!stopping) {
        signal?.throwIfAborted();
        const observedVersion = wakeVersion;
        const claimed = await tryClaimWindow(windowIndex);
        if (claimed) return claimed;

        const [stateRow] = await db
          .select({
            state: executionHostReadRelays.state,
            windowState: executionHostReadRelays.windowState,
            windowExpiresAt: executionHostReadRelays.windowExpiresAt,
            expiresAt: executionHostReadRelays.expiresAt,
          })
          .from(executionHostReadRelays)
          .where(eq(executionHostReadRelays.id, row.id));
        const nowMs = Date.now();
        if (
          !stateRow ||
          stateRow.state !== "running" ||
          stateRow.expiresAt.getTime() <= nowMs ||
          (stateRow.windowExpiresAt &&
            stateRow.windowExpiresAt.getTime() <= nowMs)
        ) {
          await expireStaleWindowRelays();
          throw refusal(
            "execution_host_relay_timeout",
            "The multi-window upload producer expired before supplying the next window",
          );
        }
        await waitForWake(observedVersion);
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
    }): Promise<boolean> {
      return db.transaction(async (tx) => {
        const now = await databaseNow(tx);
        const deadlineMs = inputAck.isFinal
          ? MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS
          : MULTI_WINDOW_WINDOW_DEADLINE_MS;
        const nextWindowExpiry = new Date(
          Math.min(now.getTime() + deadlineMs, row.expiresAt.getTime()),
        );
        const updated = await tx
          .update(executionHostReadRelays)
          .set(
            inputAck.isFinal
              ? {
                  windowState: "awaiting_final_reply",
                  windowLength: null,
                  windowSha256: null,
                  transferBytes: null,
                  transferClaimed: false,
                  windowExpiresAt: nextWindowExpiry,
                }
              : {
                  windowState: "awaiting_producer",
                  windowIndex: inputAck.windowIndex + 1,
                  windowOffset: BigInt(inputAck.nextOffset),
                  windowLength: null,
                  windowSha256: null,
                  transferBytes: null,
                  transferClaimed: false,
                  windowExpiresAt: nextWindowExpiry,
                },
          )
          .where(
            and(
              eq(executionHostReadRelays.id, row.id),
              eq(executionHostReadRelays.ownerGatewayId, gatewayId),
              eq(executionHostReadRelays.attemptId, attemptId),
              eq(executionHostReadRelays.state, "running"),
              eq(executionHostReadRelays.windowState, "window_claimed"),
              eq(executionHostReadRelays.windowIndex, inputAck.windowIndex),
              sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
            ),
          )
          .returning({ id: executionHostReadRelays.id });
        if (updated.length > 0) {
          await tx.execute(
            sql`SELECT pg_notify(${wakeChannel}, ${row.requesterGatewayId})`,
          );
          return true;
        }
        return false;
      });
    }

    return { claimWindow, waitAndClaimWindow, acknowledgeWindow };
  }

  async function handle(row: ReadRelay): Promise<void> {
    try {
      const lease = await readActiveDeliveryLease(db, row.hostId);

      if (!matches(lease, row) || lease.gatewayId !== gatewayId) {
        await report(row, null);

        return;
      }
      if (row.request.operation === "captureWorkspaceAttachment") {
        if (!input.dispatchCaptureLocal) throw refusal("execution_host_operation_unavailable", "Capture is unavailable");
        await report(row, await input.dispatchCaptureLocal(lease, row.request));
        return;
      }
      if (isProjectRelay(row.request)) {
        await report(row, input.dispatchProjectLocal ? await input.dispatchProjectLocal(lease, row.request) : null);
        return;
      }
      if (row.request.operation === "checkProjectRunner") {
        await report(row, input.dispatchRunnerCheckLocal ? await input.dispatchRunnerCheckLocal(lease, row.request) : null);
        return;
      }
      if (row.request.operation === "applyProjectBinding") {
        await report(row, await input.dispatchBindingLocal(lease, row.request));
        return;
      }
      if (row.request.operation === "openRuntimeObjectContent") {
        const { transfer, expectedReference, ...request } = row.request;
        const content = await input.dispatchObjectReadLocal(
          lease,
          request,
          expectedReference,
        );
        const { body, ...headers } = content;
        const transferBytes = await captureObjectWindow(
          body,
          headers,
          transfer,
        );
        await report(
          row,
          { status: headers.contentRange ? 206 : 200, body: headers },
          transferBytes,
        );
        return;
      }
      if (row.request.operation === "uploadRuntimeObject") {
        if ("multiWindow" in row.request) {
          if (!input.dispatchMultiWindowUploadLocal) {
            await report(row, null);
            return;
          }
          const multiRow = row as MultiWindowUploadRelayRow;
          await report(
            row,
            await input.dispatchMultiWindowUploadLocal(
              lease,
              multiRow,
              makeMultiWindowConsumerHelpers(multiRow),
            ),
          );
          return;
        }
        if (!row.transferBytes) throw runtimeObjectResponseIntegrityError();
        const request: UploadCommand = {
          operation: "uploadRuntimeObject",
          arguments: row.request.arguments,
        };
        await report(
          row,
          await input.dispatchObjectUploadLocal(
            lease,
            request,
            row.transferBytes,
          ),
        );
        return;
      }
      const sessionCommand = executionHostLedgerRelaySchema.safeParse(
        row.request,
      );

      if (sessionCommand.success) {
        await report(
          row,
          await input.dispatchLedgerCommandLocal(lease, sessionCommand.data),
        );

        return;
      }
      const parsed = readCommand({
        sessionId: row.sessionId,
        generation: row.generation.toString(),
        correlationId: row.id,
        kind: "command",
        payload: row.request,
      });

      await report(row, await input.readLocal(lease, parsed.payload));
    } catch (error) {
      const reason = error instanceof MaisterError ? error.details?.reason : undefined;
      log.warn(
        {
          relayId: row.id,
          operation: row.request.operation,
          reason: typeof reason === "string" && /^[a-z][a-z0-9_]{0,79}$/u.test(reason) ? reason : undefined,
          ...queryErrorDiagnostics(error),
        },
        "execution host relay read failed",
      );
      await report(
        row,
        error instanceof MaisterError &&
          error.details?.reason === "runtime_object_integrity_mismatch"
          ? {
              status: 400,
              body: {
                reason: "runtime_object_integrity_mismatch",
                message: error.message,
              },
            }
          : null,
      );
    }
  }

  async function claim(): Promise<void> {
    await expireStaleWindowRelays();
    const limit = maxInFlight - pending.size;

    if (limit <= 0) return;
    const rows = await db.transaction(async (tx) => {
      const available = await tx
        .select()
        .from(executionHostReadRelays)
        .where(
          and(
            eq(executionHostReadRelays.ownerGatewayId, gatewayId),
            eq(executionHostReadRelays.state, "queued"),
            sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
          ),
        )
        .orderBy(
          asc(executionHostReadRelays.createdAt),
          asc(executionHostReadRelays.id),
        )
        .limit(limit)
        .for("update", { skipLocked: true });

      if (available.length > 0)
        await tx
          .update(executionHostReadRelays)
          .set({ state: "running" })
          .where(
            inArray(
              executionHostReadRelays.id,
              available.map((row) => row.id),
            ),
          );

      return available;
    });

    for (const row of rows) {
      const task = handle(row)
        .catch((error: unknown) =>
          log.error(
            { relayId: row.id, ...queryErrorDiagnostics(error) },
            "execution host relay could not record completion",
          ),
        )
        .finally(() => {
          pending.delete(task);
          if (scanRequested) pump();
        });

      pending.add(task);
    }
  }

  function pump(): void {
    if (stopping) return;
    // A NOTIFY can arrive after the active scan has read its snapshot.
    // Coalesce those wakes into one follow-up when capacity is available.
    scanRequested = true;
    if (scan || pending.size >= maxInFlight) return;
    scanRequested = false;
    scan = claim()
      .catch((error: unknown) => {
        log.error(
          queryErrorDiagnostics(error),
          "execution host relay scan failed",
        );
      })
      .finally(() => {
        scan = undefined;
        if (scanRequested) pump();
      });
  }

  async function listen(): Promise<void> {
    const client = input.createListener?.();

    if (!client) return;
    const lost = (error?: Error): void => {
      if (listener !== client) return;
      listener = undefined;
      log.warn(
        { errorType: error?.name },
        "execution host relay listener disconnected",
      );
      void client
        .end()
        .catch((failure: unknown) =>
          log.warn(
            queryErrorDiagnostics(failure),
            "execution host relay listener cleanup failed",
          ),
        );
    };

    client.on("error", lost);
    client.on("end", lost);
    client.on("notification", (hint) => {
      if (hint.channel !== wakeChannel || !hint.payload) return;
      if (hint.payload === gatewayId) {
        wake();
        pump();
      }
      for (const notify of receiveWaiters.get(hint.payload) ?? []) notify();
    });
    try {
      await client.connect();
      await client.query("LISTEN maister_execution_host_read_relay");
      if (stopping) await client.end();
      else {
        listener = client;
        pump();
      }
    } catch (error) {
      log.warn(
        queryErrorDiagnostics(error),
        "execution host relay listener unavailable",
      );
      await client.end();
    }
  }

  const timer = setInterval(() => {
    if (!listener && !startingListener && input.createListener) {
      startingListener = listen()
        .catch((error: unknown) => {
          log.warn(
            queryErrorDiagnostics(error),
            "execution host relay listener failed",
          );
        })
        .finally(() => {
          startingListener = undefined;
        });
    }
    pump();
  }, relayPumpIntervalMs);

  timer.unref();

  async function readAcrossGateways(
    hostId: string,
    scope: ActiveDeliveryLease,
    read: ExecutionHostRelayOperation | ObjectDataCommand,
    range?: TransferWindow,
    signal?: AbortSignal,
  ): Promise<RelayResult> {
    if (stopping)
      throw refusal(
        "execution_host_gateway_draining",
        "Execution host gateway is shutting down",
      );
    const id = randomUUID();
    const duration = executionHostControlTimeoutMs(read.operation);
    const end = performance.now() + duration;

    await db.transaction(async (tx) => {
      await tx
        .select({ hostId: executionHostEnrollments.hostId })
        .from(executionHostEnrollments)
        .where(eq(executionHostEnrollments.hostId, hostId))
        .for("update");
      const current = await readActiveDeliveryLease(tx, hostId);

      if (!matches(current, scope) || current.gatewayId !== scope.gatewayId)
        throw refusal(
          "execution_host_lease_changed",
          "Execution host authority changed before dispatch",
        );
      const now = await databaseNow(tx);
      signal?.throwIfAborted();
      const expiry = new Date(now.getTime() + duration);

      await tx.execute(sql`
        UPDATE execution_host_read_relays
           SET state = 'failed',
               transfer_bytes = NULL,
               transfer_claimed = false,
               window_length = NULL,
               window_sha256 = NULL
         WHERE state IN ('queued', 'running')
           AND window_state <> 'single'
           AND window_expires_at IS NOT NULL
           AND window_expires_at <= ${now}
      `);
      await tx.execute(sql`
        DELETE FROM execution_host_read_relays WHERE id IN (
          SELECT id FROM execution_host_read_relays WHERE expires_at <= ${now}
          ORDER BY expires_at LIMIT 64 FOR UPDATE SKIP LOCKED
        )
      `);
      const isTransferPredicate = sql`(${executionHostReadRelays.request}->'transfer' IS NOT NULL OR ${executionHostReadRelays.windowState} <> 'single')`;
      const notTransferPredicate = sql`(${executionHostReadRelays.request}->'transfer' IS NULL AND ${executionHostReadRelays.windowState} = 'single')`;
      const live = await tx
        .select({ id: executionHostReadRelays.id })
        .from(executionHostReadRelays)
        .where(
          and(
            eq(executionHostReadRelays.hostId, hostId),
            inArray(executionHostReadRelays.state, ["queued", "running"]),
            gt(executionHostReadRelays.expiresAt, now),
            range ? isTransferPredicate : notTransferPredicate,
          ),
        )
        .limit(maxInFlight);

      if (live.length >= (range ? 2 : maxInFlight))
        throw refusal(
          "execution_host_read_pressure",
          "The execution host has too many pending reads",
        );
      if (range) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext('maister.execution-host.transfer-window'))`,
        );
        const liveRanges = await tx
          .select({ id: executionHostReadRelays.id })
          .from(executionHostReadRelays)
          .where(
            and(
              inArray(executionHostReadRelays.state, ["queued", "running"]),
              gt(executionHostReadRelays.expiresAt, now),
              isTransferPredicate,
            ),
          )
          .limit(8);
        if (liveRanges.length >= 8)
          throw refusal(
            "execution_host_read_pressure",
            "The installation has too many pending data windows",
          );
      }
      let request: ExecutionHostRelayOperation;

      if (
        read.operation === "openRuntimeObjectContent" ||
        read.operation === "uploadRuntimeObject"
      ) {
        if (!range)
          throw new Error("An object relay requires a verified range");
        const evidence = {
          transferId: id,
          length: range.length,
          offset: String(range.start),
          sha256: range.sha256,
          expiresAt: new Date(
            now.getTime() + Math.min(duration, 15_000),
          ).toISOString(),
        };
        request =
          read.operation === "openRuntimeObjectContent"
            ? {
                ...read,
                ...(range.expectedReference
                  ? { expectedReference: range.expectedReference }
                  : {}),
                transfer: {
                  ...evidence,
                  operation: read.operation,
                  direction: "toWeb",
                },
              }
            : {
                operation: read.operation,
                arguments: read.arguments,
                transfer: {
                  ...evidence,
                  operation: read.operation,
                  direction: "toHost",
                },
              };
      } else request = read;
      await tx.insert(executionHostReadRelays).values({
        id,
        hostId,
        sessionId: scope.sessionId,
        generation: scope.generation,
        ownerGatewayId: scope.gatewayId,
        requesterGatewayId: gatewayId,
        request,
        ...(range?.bytes ? { transferBytes: Buffer.from(range.bytes) } : {}),
        createdAt: now,
        expiresAt: expiry,
      });
      await tx.execute(
        sql`SELECT pg_notify(${wakeChannel}, ${scope.gatewayId})`,
      );
    });
    try {
      while (!stopping && performance.now() < end) {
        signal?.throwIfAborted();
        const observedVersion = wakeVersion;
        const [row] = await db
          .select({
            state: executionHostReadRelays.state,
            result: executionHostReadRelays.result,
            transferBytes: sql<Buffer | null>`CASE WHEN ${executionHostReadRelays.state} = 'done' THEN ${executionHostReadRelays.transferBytes} ELSE NULL END`,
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
            "The socket owner could not complete the execution host operation",
          );
        if (row.state === "done" && row.result) {
          const current = await readActiveDeliveryLease(db, hostId);

          if (matches(current, scope) && current.gatewayId === scope.gatewayId)
            return { reply: row.result, transferBytes: row.transferBytes };
          throw refusal(
            "execution_host_lease_changed",
            "Execution host authority changed before returning the read",
          );
        }
        const liveLease = await readActiveDeliveryLease(db, hostId);
        if (!matches(liveLease, scope) || liveLease.gatewayId !== scope.gatewayId)
          throw refusal(
            "execution_host_lease_changed",
            "Execution host authority changed while waiting for the relay",
          );
        await waitForWake(observedVersion);
      }
      throw refusal(
        "execution_host_relay_timeout",
        "The execution host relay did not reply before its deadline",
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
  }

  function track(request: Promise<RelayResult>): Promise<RelayResult> {
    const active = request.finally(() => requests.delete(active));

    requests.add(active);

    return active;
  }

  async function request(
    hostId: string,
    scope: ActiveDeliveryLease,
    read: ExecutionHostRelayOperation,
  ): Promise<ExecutionHostReadResult> {
    return (await track(readAcrossGateways(hostId, scope, read))).reply;
  }

  function requestObjectRead(
    hostId: string,
    scope: ActiveDeliveryLease,
    read: ObjectDataCommand,
    range: TransferWindow,
    signal?: AbortSignal,
  ): Promise<RelayResult> {
    return track(readAcrossGateways(hostId, scope, read, range, signal));
  }

  async function shutdown(): Promise<void> {
    stopping = true;
    wake();
    for (const subscribers of receiveWaiters.values())
      for (const notify of subscribers) notify();
    clearInterval(timer);
    const connected = listener;

    listener = undefined;
    await connected?.end();
    await startingListener;
    await scan;
    await Promise.all(pending);
    await Promise.allSettled(requests);
  }

  async function requestObjectUpload(
    hostId: string,
    scope: ActiveDeliveryLease,
    read: UploadCommand,
    sha256: string,
    bytes: Uint8Array,
  ): Promise<ExecutionHostReadResult> {
    return (
      await track(
        readAcrossGateways(hostId, scope, read, {
          length: bytes.byteLength,
          start: 0,
          sha256,
          bytes,
        }),
      )
    ).reply;
  }
  async function requestMultiWindowUpload(
    hostId: string,
    scope: ActiveDeliveryLease,
    read: UploadCommand,
    source: MultiWindowUploadSource,
    signal?: AbortSignal,
  ): Promise<ExecutionHostReadResult> {
    if (stopping)
      throw refusal(
        "execution_host_gateway_draining",
        "Execution host gateway is shutting down",
      );
    const plan = planObjectUploadWindows(source.totalLength);
    const firstPlan = plan[0];
    if (!firstPlan) throw new Error("Empty upload window plan");
    const firstBytes = await source.readWindow(
      firstPlan.offset,
      firstPlan.length,
    );
    if (firstBytes.byteLength !== firstPlan.length)
      throw runtimeObjectResponseIntegrityError();
    const firstSha256 = createHash("sha256").update(firstBytes).digest("hex");

    const id = randomUUID();
    const attemptId = randomUUID();
    const duration = executionHostControlTimeoutMs("uploadRuntimeObject", {
      multiWindowV2: true,
    });
    const end = performance.now() + duration;
    let attemptExpiry = new Date(Date.now() + duration);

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

    await db.transaction(async (tx) => {
      await tx
        .select({ hostId: executionHostEnrollments.hostId })
        .from(executionHostEnrollments)
        .where(eq(executionHostEnrollments.hostId, hostId))
        .for("update");
      const current = await readActiveDeliveryLease(tx, hostId);
      if (!matches(current, scope) || current.gatewayId !== scope.gatewayId)
        throw refusal(
          "execution_host_lease_changed",
          "Execution host authority changed before dispatch",
        );
      const now = await databaseNow(tx);
      signal?.throwIfAborted();
      attemptExpiry = new Date(now.getTime() + duration);
      const windowExpiry = new Date(
        Math.min(
          now.getTime() + MULTI_WINDOW_WINDOW_DEADLINE_MS,
          attemptExpiry.getTime(),
        ),
      );

      await tx.execute(sql`
        UPDATE execution_host_read_relays
           SET state = 'failed',
               transfer_bytes = NULL,
               transfer_claimed = false,
               window_length = NULL,
               window_sha256 = NULL
         WHERE state IN ('queued', 'running')
           AND window_state <> 'single'
           AND window_expires_at IS NOT NULL
           AND window_expires_at <= ${now}
      `);
      await tx.execute(sql`
        DELETE FROM execution_host_read_relays WHERE id IN (
          SELECT id FROM execution_host_read_relays WHERE expires_at <= ${now}
          ORDER BY expires_at LIMIT 64 FOR UPDATE SKIP LOCKED
        )
      `);
      const isTransferPredicate = sql`(${executionHostReadRelays.request}->'transfer' IS NOT NULL OR ${executionHostReadRelays.windowState} <> 'single')`;
      const liveHost = await tx
        .select({ id: executionHostReadRelays.id })
        .from(executionHostReadRelays)
        .where(
          and(
            eq(executionHostReadRelays.hostId, hostId),
            inArray(executionHostReadRelays.state, ["queued", "running"]),
            gt(executionHostReadRelays.expiresAt, now),
            isTransferPredicate,
          ),
        )
        .limit(2);
      if (liveHost.length >= 2)
        throw refusal(
          "execution_host_read_pressure",
          "The execution host has too many pending data transfers",
        );

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('maister.execution-host.transfer-window'))`,
      );
      const liveInstall = await tx
        .select({ id: executionHostReadRelays.id })
        .from(executionHostReadRelays)
        .where(
          and(
            inArray(executionHostReadRelays.state, ["queued", "running"]),
            gt(executionHostReadRelays.expiresAt, now),
            isTransferPredicate,
          ),
        )
        .limit(8);
      if (liveInstall.length >= 8)
        throw refusal(
          "execution_host_read_pressure",
          "The installation has too many pending data windows",
        );

      const firstOffer = buildOfferPayload(
        0,
        firstPlan.offset,
        firstPlan.length,
        firstSha256,
        now.getTime(),
        windowExpiry.getTime(),
        attemptExpiry.getTime(),
      );
      const request: HttpsMultiWindowUploadRelay = {
        operation: "uploadRuntimeObject",
        arguments: read.arguments,
        multiWindow: {
          attemptId,
          totalLength: source.totalLength,
          objectSha256: source.objectSha256,
          generation: source.generation,
          ...(source.assignmentId !== undefined
            ? { assignmentId: source.assignmentId }
            : {}),
          ...(source.commandAttempts !== undefined
            ? { commandAttempts: source.commandAttempts }
            : {}),
          windowOffer: firstOffer,
        },
      };
      await tx.insert(executionHostReadRelays).values({
        id,
        hostId,
        sessionId: scope.sessionId,
        generation: scope.generation,
        ownerGatewayId: scope.gatewayId,
        requesterGatewayId: gatewayId,
        request,
        transferBytes: Buffer.from(firstBytes),
        transferClaimed: false,
        attemptId,
        windowIndex: 0,
        windowOffset: BigInt(firstPlan.offset),
        windowLength: firstPlan.length,
        windowSha256: firstSha256,
        windowState: "window_ready",
        windowExpiresAt: windowExpiry,
        createdAt: now,
        expiresAt: attemptExpiry,
      });
      await tx.execute(
        sql`SELECT pg_notify(${wakeChannel}, ${scope.gatewayId})`,
      );
    });

    const produceNextWindow = async (windowIndex: number): Promise<void> => {
      const planned = plan[windowIndex];
      if (!planned) throw runtimeObjectResponseIntegrityError();
      const bytes = await source.readWindow(planned.offset, planned.length);
      if (bytes.byteLength !== planned.length)
        throw runtimeObjectResponseIntegrityError();
      const windowSha256 = createHash("sha256").update(bytes).digest("hex");

      await db.transaction(async (tx) => {
        const now = await databaseNow(tx);
        if (now.getTime() >= attemptExpiry.getTime()) return;
        const windowExpiry = new Date(
          Math.min(
            now.getTime() + MULTI_WINDOW_WINDOW_DEADLINE_MS,
            attemptExpiry.getTime(),
          ),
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
        const request: HttpsMultiWindowUploadRelay = {
          operation: "uploadRuntimeObject",
          arguments: read.arguments,
          multiWindow: {
            attemptId,
            totalLength: source.totalLength,
            objectSha256: source.objectSha256,
            generation: source.generation,
            ...(source.assignmentId !== undefined
              ? { assignmentId: source.assignmentId }
              : {}),
            ...(source.commandAttempts !== undefined
              ? { commandAttempts: source.commandAttempts }
              : {}),
            windowOffer: nextOffer,
          },
        };
        const updated = await tx
          .update(executionHostReadRelays)
          .set({
            request,
            transferBytes: Buffer.from(bytes),
            transferClaimed: false,
            windowLength: planned.length,
            windowSha256,
            windowState: "window_ready",
            windowExpiresAt: windowExpiry,
          })
          .where(
            and(
              eq(executionHostReadRelays.id, id),
              eq(executionHostReadRelays.requesterGatewayId, gatewayId),
              eq(executionHostReadRelays.attemptId, attemptId),
              eq(executionHostReadRelays.state, "running"),
              eq(executionHostReadRelays.windowState, "awaiting_producer"),
              eq(executionHostReadRelays.windowIndex, windowIndex),
              sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
            ),
          )
          .returning({ id: executionHostReadRelays.id });
        if (updated.length > 0) {
          await tx.execute(
            sql`SELECT pg_notify(${wakeChannel}, ${scope.gatewayId})`,
          );
        }
      });
    };

    try {
      while (!stopping && performance.now() < end) {
        signal?.throwIfAborted();
        const observedVersion = wakeVersion;
        const [row] = await db
          .select({
            state: executionHostReadRelays.state,
            result: executionHostReadRelays.result,
            windowState: executionHostReadRelays.windowState,
            windowIndex: executionHostReadRelays.windowIndex,
            windowExpiresAt: executionHostReadRelays.windowExpiresAt,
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
        if (
          row.windowExpiresAt &&
          row.windowExpiresAt.getTime() <= Date.now()
        ) {
          await expireStaleWindowRelays();
          throw refusal(
            "execution_host_relay_timeout",
            "The multi-window upload window expired before completion",
          );
        }
        if (
          row.state === "running" &&
          row.windowState === "awaiting_producer"
        ) {
          await produceNextWindow(row.windowIndex);
          continue;
        }
        await waitForWake(observedVersion);
      }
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
  }

  function subscribeReceive(gateway: string, notify: () => void): () => void {
    const watchers = receiveWaiters.get(gateway) ?? new Set<() => void>();

    watchers.add(notify);
    receiveWaiters.set(gateway, watchers);

    return () => {
      watchers.delete(notify);
      if (watchers.size === 0) receiveWaiters.delete(gateway);
    };
  }

  return {
    request,
    requestObjectRead,
    requestObjectUpload,
    requestMultiWindowUpload,
    expireStaleWindowRelays,
    shutdown,
    subscribeReceive,
  };
}
