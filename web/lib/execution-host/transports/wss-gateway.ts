import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Db } from "@/lib/execution-host/db";
import type {
  ActiveDeliveryLease,
  WssAttachment,
} from "@/lib/execution-host/enrollment/session-lease";
import type { Client } from "pg";
import type {
  ExecutionHostRead,
  ExecutionHostReadCommand,
  ExecutionHostReadResult,
} from "../../../../runtime/execution-host-reads";

import { randomBytes, randomUUID } from "node:crypto";
import { STATUS_CODES } from "node:http";

import pino from "pino";
import { WebSocket, WebSocketServer } from "ws";

import {
  decodeControlJson,
  HOST_CONTROL_MAX_BYTES,
  readReply,
} from "../../../../runtime/execution-host-reads";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { enrollmentError } from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/redemption";
import {
  attachWssOffer,
  closeWssAttachment,
  readActiveDeliveryLease,
  renewWssAttachment,
  wssAttachmentStatus,
} from "@/lib/execution-host/enrollment/session-lease";
import { MaisterError } from "@/lib/errors";
import { EXECUTION_HOST_WSS_PATH } from "@/lib/server-lifecycle";

import { createWssReadRelay } from "./wss-read-relay";

const log = pino({ name: "execution-host-wss-gateway" });
const maxSockets = 256;
const maxReadsPerSocket = 16;
const controlProtocol = "maister.execution-host.v1";
const attachmentHeader = "X-Maister-Attachment-Id";

type PendingRead = {
  command: ExecutionHostReadCommand;
  resolve: (result: ExecutionHostReadResult) => void;
  reject: (error: Error) => void;
  deadline: NodeJS.Timeout;
};

function unavailable(reason: string, message: string): MaisterError {
  return new MaisterError("EXECUTOR_UNAVAILABLE", message, {
    details: { reason },
  });
}

async function rejectUpgrade(socket: Duplex, error: unknown): Promise<void> {
  const response = enrollmentError(error, "session");
  const body = await response.text();
  if (socket.destroyed) return;
  const status = `${response.status} ${STATUS_CODES[response.status] ?? "Error"}`;
  socket.end(
    `HTTP/1.1 ${status}\r\nConnection: close\r\nCache-Control: private, no-store\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

export function createExecutionHostWssGateway(
  db: Db,
  createListener?: () => Client,
) {
  const gatewayId = randomUUID();
  const handshakes = new WeakMap<IncomingMessage, WssAttachment>();
  const connections = new Set<Duplex>();
  const readers = new Map<
    string,
    { socket: WebSocket; pending: Map<string, PendingRead> }
  >();
  const cleanups = new Set<Promise<void>>();
  let draining = false;
  const server = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: HOST_CONTROL_MAX_BYTES,
    handleProtocols: (protocols) =>
      protocols.has(controlProtocol) ? controlProtocol : false,
  });
  server.on("headers", (headers, request) => {
    const attachment = handshakes.get(request);
    if (attachment)
      headers.push(`${attachmentHeader}: ${attachment.attachmentId}`);
  });

  function release(attachment: WssAttachment): void {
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

  function monitor(socket: WebSocket, attachment: WssAttachment): void {
    const pending = new Map<string, PendingRead>();
    readers.set(attachment.attachmentId, { socket, pending });
    let checking = false;
    let renewing = false;
    let expectedPong: Buffer | undefined;
    const observe = setInterval(() => {
      if (checking || socket.readyState !== WebSocket.OPEN) return;
      checking = true;
      void wssAttachmentStatus(db, attachment)
        .then((status) => {
          if (status === "closed")
            socket.close(1008, "Session authority expired");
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
        expectedPong = randomBytes(16);
        socket.ping(expectedPong);
      }
    }, 5000);
    socket.on("pong", (payload: Buffer) => {
      if (!expectedPong?.equals(payload) || renewing) return;
      expectedPong = undefined;
      renewing = true;
      void renewWssAttachment(db, attachment)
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
        });
    });
    socket.on("message", (data, binary) => {
      void (async () => {
        if (binary)
          throw new Error("The execution control lane requires JSON text");
        const frame = readReply(decodeControlJson(data));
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
            "Execution host reply did not match the dispatched read",
          );
        const authority = await readActiveDeliveryLease(db, attachment.hostId);
        if (pending.get(frame.correlationId) !== waiting) return;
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
      clearInterval(observe);
      clearInterval(ping);
    });
  }

  async function readLocal(
    lease: ActiveDeliveryLease,
    request: ExecutionHostRead,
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
    if (!lease.effectiveOperations.includes(request.operation))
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
    const correlationId = randomUUID();
    const command: ExecutionHostReadCommand = {
      kind: "command",
      sessionId: lease.sessionId,
      generation: lease.generation.toString(),
      correlationId,
      payload: request,
    };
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
        request.operation === "diagnostics" ? 15_000 : 5_000,
      );
      reader.pending.set(correlationId, { command, resolve, reject, deadline });
      reader.socket.send(JSON.stringify(command), (error) => {
        if (!error || !reader.pending.delete(correlationId)) return;
        clearTimeout(deadline);
        reject(
          unavailable(
            "execution_host_read_send_failed",
            "Execution host read could not be delivered",
          ),
        );
      });
    });
  }

  const relay = createWssReadRelay({
    db,
    gatewayId,
    readLocal,
    createListener,
  });
  async function read(
    hostId: string,
    request: ExecutionHostRead,
  ): Promise<ExecutionHostReadResult> {
    if (draining)
      throw unavailable(
        "execution_host_gateway_draining",
        "Execution host gateway is shutting down",
      );
    const lease = await readActiveDeliveryLease(db, hostId);
    if (!lease)
      throw unavailable(
        "execution_host_gateway_unavailable",
        "The host has no live read channel",
      );
    if (!lease.effectiveOperations.includes(request.operation))
      throw unavailable(
        "execution_host_operation_unavailable",
        "The host did not negotiate this read operation",
      );
    return lease.gatewayId === gatewayId
      ? readLocal(lease, request)
      : relay.request(hostId, lease, request);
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
      if (
        request.method !== "GET" ||
        request.url !== EXECUTION_HOST_WSS_PATH ||
        request.headers["sec-websocket-protocol"] !== controlProtocol
      ) {
        throw new EnrollmentProblem(
          400,
          "invalid_upgrade",
          "Request the execution-host v1 control subprotocol",
        );
      }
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

  async function shutdown(): Promise<void> {
    draining = true;
    const closed = new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    for (const socket of server.clients)
      socket.close(1012, "Gateway restarting");
    const deadline = setTimeout(() => {
      for (const socket of connections) socket.destroy();
    }, 1000);
    try {
      await closed;
      await Promise.all(cleanups);
      await relay.shutdown();
    } finally {
      clearTimeout(deadline);
      for (const socket of connections) socket.destroy();
    }
  }
  return { upgrade, shutdown, read, subscribeReceive: relay.subscribeReceive };
}
