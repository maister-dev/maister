import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

import WebSocket from "ws";

import { isLivePreviewPath } from "../../runtime/live-preview-profile";
import { openLivePreviewRelay } from "./live-preview-container";
import { SupervisorError } from "./types";

const MAX_SOCKETS = 24;
const MAX_FRAME_BYTES = 64 * 1024;
const MAX_BINARY_FRAME_BYTES = Math.floor(MAX_FRAME_BYTES / 4) * 3;
const MAX_BACKLOG = 24;
const SOCKET_HANDSHAKE_TIMEOUT_MS = 4000;
const SOCKET_BUDGET_TERMINATE_MS = 100;
type Frame = {
  seq: number;
  type: "text" | "binary";
  value: string;
};
type Connection = { leaseId: string; socket: WebSocket; frames: Frame[]; lastAccess: number; sequence: number };

function unavailable(): never {
  throw new SupervisorError("PRECONDITION", "Live preview socket is unavailable");
}

export function createLivePreviewSockets() {
  const connections = new Map<string, Connection>();

  function selected(leaseId: string, socketId: string) {
    const connection = connections.get(socketId);
    if (connection?.leaseId !== leaseId) return unavailable();
    connection.lastAccess = Date.now();
    return connection;
  }

  function sweep() {
    for (const [id, connection] of connections) {
      if (connection.lastAccess + 15000 <= Date.now()) {
        connection.socket.close();
        connections.delete(id);
      }
    }
  }

  async function connect(input: { leaseId: string; containerId: string; port: number; path: string; protocols: string[] }, signal: AbortSignal) {
    sweep();
    if (connections.size >= MAX_SOCKETS || !isLivePreviewPath(input.path)) return unavailable();
    signal.throwIfAborted();
    const relay = await openLivePreviewRelay(input.leaseId, input.containerId, input.port);
    if (connections.size >= MAX_SOCKETS || signal.aborted) {
      relay.close();
      return unavailable();
    }
    const socket = new WebSocket(
      `ws://localhost${input.path}`,
      input.protocols,
      {
        createConnection: () => createConnection(relay.socketPath),
        maxPayload: MAX_FRAME_BYTES,
        perMessageDeflate: false,
        followRedirects: false,
        handshakeTimeout: SOCKET_HANDSHAKE_TIMEOUT_MS,
      },
    );
    let closingOverBudget = false;
    const closeOverBudget = () => {
      if (closingOverBudget) return;
      closingOverBudget = true;
      socket.pause();
      socket.close(1009, "Preview socket budget exceeded");
      const forceClose = setTimeout(() => {
        if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
      }, SOCKET_BUDGET_TERMINATE_MS);
      forceClose.unref();
      socket.once("close", () => clearTimeout(forceClose));
    };
    socket.on("error", () => {});
    socket.addEventListener("close", relay.close, { once: true });
    socket.binaryType = "arraybuffer";
    const socketId = randomUUID();
    const connection = { leaseId: input.leaseId, frames: [] as Frame[], socket, lastAccess: Date.now(), sequence: 0 };
    connections.set(socketId, connection);
    socket.addEventListener("message", (event) => {
      const data: unknown = event.data;
      if (
        connection.frames.length >= MAX_BACKLOG ||
        (data instanceof ArrayBuffer && data.byteLength > MAX_BINARY_FRAME_BYTES)
      ) {
        closeOverBudget();
        return;
      }
      const frame = typeof data === "string" ? { type: "text" as const, value: data }
        : data instanceof ArrayBuffer ? { type: "binary" as const, value: Buffer.from(data).toString("base64") }
        : null;
      if (!frame || Buffer.byteLength(frame.value) > MAX_FRAME_BYTES) {
        closeOverBudget();
        return;
      }
      connection.frames.push({ ...frame, seq: ++connection.sequence });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
        timeout.addEventListener("abort", () => reject(timeout.reason), { once: true });
        socket.addEventListener("open", () => resolve(), { once: true });
        socket.addEventListener("error", () => reject(new Error("Live preview websocket handshake failed")), { once: true });
      });
      return socketId;
    } catch (error) {
      connections.delete(socketId);
      socket.close();
      relay.close();
      throw error;
    }
  }

  function send(leaseId: string, socketId: string, frame: Pick<Frame, "type" | "value">): void {
    const connection = selected(leaseId, socketId);
    if (connection.socket.readyState !== WebSocket.OPEN || connection.socket.bufferedAmount > MAX_FRAME_BYTES ||
        Buffer.byteLength(frame.value) > MAX_FRAME_BYTES) return unavailable();
    connection.socket.send(frame.type === "binary" ? new Uint8Array(Buffer.from(frame.value, "base64")) : frame.value);
  }

  async function receive(leaseId: string, socketId: string, after: number, signal: AbortSignal) {
    const connection = selected(leaseId, socketId);
    connection.frames = connection.frames.filter(({ seq }) => seq > after);
    if (!connection.frames.length && connection.socket.readyState === WebSocket.OPEN)
      await delay(400, undefined, { signal });
    return { closed: connection.socket.readyState !== WebSocket.OPEN, frames: connection.frames };
  }

  function close(leaseId: string, socketId: string): void {
    const connection = selected(leaseId, socketId);
    connections.delete(socketId);
    connection.socket.close();
  }

  function closeLease(leaseId: string) {
    for (const [id, connection] of connections) {
      if (connection.leaseId === leaseId) close(leaseId, id);
    }
  }

  function shutdown() {
    for (const [id, { leaseId }] of connections) close(leaseId, id);
  }
  return { connect, send, receive, close, closeLease, sweep, shutdown };
}
