import type { WebSocket } from "ws";
import type {
  ExecutionHostControl,
  ExecutionHostControlReply,
} from "../../../runtime/execution-host-control";
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "../../../runtime/execution-host-reads";

import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";

import pino from "pino";

import {
  decodeControlJson,
  HOST_CONTROL_MAX_BYTES,
} from "../../../runtime/execution-host-reads";
import {
  executionHostControlTimeoutMs,
  executionHostSessionOperations,
  readWssCommand,
} from "../../../runtime/execution-host-control";

const log = pino({ name: "execution-host-read-dispatch" });
const maxReads = 16;
const maxBodyBytes = HOST_CONTROL_MAX_BYTES - 4096;

function workloadReadPath(request: ExecutionHostRead): string {
  switch (request.operation) {
    case "health":
      return "/health";
    case "capabilities":
      return "/capabilities";
    case "diagnostics":
      return request.arguments[0] ? "/diagnostics?refresh=1" : "/diagnostics";
    case "getCommandReceipt":
      return `/commands/${encodeURIComponent(request.arguments[0])}`;
  }
}

export function privateRead(
  request: ExecutionHostRead,
  connection: AbortSignal,
): Promise<ExecutionHostReadResult> {
  return privateControl(request, connection);
}

function privateControl(
  request: ExecutionHostControl,
  connection: AbortSignal,
): Promise<ExecutionHostReadResult> {
  const socketPath = process.env.MAISTER_WORKLOAD_SOCKET;
  if (!socketPath)
    throw new Error("The private workload socket is not configured");
  const { path, body } = workloadRequest(request);
  const signal = AbortSignal.any([
    connection,
    AbortSignal.timeout(
      executionHostControlTimeoutMs(request.operation) - 1_000,
    ),
  ]);
  return new Promise((resolve, reject) => {
    const query = httpRequest(
      {
        socketPath,
        path,
        agent: false,
        signal,
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined
          ? {}
          : {
              headers: {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(body),
              },
            }),
      },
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
            if (request.operation === "deliverInput" && status === 200) {
              resolve({
                status,
                body: {
                  ...(body && typeof body === "object" ? body : {}),
                  replayed:
                    response.headers["x-maister-command-replayed"] === "true",
                },
              });
              return;
            }
            resolve({ status, body });
          } catch {
            reject(new Error("Workload read returned invalid JSON"));
          }
        });
      },
    );
    query.once("error", reject);
    query.end(body);
  });
}

function workloadRequest(request: ExecutionHostControl): {
  path: string;
  body?: string;
} {
  switch (request.operation) {
    case "createSession":
      return { path: "/sessions", body: JSON.stringify(request.arguments[0]) };
    case "cancelPrompt":
    case "deliverInput":
    case "startPrompt": {
      const [target, envelope] = request.arguments;
      const action = {
        cancelPrompt: "cancel",
        deliverInput: "input",
        startPrompt: "prompts",
      }[request.operation];

      return {
        path: `/sessions/${encodeURIComponent(target)}/${action}`,
        body: JSON.stringify(envelope),
      };
    }
    default:
      return { path: workloadReadPath(request) };
  }
}

export function bindWorkloadControl(
  socket: WebSocket,
  ready: Promise<
    Readonly<{
      sessionId: string;
      generation: string;
      effectiveOperations: readonly string[];
    }>
  >,
): void {
  const inFlight = new Map<string, string>();
  const disconnected = new AbortController();
  socket.once("close", () => disconnected.abort());
  socket.on("message", (data, binary) => {
    void (async () => {
      if (binary) throw new Error("Execution control requires JSON text");
      const command = readWssCommand(decodeControlJson(data));
      const digest = createHash("sha256")
        .update(JSON.stringify(command))
        .digest("hex");
      const existing = inFlight.get(command.correlationId);
      if (existing) {
        if (existing !== digest)
          throw new Error(
            "Execution host correlation ID was reused with a different request",
          );
        log.debug(
          { correlationId: command.correlationId },
          "ignored duplicate in-flight execution host request",
        );
        return;
      }
      if (inFlight.size >= maxReads)
        throw new Error("Too many execution host reads");
      inFlight.set(command.correlationId, digest);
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
          result = await privateControl(command.payload, disconnected.signal);
        } catch (error) {
          if (
            executionHostSessionOperations.some(
              (operation) => operation === command.payload.operation,
            )
          ) {
            // A lost IPC response can follow a committed SQLite receipt.
            socket.close(1011, "Workload command reply unavailable");
            return;
          }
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
        const reply: ExecutionHostControlReply = {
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
