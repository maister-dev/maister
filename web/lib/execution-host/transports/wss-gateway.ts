import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { Db } from "@/lib/execution-host/db";
import type { WssAttachment } from "@/lib/execution-host/enrollment/session-lease";

import { randomBytes, randomUUID } from "node:crypto";
import { STATUS_CODES } from "node:http";

import pino from "pino";
import { WebSocket, WebSocketServer } from "ws";

import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { enrollmentError } from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/redemption";
import {
  attachWssOffer,
  closeWssAttachment,
  renewWssAttachment,
  wssAttachmentStatus,
} from "@/lib/execution-host/enrollment/session-lease";
import { EXECUTION_HOST_WSS_PATH } from "@/lib/server-lifecycle";

const log = pino({ name: "execution-host-wss-gateway" });
const maxSockets = 256;
const controlProtocol = "maister.execution-host.v1";
const attachmentHeader = "X-Maister-Attachment-Id";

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

export function createExecutionHostWssGateway(db: Db) {
  const gatewayId = randomUUID();
  const handshakes = new WeakMap<IncomingMessage, WssAttachment>();
  const connections = new Set<Duplex>();
  const cleanups = new Set<Promise<void>>();
  let draining = false;
  const server = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 1024 * 1024,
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
    socket.on("message", () =>
      socket.close(1003, "Execution frames are not negotiated"),
    );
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
      clearInterval(observe);
      clearInterval(ping);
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
    } finally {
      clearTimeout(deadline);
      for (const socket of connections) socket.destroy();
    }
  }
  return { upgrade, shutdown };
}
