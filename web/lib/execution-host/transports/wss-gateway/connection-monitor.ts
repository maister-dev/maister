import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Db } from "@/lib/execution-host/db";
import type {
  ActiveDeliveryLease,
  WssAttachment,
} from "@/lib/execution-host/enrollment/session-lease";
import type { ExecutionHostControl } from "../../../../../runtime/execution-host-control";
import type {
  ObjectTransferOffer,
  ObjectWindowAck,
  ObjectWindowOffer,
} from "../../../../../runtime/execution-host-object-transfer";
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "../../../../../runtime/execution-host-reads";
import type { createWssObjectDataGateway } from "../wss-object-data";
import type { PendingRead, ReaderEntry, WssReadRelayHandle } from "./types";

import { randomBytes, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { WebSocket, WebSocketServer } from "ws";

import {
  EXECUTION_HOST_CONTROL_PROTOCOL,
  executionHostControlTimeoutMs,
  ledgerCommandId,
  permitsExecutionHostControl,
  readLedgerFault,
  readWssCommand,
  readWssReply,
} from "../../../../../runtime/execution-host-control";
import {
  OBJECT_DATA_PROTOCOL,
  readObjectWindowAck,
} from "../../../../../runtime/execution-host-object-transfer";
import {
  decodeControlJson,
  HOST_CONTROL_MAX_BYTES,
  HOST_WSS_MAX_BYTES,
} from "../../../../../runtime/execution-host-reads";

import {
  assertExecutionHostReadOwner,
  validateExecutionHostReadResult,
} from "../read-authority";
import {
  attachmentHeader,
  log,
  maxReadsPerSocket,
  maxSockets,
  rejectUpgrade,
  unavailable,
} from "./types";

import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { executionHosts } from "@/lib/db/schema";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";
import {
  attachWssOffer,
  closeWssAttachment,
  readActiveDeliveryLease,
  renewWssAttachment,
  wssAttachmentStatus,
} from "@/lib/execution-host/enrollment/session-lease";
import { startRuntimeEventConsumer } from "@/lib/execution-host/events/consumer";
import { createOutboundEventTransport } from "@/lib/execution-host/events/outbound-delivery";
import { MaisterError } from "@/lib/errors";
import { EXECUTION_HOST_WSS_PATH } from "@/lib/server-lifecycle";

export function createConnectionMonitor(input: {
  db: Db;
  gatewayId: string;
  objectData: ReturnType<typeof createWssObjectDataGateway>;
  pingIntervalMs?: number;
  getHooks: () => {
    forgetCapability: (hostId: string) => void;
    triggerCapabilities: (lease: ActiveDeliveryLease) => void;
    reconcileBindings: (lease: ActiveDeliveryLease) => void;
    relay: WssReadRelayHandle;
  };
}) {
  const {
    db,
    gatewayId,
    objectData,
    pingIntervalMs = 4_000,
    getHooks,
  } = input;
  const handshakes = new WeakMap<IncomingMessage, WssAttachment>();
  const connections = new Set<Duplex>();
  const readers = new Map<string, ReaderEntry>();
  const cleanups = new Set<Promise<void>>();
  let draining = false;
  let shutdownPromise: Promise<void> | undefined;

  const server = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: HOST_WSS_MAX_BYTES,
    handleProtocols: (protocols) =>
      protocols.has(EXECUTION_HOST_CONTROL_PROTOCOL)
        ? EXECUTION_HOST_CONTROL_PROTOCOL
        : false,
  });

  server.on("headers", (headers, request) => {
    const attachment = handshakes.get(request);

    if (attachment)
      headers.push(`${attachmentHeader}: ${attachment.attachmentId}`);
  });

  function release(attachment: WssAttachment): void {
    getHooks().forgetCapability(attachment.hostId);
    const cleanup = closeWssAttachment(db, attachment).catch(
      (error: unknown) => {
        log.error(
          {
            attachmentId: attachment.attachmentId,
            ...queryErrorDiagnostics(error),
          },
          "execution host attachment cleanup failed",
        );
      },
    );

    cleanups.add(cleanup);
    void cleanup.finally(() => cleanups.delete(cleanup));
  }

  async function dispatchLocal(
    lease: ActiveDeliveryLease,
    request: ExecutionHostControl,
    transfer?: ObjectTransferOffer | ObjectWindowOffer,
    onWindowAck?: (ack: ObjectWindowAck) => void,
    timeoutMsOverride?: number,
  ): Promise<ExecutionHostReadResult> {
    if (draining)
      throw unavailable(
        "execution_host_gateway_draining",
        "Execution host gateway is shutting down",
      );
    const reader = lease.attachmentId
      ? readers.get(lease.attachmentId)
      : undefined;

    if (
      lease.gatewayId !== gatewayId ||
      !reader ||
      reader.socket.readyState !== WebSocket.OPEN
    )
      throw unavailable(
        "execution_host_gateway_unavailable",
        "The host has no live read channel on this Web instance",
      );
    if (!permitsExecutionHostControl(lease.effectiveOperations, request))
      throw unavailable(
        "execution_host_operation_unavailable",
        "The host did not negotiate this read operation",
      );
    if (
      reader.pending.size >= maxReadsPerSocket ||
      reader.socket.bufferedAmount > HOST_CONTROL_MAX_BYTES
    )
      throw unavailable(
        "execution_host_read_pressure",
        "The host has too many pending reads",
      );
    const correlationId =
      request.operation === "transferProjectWindow"
        ? request.arguments[0].correlationId
        : (transfer?.correlationId ?? randomUUID());
    const command = readWssCommand({
      kind: "command",
      sessionId: lease.sessionId,
      generation: lease.generation.toString(),
      correlationId,
      payload: request,
    });
    const encoded = JSON.stringify(command);

    if (Buffer.byteLength(encoded) > HOST_CONTROL_MAX_BYTES) {
      throw new MaisterError(
        "PRECONDITION",
        "Execution host control frame exceeds its limit",
      );
    }

    return new Promise((resolve, reject) => {
      const deadline = setTimeout(
        () => {
          reader.pending.delete(correlationId);
          reject(
            unavailable(
              "execution_host_read_timeout",
              "Execution host read timed out",
            ),
          );
        },
        timeoutMsOverride ??
          executionHostControlTimeoutMs(request.operation, {
            multiWindowV2: transfer?.kind === "window_offer",
          }),
      );

      reader.pending.set(correlationId, {
        command,
        resolve,
        reject,
        deadline,
        ...(onWindowAck ? { onWindowAck } : {}),
      });
      const sendError = (error?: Error): void => {
        if (!error || !reader.pending.delete(correlationId)) return;
        clearTimeout(deadline);
        reject(
          unavailable(
            "execution_host_read_send_failed",
            "Execution host read could not be delivered",
          ),
        );
      };

      if (transfer) reader.socket.send(JSON.stringify(transfer), sendError);
      reader.socket.send(encoded, sendError);
    });
  }

  async function readLocal(
    lease: ActiveDeliveryLease,
    request: ExecutionHostRead,
  ): Promise<ExecutionHostReadResult> {
    await assertExecutionHostReadOwner(
      db,
      lease.hostId,
      request,
      lease.effectiveOperations,
    );
    const result = await dispatchLocal(lease, request);

    await validateExecutionHostReadResult(db, lease.hostId, request, result);

    return result;
  }

  async function revalidateLedgerLease(
    lease: ActiveDeliveryLease,
  ): Promise<ActiveDeliveryLease> {
    const current = await readActiveDeliveryLease(db, lease.hostId);

    if (
      !current ||
      current.sessionId !== lease.sessionId ||
      current.generation !== lease.generation ||
      current.gatewayId !== gatewayId
    ) {
      throw unavailable(
        "execution_host_lease_changed",
        "Execution host authority changed before command delivery",
      );
    }

    return current;
  }

  function monitor(socket: WebSocket, attachment: WssAttachment): void {
    const pending = new Map<string, PendingRead>();

    readers.set(attachment.attachmentId, { socket, pending });
    let checking = false;
    let renewing = false;
    let renewPending = false;
    let eventsBound = false;
    let stopEvents: (() => void) | undefined;
    const expectedPongs: Buffer[] = [];
    const triggerRenewal = (): void => {
      if (renewing) {
        renewPending = true;

        return;
      }
      renewing = true;
      void renewWssAttachment(db, attachment)
        .then((renewed) => {
          if (!renewed) {
            log.warn(
              { attachmentId: attachment.attachmentId },
              "execution host lease renewal did not extend active lease",
            );
          }
        })
        .catch((error: unknown) => {
          log.error(
            {
              attachmentId: attachment.attachmentId,
              ...queryErrorDiagnostics(error),
            },
            "execution host lease renewal failed",
          );
          socket.close(1011, "Lease renewal unavailable");
        })
        .finally(() => {
          renewing = false;
          if (
            renewPending &&
            !draining &&
            socket.readyState === WebSocket.OPEN
          ) {
            renewPending = false;
            triggerRenewal();
          }
        });
    };
    const observe = setInterval(() => {
      if (checking || socket.readyState !== WebSocket.OPEN) return;
      checking = true;
      void wssAttachmentStatus(db, attachment)
        .then(async (status) => {
          if (status === "closed") {
            socket.close(1008, "Session authority expired");

            return;
          }
          if (status !== "active" || draining) return;
          const lease = await readActiveDeliveryLease(db, attachment.hostId);

          if (!lease || lease.attachmentId !== attachment.attachmentId) return;
          const hooks = getHooks();

          hooks.triggerCapabilities(lease);
          hooks.reconcileBindings(lease);
          if (
            eventsBound ||
            !lease.effectiveOperations.includes("streamRuntimeEvents") ||
            !lease.effectiveOperations.includes("acknowledgeRuntimeEvents")
          )
            return;
          const [host] = await db
            .select({ hostKey: executionHosts.hostKey })
            .from(executionHosts)
            .where(eq(executionHosts.id, attachment.hostId));

          if (!host || draining || socket.readyState !== WebSocket.OPEN) return;
          stopEvents = startRuntimeEventConsumer({
            db,
            executionHostId: attachment.hostId,
            transport: createOutboundEventTransport({
              db,
              lease,
              hostKey: host.hostKey,
              request: (operation) => dispatchLocal(lease, operation),
            }),
            delivery: lease,
          });
          eventsBound = true;
        })
        .catch((error: unknown) => {
          log.error(
            {
              attachmentId: attachment.attachmentId,
              ...queryErrorDiagnostics(error),
            },
            "execution host socket authority check failed",
          );
          socket.close(1011, "Session check unavailable");
        })
        .finally(() => {
          checking = false;
        });
    }, 1000);
    const ping = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        const nonce = randomBytes(16);

        if (expectedPongs.length >= 2) expectedPongs.shift();
        expectedPongs.push(nonce);
        socket.ping(nonce);
      }
    }, pingIntervalMs);

    socket.on("pong", (payload: Buffer) => {
      const matchedIndex = expectedPongs.findIndex((expected) =>
        expected.equals(payload),
      );

      if (matchedIndex === -1) return;
      expectedPongs.splice(0, matchedIndex + 1);
      triggerRenewal();
    });
    socket.on("message", (data, binary) => {
      void (async () => {
        if (binary)
          throw new Error("The execution control lane requires JSON text");
        const decoded = decodeControlJson(data, HOST_WSS_MAX_BYTES);

        if (
          decoded &&
          typeof decoded === "object" &&
          "kind" in decoded &&
          decoded.kind === "window_ack"
        ) {
          const ack = readObjectWindowAck(decoded);
          const waiting = pending.get(ack.correlationId);

          if (!waiting) {
            log.debug(
              { correlationId: ack.correlationId },
              "ignored late execution host window ack",
            );

            return;
          }
          if (
            ack.sessionId !== waiting.command.sessionId ||
            ack.generation !== waiting.command.generation ||
            waiting.command.payload.operation !== "uploadRuntimeObject"
          ) {
            throw new Error(
              "Execution host window ack did not match the dispatched upload",
            );
          }
          // Do NOT delete pending entry before final reply arrives!
          waiting.onWindowAck?.(ack);

          return;
        }
        const frame = readWssReply(decoded);
        const bytes = Array.isArray(data)
          ? data.reduce((total, chunk) => total + chunk.length, 0)
          : data.byteLength;

        if (
          frame.payload.operation !== "streamRuntimeEvents" &&
          bytes > HOST_CONTROL_MAX_BYTES
        )
          throw new Error("Execution host control reply exceeds its limit");
        const waiting = pending.get(frame.correlationId);

        if (!waiting) {
          log.debug(
            { correlationId: frame.correlationId },
            "ignored late execution host reply",
          );

          return;
        }
        if (
          frame.sessionId !== waiting.command.sessionId ||
          frame.generation !== waiting.command.generation ||
          frame.payload.operation !== waiting.command.payload.operation
        )
          throw new Error(
            "Execution host reply did not match the dispatched operation",
          );
        const authority = await readActiveDeliveryLease(db, attachment.hostId);

        if (pending.get(frame.correlationId) !== waiting) return;
        if (authority)
          readLedgerFault(
            frame.payload.result,
            authority.effectiveOperations,
            frame.correlationId,
            ledgerCommandId(waiting.command.payload),
          );
        pending.delete(frame.correlationId);
        clearTimeout(waiting.deadline);
        if (
          !authority ||
          authority.gatewayId !== gatewayId ||
          authority.sessionId !== frame.sessionId ||
          authority.generation.toString() !== frame.generation
        )
          waiting.reject(
            unavailable(
              "execution_host_lease_changed",
              "Execution host authority changed during the request",
            ),
          );
        else waiting.resolve(frame.payload.result);
      })().catch((error: unknown) => {
        log.warn(
          {
            attachmentId: attachment.attachmentId,
            errorType: error instanceof Error ? error.name : "unknown",
          },
          "execution host read reply rejected",
        );
        socket.close(1008, "Execution reply rejected");
      });
    });
    socket.on("error", (error: unknown) => {
      log.warn(
        {
          attachmentId: attachment.attachmentId,
          errorType: error instanceof Error ? error.name : "unknown",
        },
        "execution host socket failed",
      );
    });
    socket.once("close", () => {
      objectData.cancelAttachment(attachment.attachmentId);
      stopEvents?.();
      readers.delete(attachment.attachmentId);
      for (const read of pending.values()) {
        clearTimeout(read.deadline);
        read.reject(
          unavailable(
            "execution_host_disconnected",
            "Execution host disconnected before replying",
          ),
        );
      }
      pending.clear();
      renewPending = false;
      expectedPongs.length = 0;
      clearInterval(observe);
      clearInterval(ping);
    });
  }

  async function ensureHttpsEventConsumer(
    hostId: string,
    sessionId: string,
  ): Promise<void> {
    if (draining) return;
    const lease = await readActiveDeliveryLease(db, hostId);

    if (
      !lease ||
      lease.mode !== "httpsPoll" ||
      lease.sessionId !== sessionId ||
      !lease.effectiveOperations.includes("streamRuntimeEvents") ||
      !lease.effectiveOperations.includes("acknowledgeRuntimeEvents")
    )
      return;
    const [host] = await db
      .select({ hostKey: executionHosts.hostKey })
      .from(executionHosts)
      .where(eq(executionHosts.id, hostId));

    if (!host || draining) return;
    const { relay } = getHooks();

    startRuntimeEventConsumer({
      db,
      executionHostId: hostId,
      delivery: lease,
      transport: createOutboundEventTransport({
        db,
        lease,
        hostKey: host.hostKey,
        request: (operation, claimOwner) => {
          if (operation.operation === "streamRuntimeEvents")
            return relay.request(hostId, lease, operation);
          if (!claimOwner)
            throw unavailable(
              "event_ack_authority",
              "The runtime event ACK requires the current consumer",
            );

          return relay.request(hostId, lease, { ...operation, claimOwner });
        },
      }),
    });
  }

  async function upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    if (draining || connections.size >= maxSockets) {
      socket.end(
        "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 2\r\nContent-Length: 0\r\n\r\n",
      );

      return;
    }
    connections.add(socket);
    socket.on("error", (error: Error) => {
      log.debug(
        { errorType: error.name },
        "execution host upgrade socket failed",
      );
    });
    socket.once("close", () => connections.delete(socket));
    try {
      if (request.method !== "GET" || request.url !== EXECUTION_HOST_WSS_PATH) {
        throw new EnrollmentProblem(
          400,
          "invalid_upgrade",
          "Request the execution-host v1 control subprotocol",
        );
      }
      if (request.headers["sec-websocket-protocol"] === OBJECT_DATA_PROTOCOL) {
        await objectData.upgrade(request, socket, head);

        return;
      }
      if (
        request.headers["sec-websocket-protocol"] !==
        EXECUTION_HOST_CONTROL_PROTOCOL
      )
        throw new EnrollmentProblem(
          400,
          "invalid_upgrade",
          "Request an execution-host v1 subprotocol",
        );
      const match = /^Bearer eho1\.([a-f0-9-]{36})$/u.exec(
        request.headers.authorization ?? "",
      );

      if (!match)
        throw new EnrollmentProblem(
          401,
          "missing_session_offer",
          "Attach with a signed session offer",
        );
      const attachment = await attachWssOffer(db, match[1], gatewayId);

      if (draining || socket.destroyed) {
        release(attachment);
        socket.destroy();

        return;
      }
      socket.once("close", () => release(attachment));
      handshakes.set(request, attachment);
      server.handleUpgrade(request, socket, head, (connected) =>
        monitor(connected, attachment),
      );
    } catch (error) {
      await rejectUpgrade(socket, error);
    }
  }

  async function closeGateway(): Promise<void> {
    draining = true;
    const dataClosed = objectData.close();
    const closed = new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });

    for (const socket of server.clients)
      socket.close(1012, "Gateway restarting");
    const deadline = setTimeout(() => {
      for (const socket of connections) socket.destroy();
    }, 1000);

    try {
      await Promise.all([closed, dataClosed]);
      await Promise.all(cleanups);
      await getHooks().relay.shutdown();
    } finally {
      clearTimeout(deadline);
      for (const socket of connections) socket.destroy();
    }
  }

  return {
    readers,
    isDraining: () => draining,
    dispatchLocal,
    readLocal,
    revalidateLedgerLease,
    ensureHttpsEventConsumer,
    upgrade,
    shutdown: () => (shutdownPromise ??= closeGateway()),
  };
}
