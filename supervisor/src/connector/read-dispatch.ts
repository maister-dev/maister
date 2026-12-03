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

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import {
  decodeControlJson,
  HOST_CONTROL_MAX_BYTES,
  HOST_WSS_MAX_BYTES,
} from "../../../runtime/execution-host-reads";
import {
  executionHostControlTimeoutMs,
  executionHostLedgerOperations,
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
    case "getWorkspaceCommandReceipt": {
      const [commandId, eventId] = request.arguments;
      const suffix =
        eventId === undefined ? "" : `?eventId=${encodeURIComponent(eventId)}`;
      return `/v1/commands/${encodeURIComponent(commandId)}${suffix}`;
    }
    case "getWorkspaceStatus": {
      const [handle, generation] = request.arguments;
      return `/v1/workspaces/${encodeURIComponent(handle)}/status?generation=${generation}`;
    }
    case "getWorkspaceDiff": {
      const [handle, { generation, base, head, checkpointId, format }] =
        request.arguments;
      const query = new URLSearchParams({ generation: String(generation) });
      if (base !== undefined) query.set("base", base);
      if (head !== undefined) query.set("head", head);
      if (checkpointId !== undefined) query.set("checkpointId", checkpointId);
      if (format !== undefined) query.set("format", format);
      return `/v1/workspaces/${encodeURIComponent(handle)}/diff?${query}`;
    }
    case "streamRuntimeEvents": {
      const [{ streamId, afterSequence }] = request.arguments;
      const query = new URLSearchParams();
      if (streamId !== null) query.set("streamId", streamId);
      if (afterSequence !== null) query.set("afterSequence", afterSequence);
      return `/runtime-events/page?${query}`;
    }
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
  hostKey?: string,
): Promise<ExecutionHostReadResult> {
  const socketPath = process.env.MAISTER_WORKLOAD_SOCKET;
  if (!socketPath)
    throw new Error("The private workload socket is not configured");
  const { path, body } = workloadRequest(request);
  const responseLimit =
    request.operation === "streamRuntimeEvents"
      ? HOST_CONTROL_MAX_BYTES + 1024
      : maxBodyBytes;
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
        headers: {
          ...(hostKey === undefined
            ? {}
            : { [EXECUTION_HOST_KEY_HEADER]: hostKey }),
          ...(body === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(body),
              }),
        },
      },
      (response) => {
        let bytes = 0;
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > responseLimit)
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
            if (
              request.operation === "sendWorkspacePreparation" &&
              status === 202 &&
              response.headers.location !==
                `/v1/commands/${request.arguments[0].command.id}`
            ) {
              reject(
                new Error(
                  "Workload acceptance does not identify its workspace receipt",
                ),
              );
              return;
            }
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
    case "sendWorkspacePreparation":
      return {
        path: "/v1/workspaces/prepare",
        body: JSON.stringify(request.arguments[0]),
      };
    case "acknowledgeRuntimeEvents":
      return {
        path: "/runtime-events/ack",
        body: JSON.stringify(request.arguments[0]),
      };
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
  hostKey: string,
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
          result = await privateControl(
            command.payload,
            disconnected.signal,
            hostKey,
          );
        } catch (error) {
          if (
            executionHostLedgerOperations.some(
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
        const limit =
          command.payload.operation === "streamRuntimeEvents"
            ? HOST_WSS_MAX_BYTES
            : HOST_CONTROL_MAX_BYTES;
        if (Buffer.byteLength(encoded) > limit)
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
