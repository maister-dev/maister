import type { WebSocket } from "ws";
import type {
  ExecutionHostRead,
  ExecutionHostReadReply,
  ExecutionHostReadResult,
} from "../../../runtime/execution-host-reads";

import { get } from "node:http";

import pino from "pino";

import {
  decodeControlJson,
  HOST_CONTROL_MAX_BYTES,
  readCommand,
} from "../../../runtime/execution-host-reads";

const log = pino({ name: "execution-host-read-dispatch" });
const maxReads = 16;
const maxBodyBytes = HOST_CONTROL_MAX_BYTES - 4096;

export function privateRead(
  request: ExecutionHostRead,
  connection: AbortSignal,
): Promise<ExecutionHostReadResult> {
  const socketPath = process.env.MAISTER_WORKLOAD_SOCKET;
  if (!socketPath)
    throw new Error("The private workload socket is not configured");
  const path =
    request.operation === "health"
      ? "/health"
      : request.operation === "capabilities"
        ? "/capabilities"
        : request.arguments[0]
          ? "/diagnostics?refresh=1"
          : "/diagnostics";
  const signal = AbortSignal.any([
    connection,
    AbortSignal.timeout(request.operation === "diagnostics" ? 14_000 : 4_000),
  ]);
  return new Promise((resolve, reject) => {
    const query = get(
      { socketPath, path, agent: false, signal },
      (response) => {
        let bytes = 0;
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > maxBodyBytes)
            response.destroy(
              new Error("Workload read exceeds the control response limit"),
            );
          else chunks.push(chunk);
        });
        response.once("error", reject);
        response.once("end", () => {
          const status = response.statusCode;
          if (!status || status < 200 || status > 599) {
            reject(new Error("Workload read returned an invalid status"));
            return;
          }
          try {
            const body: unknown =
              bytes === 0
                ? null
                : JSON.parse(
                    new TextDecoder("utf8", { fatal: true }).decode(
                      Buffer.concat(chunks),
                    ),
                  );
            resolve({ status, body });
          } catch {
            reject(new Error("Workload read returned invalid JSON"));
          }
        });
      },
    );
    query.once("error", reject);
  });
}

export function bindWorkloadReads(
  socket: WebSocket,
  ready: Promise<
    Readonly<{
      sessionId: string;
      generation: string;
      effectiveOperations: readonly string[];
    }>
  >,
): void {
  const inFlight = new Set<string>();
  const disconnected = new AbortController();
  socket.once("close", () => disconnected.abort());
  socket.on("message", (data, binary) => {
    void (async () => {
      if (binary) throw new Error("Execution control requires JSON text");
      const command = readCommand(decodeControlJson(data));
      if (inFlight.has(command.correlationId)) {
        log.debug(
          { correlationId: command.correlationId },
          "ignored duplicate execution host read",
        );
        return;
      }
      if (inFlight.size >= maxReads)
        throw new Error("Too many execution host reads");
      inFlight.add(command.correlationId);
      try {
        const lease = await ready;
        if (
          command.sessionId !== lease.sessionId ||
          command.generation !== lease.generation ||
          !lease.effectiveOperations.includes(command.payload.operation)
        )
          throw new Error("Execution host read is outside the active scope");
        let result: ExecutionHostReadResult;
        try {
          result = await privateRead(command.payload, disconnected.signal);
        } catch (error) {
          log.warn(
            {
              operation: command.payload.operation,
              errorType: error instanceof Error ? error.name : "unknown",
            },
            "workload read failed",
          );
          result = {
            status: 502,
            body: {
              reason: "workload_read_failed",
              message: "The private workload read failed",
            },
          };
        }
        const reply: ExecutionHostReadReply = {
          kind: "reply",
          sessionId: command.sessionId,
          generation: command.generation,
          correlationId: command.correlationId,
          payload: { operation: command.payload.operation, result },
        };
        const encoded = JSON.stringify(reply);
        if (Buffer.byteLength(encoded) > HOST_CONTROL_MAX_BYTES)
          throw new Error(
            "Execution host read reply exceeds the control response limit",
          );
        if (socket.readyState === socket.OPEN) {
          await new Promise<void>((resolve, reject) =>
            socket.send(encoded, (error) =>
              error ? reject(error) : resolve(),
            ),
          );
        }
      } finally {
        inFlight.delete(command.correlationId);
      }
    })().catch((error: unknown) => {
      log.warn(
        { errorType: error instanceof Error ? error.name : "unknown" },
        "execution host read refused",
      );
      socket.close(1008, "Execution host read refused");
    });
  });
}
