import type { Duplex } from "node:stream";
import type { WebSocket } from "ws";
import type {
  ExecutionHostControlCommand,
  ExecutionHostLedgerOperation,
} from "../../../../../runtime/execution-host-control";
import type { ObjectWindowAck } from "../../../../../runtime/execution-host-object-transfer";
import type { ProjectOperationRelay } from "../../../../../runtime/execution-host-project-operation";
import type { ExecutionHostReadResult } from "../../../../../runtime/execution-host-reads";
import type { createWssReadRelay } from "../wss-read-relay";

import { STATUS_CODES } from "node:http";

import pino from "pino";
import { z } from "zod";

import {
  connectorCapabilities,
  workloadVariants,
} from "../../../../../runtime/execution-host-profile";
import { MAX_OBJECT_RESPONSE_BYTES } from "../../../../../runtime/object-integrity";

import { enrollmentError } from "@/lib/execution-host/enrollment/http";
import { MaisterError } from "@/lib/errors";
import { UNKNOWN_OUTCOME_TRANSPORT } from "@/lib/supervisor-client";

export const log = pino({ name: "execution-host-wss-gateway" });
export const maxSockets = 256;
export const maxReadsPerSocket = 16;
export const attachmentHeader = "X-Maister-Attachment-Id";

export const objectResponseHeaders = z.strictObject({
  contentRange: z.string().max(128).nullable(),
  contentLength: z.int().min(0).max(MAX_OBJECT_RESPONSE_BYTES),
  contentDigest: z.string().max(128),
  reprDigest: z.string().max(128),
  etag: z.string().max(128),
});

export type PendingRead = {
  command: ExecutionHostControlCommand;
  resolve: (result: ExecutionHostReadResult) => void;
  reject: (error: Error) => void;
  deadline: NodeJS.Timeout;
  onWindowAck?: (ack: ObjectWindowAck) => void;
};

export type ReaderEntry = {
  socket: WebSocket;
  pending: Map<string, PendingRead>;
};

export type WssReadRelayHandle = ReturnType<typeof createWssReadRelay>;

export function unavailable(reason: string, message: string): MaisterError {
  return new MaisterError("EXECUTOR_UNAVAILABLE", message, {
    details: { reason },
  });
}

export function unknownCommandOutcome(
  operation: ExecutionHostLedgerOperation | "uploadRuntimeObject",
  reason: string,
  cause?: unknown,
): MaisterError {
  return new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "The execution host command outcome requires reconciliation",
    {
      cause: cause instanceof Error ? cause : undefined,
      details: { transport: UNKNOWN_OUTCOME_TRANSPORT, reason, operation },
    },
  );
}

export async function rejectUpgrade(
  socket: Duplex,
  error: unknown,
): Promise<void> {
  const response = enrollmentError(error, "session");
  const body = await response.text();

  if (socket.destroyed) return;
  const status = `${response.status} ${STATUS_CODES[response.status] ?? "Error"}`;

  socket.end(
    `HTTP/1.1 ${status}\r\nConnection: close\r\nCache-Control: private, no-store\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

export function permitsProjectRelayOperation(
  effective: readonly string[],
  operation: ProjectOperationRelay["operation"],
): boolean {
  if (!effective.includes(operation)) return false;
  if (operation === "transferProjectWindow")
    return effective.includes(workloadVariants.transferProjectWindow.token);
  if (operation === "inspectRegistrationSource")
    return (
      effective.includes(workloadVariants.inspectRegistrationSource.token) &&
      effective.includes(connectorCapabilities.slots)
    );
  if (operation === "probeProjectMcp")
    return effective.includes(connectorCapabilities.slots);
  if (operation === "runProjectSetup")
    return (
      effective.includes(workloadVariants.runProjectSetup.token) &&
      effective.includes(connectorCapabilities.slots)
    );
  if (
    operation === "manageProjectRemotes" ||
    operation === "disposeProjectCheckout" ||
    operation === "persistProjectConfig" ||
    operation === "pushProjectConfig"
  )
    return (
      effective.includes(workloadVariants.manageProjectRemotes.token) &&
      effective.includes(connectorCapabilities.slots)
    );

  return true;
}
