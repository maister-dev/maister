import "server-only";

import type { Client } from "pg";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { ActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import type { ExecutionHostRelayOperation } from "../../../../../runtime/execution-host-control";
import type { ExecutionHostReadResult } from "../../../../../runtime/execution-host-reads";
import type { ObjectDataCommand } from "../../../../../runtime/execution-host-object-transfer";
import type {
  MultiWindowUploadRelayRow,
  ReadRelay,
  RelayResult,
  TransferWindow,
  UploadCommand,
  WssReadRelayInput,
} from "./lease-and-ack";

import { randomUUID } from "node:crypto";

import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import pino from "pino";

import { executionHostControlTimeoutMs } from "../../../../../runtime/execution-host-control";
import { isProjectRelay } from "../../../../../runtime/execution-host-project-operation";
import { readCommand } from "../../../../../runtime/execution-host-reads";

import { executionHostLedgerRelaySchema } from "../ledger-control";
import {
  expireStaleWindowRelaysInTx,
  matches,
  maxInFlight,
  refusal,
  relayPumpIntervalMs,
  wakeChannel,
} from "./lease-and-ack";
import {
  captureObjectWindow,
  makeMultiWindowConsumerHelpers,
} from "./multi-window";

import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import {
  executionHostEnrollments,
  executionHostReadRelays,
} from "@/lib/db/schema";
import { databaseNow } from "@/lib/execution-host/enrollment/invitations";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { MaisterError } from "@/lib/errors";
import { runtimeObjectResponseIntegrityError } from "@/lib/execution-host/runtime-object-response";

const log = pino({ name: "execution-host-read-relay" });

export function createRelayDispatcher(input: WssReadRelayInput) {
  const { db, gatewayId } = input;
  const pending = new Set<Promise<void>>();
  const requests = new Set<Promise<RelayResult | ExecutionHostReadResult>>();
  const waiters = new Set<() => void>();
  const receiveWaiters = new Map<string, Set<() => void>>();
  let wakeVersion = 0;
  let scan: Promise<void> | undefined;
  let scanRequested = false;
  let claimDeferred = false;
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

      deadline.unref();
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
          transferBytes: isMultiWindow || !result ? null : transferBytes,
          ...(isMultiWindow
            ? {
                transferClaimed: false,
                windowLength: null,
                windowSha256: null,
              }
            : !result
              ? { transferClaimed: false }
              : {}),
        })
        .where(
          and(
            eq(executionHostReadRelays.id, row.id),
            eq(executionHostReadRelays.ownerGatewayId, gatewayId),
            eq(executionHostReadRelays.state, "running"),
            ...(result
              ? [
                  sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
                  sql`(${executionHostReadRelays.windowExpiresAt} IS NULL OR ${executionHostReadRelays.windowExpiresAt} > statement_timestamp())`,
                ]
              : []),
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
    return db.transaction(expireStaleWindowRelaysInTx);
  }

  const helperCtx = {
    db,
    gatewayId,
    isStopping: () => stopping,
    getWakeVersion: () => wakeVersion,
    waitForWake,
    expireStaleWindowRelays,
  };

  async function handle(row: ReadRelay): Promise<void> {
    try {
      const lease = await readActiveDeliveryLease(db, row.hostId);

      if (!matches(lease, row) || lease.gatewayId !== gatewayId) {
        log.warn(
          {
            relayId: row.id,
            operation: row.request.operation,
            hasLease: Boolean(lease),
            leaseGatewayMatches: lease?.gatewayId === gatewayId,
          },
          "execution host relay lease unavailable",
        );
        await report(row, null);

        return;
      }
      if (row.request.operation === "captureWorkspaceAttachment") {
        if (!input.dispatchCaptureLocal)
          throw refusal(
            "execution_host_operation_unavailable",
            "Capture is unavailable",
          );
        await report(row, await input.dispatchCaptureLocal(lease, row.request));

        return;
      }
      if (row.request.operation === "verifyWorkspaceOutputs") {
        if (!input.dispatchOutputVerificationLocal) {
          throw refusal(
            "execution_host_operation_unavailable",
            "Output verification is unavailable",
          );
        }
        await report(
          row,
          await input.dispatchOutputVerificationLocal(lease, row.request),
        );

        return;
      }
      if (isProjectRelay(row.request)) {
        await report(
          row,
          input.dispatchProjectLocal
            ? await input.dispatchProjectLocal(lease, row.request)
            : null,
        );

        return;
      }
      if (row.request.operation === "checkProjectRunner") {
        await report(
          row,
          input.dispatchRunnerCheckLocal
            ? await input.dispatchRunnerCheckLocal(lease, row.request)
            : null,
        );

        return;
      }
      if (row.request.operation === "applyProjectBinding") {
        await report(row, await input.dispatchBindingLocal(lease, row.request));

        return;
      }
      if (row.request.operation === "applyCompanyBinding") {
        await report(
          row,
          input.dispatchCompanyBindingLocal
            ? await input.dispatchCompanyBindingLocal(lease, row.request)
            : null,
        );

        return;
      }
      if (row.request.operation === "probeCompanyFacade") {
        await report(
          row,
          input.dispatchCompanyFacadeLocal
            ? await input.dispatchCompanyFacadeLocal(lease, row.request)
            : null,
        );

        return;
      }
      if (row.request.operation === "checkCompanyRunner") {
        await report(
          row,
          input.dispatchCompanyRunnerCheckLocal
            ? await input.dispatchCompanyRunnerCheckLocal(lease, row.request)
            : null,
        );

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
              makeMultiWindowConsumerHelpers(helperCtx, multiRow, lease),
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
      const reason =
        error instanceof MaisterError ? error.details?.reason : undefined;

      log.warn(
        {
          relayId: row.id,
          operation: row.request.operation,
          reason:
            typeof reason === "string" && /^[a-z][a-z0-9_]{0,79}$/u.test(reason)
              ? reason
              : undefined,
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

    if (limit <= 0) {
      claimDeferred = true;

      return;
    }
    claimDeferred = false;
    const rows = await db.transaction(async (tx) => {
      const available = await tx
        .select()
        .from(executionHostReadRelays)
        .where(
          and(
            eq(executionHostReadRelays.ownerGatewayId, gatewayId),
            eq(executionHostReadRelays.state, "queued"),
            sql`${executionHostReadRelays.expiresAt} > statement_timestamp()`,
            sql`(${executionHostReadRelays.windowExpiresAt} IS NULL OR ${executionHostReadRelays.windowExpiresAt} > statement_timestamp())`,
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
          if (scanRequested || claimDeferred) {
            claimDeferred = false;
            pump();
          }
        });

      pending.add(task);
    }
  }

  function pump(): void {
    if (stopping) return;
    scanRequested = true;
    if (scan) return;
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

  async function admitRelay(
    tx: ExecutionDbTransaction,
    hostId: string,
    scope: ActiveDeliveryLease,
    lane: "control" | "transfer",
    signal?: AbortSignal,
  ): Promise<Date> {
    const transfer = lane === "transfer";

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
    signal?.throwIfAborted();

    await expireStaleWindowRelaysInTx(tx);
    let now = await databaseNow(tx);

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
          sql`(${executionHostReadRelays.windowExpiresAt} IS NULL OR ${executionHostReadRelays.windowExpiresAt} > ${now})`,
          transfer ? isTransferPredicate : notTransferPredicate,
        ),
      )
      .limit(maxInFlight);

    if (live.length >= (transfer ? 2 : maxInFlight))
      throw refusal(
        "execution_host_read_pressure",
        "The execution host has too many pending reads",
      );
    if (transfer) {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('maister.execution-host.transfer-window'))`,
      );
      now = await databaseNow(tx);
      signal?.throwIfAborted();
      const liveRanges = await tx
        .select({ id: executionHostReadRelays.id })
        .from(executionHostReadRelays)
        .where(
          and(
            inArray(executionHostReadRelays.state, ["queued", "running"]),
            gt(executionHostReadRelays.expiresAt, now),
            sql`(${executionHostReadRelays.windowExpiresAt} IS NULL OR ${executionHostReadRelays.windowExpiresAt} > ${now})`,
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

    return now;
  }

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
      const now = await admitRelay(
        tx,
        hostId,
        scope,
        range ? "transfer" : "control",
        signal,
      );
      const expiry = new Date(now.getTime() + duration);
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

        if (
          !matches(liveLease, scope) ||
          liveLease.gatewayId !== scope.gatewayId
        )
          throw refusal(
            "execution_host_lease_changed",
            "Execution host authority changed while waiting for the relay",
          );
        await waitForWake(observedVersion);
      }
      if (stopping)
        throw refusal(
          "execution_host_gateway_draining",
          "The execution host gateway is shutting down",
        );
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

  function track<T extends RelayResult | ExecutionHostReadResult>(
    request: Promise<T>,
  ): Promise<T> {
    const active = request.finally(() => requests.delete(active));

    requests.add(active);

    return active;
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
    admitRelay,
    readAcrossGateways,
    track,
    expireStaleWindowRelays,
    shutdown,
    subscribeReceive,
    isStopping: () => stopping,
    getWakeVersion: () => wakeVersion,
    waitForWake,
  };
}
